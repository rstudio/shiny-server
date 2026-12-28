/*
 * posix.cc
 *
 * Copyright (C) 2009-13 by RStudio, Inc.
 *
 * This program is licensed to you under the terms of version 3 of the
 * GNU Affero General Public License. This program is distributed WITHOUT
 * ANY EXPRESS OR IMPLIED WARRANTY, INCLUDING THOSE OF NON-INFRINGEMENT,
 * MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. Please refer to the
 * AGPL (http://www.gnu.org/licenses/agpl-3.0.txt) for more details.
 *
 */

// What Node can't do: file operations with another user's permissions, and
// reading a symlink that is already open.
// lib/core/posix.ts is the only caller. It checks the arguments and makes the
// errors, so that there is as little as possible to do here.
//
// Linux only. It is shipped ready-built, in lib/native. After changing this
// file, run tools/build-native.sh and commit the result.

#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/capability.h>
#include <linux/magic.h>
#include <node_api.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <unistd.h>

#include <memory>
#include <string>
#include <vector>

// asUser(operation, path, uid, gid, groups, directory, mode, callback)
//   operation: one of UserFileOp, by number
//   groups: a Uint32Array
//   callback: called with (error, fd). `error` is 0 or an errno value, and `fd`
//     is -1 for an operation that opens nothing.
//
// What the operations do is described in lib/core/posix.ts.
//
// Each does one file operation, with the kernel checking permissions as if
// the user identified by `uid`, `gid` (primary group) and `groups` (all of
// the user's groups) were the one doing it. The caller owns the returned
// descriptors and must close them.
//
// Shiny Server runs as root, and root may read any file. When it reads files
// out of a user's home directory on that user's behalf (user_dirs/user_apps),
// it must not hand over anything the user could not have read themselves. The
// same goes for a site_dir or app_dir, on behalf of the run_as account.
// Asking the kernel is the only check that gets groups, ACLs and the search
// permission of every directory on the way exactly right. The same goes for
// the app logs it creates and deletes there. JS side:
// lib/core/read-as-user.ts and lib/core/user-log.ts.
//
// How it works: on Linux, every thread has its own credentials. This function
// creates a new thread used for nothing else, changes THAT thread's
// file-system credentials, does the operation and lets the thread exit. The
// changed credentials die with the thread. No other thread ever runs with
// them, and nothing ever has to switch back to root.
//
// Two rules keep this safe; both are checked by test/read-as-user-root.js:
//
// 1. Use raw syscall(), never the glibc wrappers. POSIX says credentials
//    belong to the whole process, so glibc's setgroups() quietly applies the
//    change to every thread in the process. That would switch the whole
//    server to this user in the middle of other requests. The raw system
//    call changes only the calling thread.
//
// 2. Never let a thread-pool thread change credentials. libuv reuses its
//    worker threads for every request's file I/O. So the libuv thread only
//    starts our private thread and waits for it.
//
// setfsuid/setfsgid change only the ids used for file permission checks, not
// the real or effective ids. So another user can't send our thread signals or
// trace it. Moving the file-system uid away from 0 normally also drops the
// thread's file-related capabilities (CAP_DAC_OVERRIDE and friends), but not
// the others, and not at all if the server was started with the
// no_setuid_fixup securebit. So the thread then gives up every capability
// itself, and none of root's powers carry over.
//
// Side effect: changing these ids makes the kernel mark the whole process as
// not dumpable, so with the usual fs.suid_dumpable=0 a crash of the server
// after that leaves no core dump.
//
// One thing the credentials don't cover: our thread is still part of the
// server's process, and the kernel lets every thread of a process use that
// process's own /proc/self. A symlink to /proc/self/fd/N leads straight to a
// file the server has open, whatever the permissions of the directories above
// it. OpenVerified closes that hole. (openat2 with RESOLVE_NO_MAGICLINKS
// would too, but needs Linux 5.6.)

// 32-bit x86 and ARM have old 16-bit versions of these system calls under the
// plain names, and full-width versions with a "32" suffix. 64-bit platforms
// have only the full-width versions, under the plain names.
#if defined(SYS_setgroups32)
#define SYS_SETGROUPS_FULLWIDTH SYS_setgroups32
#define SYS_SETFSUID_FULLWIDTH SYS_setfsuid32
#define SYS_SETFSGID_FULLWIDTH SYS_setfsgid32
#else
#define SYS_SETGROUPS_FULLWIDTH SYS_setgroups
#define SYS_SETFSUID_FULLWIDTH SYS_setfsuid
#define SYS_SETFSGID_FULLWIDTH SYS_setfsgid
#endif

namespace {

  // The numbers are also in lib/core/posix.ts.
  enum class UserFileOp {
    kOpen = 0, kFind = 1, kCreateFile = 2, kMkdir = 3, kUnlink = 4
  };

  struct AsUserRequest {
    // Inputs
    UserFileOp op;
    std::string path;
    uid_t uid;
    gid_t gid;
    std::vector<gid_t> groups;
    bool directory = false;  // kOpen only: accept only a directory
    mode_t mode = 0;         // kCreateFile only

    // Outputs: error is 0 on success and an errno value on failure. fd is set
    // by a successful kOpen, kFind or kCreateFile.
    int fd = -1;
    int error = 0;

    // For Node
    napi_async_work work = NULL;
    napi_ref callback = NULL;
  };

  // Like open(path, O_PATH), but fails if any part of `path` is a symlink.
  // `path` must be absolute, and is changed.
  int OpenWithoutSymlinks(char* path) {
    int dir = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC);
    char* name = path + 1;
    while (dir != -1) {
      char* slash = strchr(name, '/');
      if (slash != NULL)
        *slash = '\0';
      int next = openat(dir, *name != '\0' ? name : ".",
                        O_PATH | O_NOFOLLOW | O_CLOEXEC |
                        (slash != NULL ? O_DIRECTORY : 0));
      int err = errno;
      close(dir);
      errno = err;
      if (slash == NULL)
        return next;
      dir = next;
      name = slash + 1;
    }
    return -1;
  }

  // Runs on the dedicated thread, with the user's credentials. Like open(),
  // but fails with EACCES unless the user could also reach the opened file by
  // its real path, and for anything in /proc.
  int OpenVerified(const char* path, int flags) {
    int fd = open(path, flags);
    if (fd == -1)
      return -1;

    // The kernel's own name for the file: absolute, without symlinks, and
    // naming nothing if the file has been deleted. O_PATH asks only whether
    // the user may search the directories on the way; open() above already
    // checked the file itself. A real path has no symlinks, so finding one
    // means that the user just swapped it in, maybe to lead back through /proc.
    char link[64];
    char realPath[PATH_MAX];
    snprintf(link, sizeof(link), "/proc/self/fd/%d", fd);
    ssize_t length = readlink(link, realPath, sizeof(realPath));
    struct statfs fs;
    bool allowed = false;
    int error = EACCES;
    if (length > 0 && (size_t) length < sizeof(realPath) &&
        realPath[0] == '/' &&
        fstatfs(fd, &fs) == 0 && fs.f_type != PROC_SUPER_MAGIC) {
      realPath[length] = '\0';
      int check = OpenWithoutSymlinks(realPath);
      if (check == -1) {
        // Not a refusal, but trouble the admin should hear about.
        if (errno == EMFILE || errno == ENFILE || errno == ENOMEM)
          error = errno;
      } else {
        struct stat opened, reached;
        allowed = fstat(fd, &opened) == 0 && fstat(check, &reached) == 0 &&
          opened.st_dev == reached.st_dev && opened.st_ino == reached.st_ino;
        close(check);
      }
    }

    if (!allowed) {
      close(fd);
      errno = error;
      return -1;
    }
    return fd;
  }

  // The body of the dedicated thread. Everything that runs with the user's
  // credentials is in this function.
  void* AsUserThreadMain(void* arg) {
    AsUserRequest* req = static_cast<AsUserRequest*>(arg);

    if (syscall(SYS_SETGROUPS_FULLWIDTH, req->groups.size(),
                req->groups.data()) != 0) {
      req->error = errno;
      return NULL;
    }
    syscall(SYS_SETFSGID_FULLWIDTH, req->gid);
    syscall(SYS_SETFSUID_FULLWIDTH, req->uid);

    // setfsgid and setfsuid cannot report failure; when they fail they just
    // leave the id as it was. Passing -1, which is never a valid id, changes
    // nothing and returns the current value, so use that to confirm the
    // switch. If it didn't happen, refuse: going ahead with root's
    // credentials would let anything through.
    if ((gid_t) syscall(SYS_SETFSGID_FULLWIDTH, (gid_t) -1) != req->gid ||
        (uid_t) syscall(SYS_SETFSUID_FULLWIDTH, (uid_t) -1) != req->uid) {
      req->error = EPERM;
      return NULL;
    }

    // Give up every capability. (A home directory's owner can be root, who
    // keeps them.)
    if (req->uid != 0) {
      struct __user_cap_header_struct header = {
        _LINUX_CAPABILITY_VERSION_3, 0  // 0: this thread
      };
      struct __user_cap_data_struct none[_LINUX_CAPABILITY_U32S_3] = {};
      if (syscall(SYS_capset, &header, none) != 0) {
        req->error = errno;
        return NULL;
      }
    }

    // O_CLOEXEC: Node opens every descriptor close-on-exec. A raw open() does
    //   not, and without it any worker process spawned before the caller
    //   closes this descriptor would inherit it.
    // O_NONBLOCK: opening a FIFO for reading would otherwise wait for a
    //   writer, forever if the user never provides one. It has no effect on
    //   reads from regular files or directories, the only kinds the JS side
    //   accepts.
    // O_NOCTTY: never make a terminal our controlling terminal.
    int flags = O_CLOEXEC | O_NONBLOCK | O_NOCTTY;

    if (req->op == UserFileOp::kOpen || req->op == UserFileOp::kFind) {
      if (req->op == UserFileOp::kFind)
        flags = O_CLOEXEC | O_PATH;
      else
        flags |= O_RDONLY | (req->directory ? O_DIRECTORY : 0);
      req->fd = OpenVerified(req->path.c_str(), flags);
      if (req->fd == -1)
        req->error = errno;
      return NULL;
    }

    // The rest change an entry of a directory. Reach that directory first,
    // and then work inside it.
    size_t slash = req->path.rfind('/');
    if (slash == std::string::npos) {
      req->error = EINVAL;
      return NULL;
    }
    std::string parentPath = req->path.substr(0, slash + 1);
    const char* name = req->path.c_str() + slash + 1;
    int parent = OpenVerified(parentPath.c_str(),
                              O_PATH | O_DIRECTORY | O_CLOEXEC);
    if (parent == -1) {
      req->error = errno;
      return NULL;
    }

    int result = -1;
    switch (req->op) {
      case UserFileOp::kOpen:
      case UserFileOp::kFind:
        break;  // Handled above.
      case UserFileOp::kCreateFile:
        // O_EXCL: the file is certain to be new and the user's own, so root
        // may safely write to it through the descriptor.
        flags |= O_WRONLY | O_APPEND | O_CREAT | O_EXCL;
        result = openat(parent, name, flags, 0600);
        // Here rather than later as root, because on NFS with root_squash
        // root may not change the user's files.
        if (result != -1 && fchmod(result, req->mode) == -1) {
          int err = errno;
          close(result);
          errno = err;
          result = -1;
        }
        req->fd = result;
        break;
      case UserFileOp::kMkdir:
        result = mkdirat(parent, name, 0755);
        break;
      case UserFileOp::kUnlink:
        result = unlinkat(parent, name, 0);
        break;
    }
    if (result == -1)
      req->error = errno;
    close(parent);
    return NULL;
  }

  // Runs on a libuv thread-pool thread. It must not change credentials itself
  // (rule 2 above); it only runs the dedicated thread to completion.
  void Execute(napi_env, void* data) {
    AsUserRequest* req = static_cast<AsUserRequest*>(data);
    pthread_t thread;
    int err = pthread_create(&thread, NULL, AsUserThreadMain, req);
    if (err != 0) {
      req->error = err;
      return;
    }

    err = pthread_join(thread, NULL);
    if (err != 0) {
      // pthread_join can only fail for a thread that is not joinable or is
      // the caller, neither of which is possible here. If it somehow did,
      // the thread might still be running and writing to the request, which
      // is freed in Complete. There is no safe way to continue.
      abort();
    }
  }

  // Back on the main thread.
  void Complete(napi_env env, napi_status status, void* data) {
    std::unique_ptr<AsUserRequest> req(static_cast<AsUserRequest*>(data));
    if (status != napi_ok)
      req->error = ECANCELED;

    napi_value callback, undefined, args[2];
    bool ready =
      napi_get_reference_value(env, req->callback, &callback) == napi_ok &&
      napi_get_undefined(env, &undefined) == napi_ok &&
      napi_create_int32(env, req->error, &args[0]) == napi_ok &&
      napi_create_int32(env, req->fd, &args[1]) == napi_ok;
    napi_delete_reference(env, req->callback);
    napi_delete_async_work(env, req->work);
    if (ready) {
      // If the callback throws, Node reports it once this returns.
      napi_call_function(env, undefined, callback, 2, args, NULL);
    } else if (req->fd != -1) {
      // Node is shutting down, and nobody else knows of this descriptor.
      close(req->fd);
    }
  }

  // readlinkFd(fd)
  //   Returns what a symlink says, or an errno value. Described in posix.ts.
  napi_value ReadlinkFd(napi_env env, napi_callback_info info) {
    size_t argc = 1;
    napi_value fdValue, result = NULL;
    int32_t fd;
    if (napi_get_cb_info(env, info, &argc, &fdValue, NULL, NULL) != napi_ok ||
        argc != 1 || napi_get_value_int32(env, fdValue, &fd) != napi_ok) {
      napi_throw_type_error(env, NULL, "Invalid arguments for readlinkFd");
      return NULL;
    }

    char target[PATH_MAX];
    ssize_t length = readlinkat(fd, "", target, sizeof(target));
    if (length == -1)
      napi_create_int32(env, errno, &result);
    else if ((size_t) length == sizeof(target))
      // It may have been cut short.
      napi_create_int32(env, ENAMETOOLONG, &result);
    else
      napi_create_string_utf8(env, target, length, &result);
    return result;
  }

  napi_value AsUser(napi_env env, napi_callback_info info) {
    size_t argc = 8;
    napi_value argv[8];
    std::unique_ptr<AsUserRequest> req(new AsUserRequest());
    int32_t op;
    size_t pathLength, groupCount;
    napi_typedarray_type arrayType;
    void* groups;
    napi_valuetype callbackType;
    napi_value name;

    // posix.ts has checked the arguments. This only makes sure that a mistake
    // there can't lead to an operation as the wrong user.
    if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok ||
        argc != 8 ||
        napi_get_value_int32(env, argv[0], &op) != napi_ok ||
        op < 0 || op > static_cast<int32_t>(UserFileOp::kUnlink) ||
        napi_get_value_string_utf8(env, argv[1], NULL, 0, &pathLength) != napi_ok ||
        napi_get_value_uint32(env, argv[2], &req->uid) != napi_ok ||
        napi_get_value_uint32(env, argv[3], &req->gid) != napi_ok ||
        napi_get_typedarray_info(env, argv[4], &arrayType, &groupCount, &groups,
                                 NULL, NULL) != napi_ok ||
        arrayType != napi_uint32_array ||
        napi_get_value_bool(env, argv[5], &req->directory) != napi_ok ||
        napi_get_value_uint32(env, argv[6], &req->mode) != napi_ok ||
        napi_typeof(env, argv[7], &callbackType) != napi_ok ||
        callbackType != napi_function) {
      napi_throw_type_error(env, NULL, "Invalid arguments for asUser");
      return NULL;
    }
    req->op = static_cast<UserFileOp>(op);
    const gid_t* gids = static_cast<const gid_t*>(groups);
    req->groups.assign(gids, gids + groupCount);
    req->path.resize(pathLength + 1);  // Room for the NUL that Node adds.

    if (napi_get_value_string_utf8(env, argv[1], &req->path[0], pathLength + 1,
                                   &pathLength) != napi_ok ||
        napi_create_string_utf8(env, "shiny-server:asUser", NAPI_AUTO_LENGTH,
                                &name) != napi_ok ||
        napi_create_async_work(env, NULL, name, Execute, Complete, req.get(),
                               &req->work) != napi_ok) {
      napi_throw_error(env, NULL, "Could not prepare a file operation");
      return NULL;
    }
    req->path.resize(pathLength);

    if (napi_create_reference(env, argv[7], 1, &req->callback) != napi_ok ||
        napi_queue_async_work(env, req->work) != napi_ok) {
      if (req->callback != NULL)
        napi_delete_reference(env, req->callback);
      napi_delete_async_work(env, req->work);
      napi_throw_error(env, NULL, "Could not start a file operation");
      return NULL;
    }
    req.release();  // Complete frees it.
    return NULL;
  }
}

NAPI_MODULE_INIT() {
  napi_value asUser, readlinkFd;
  if (napi_create_function(env, "asUser", NAPI_AUTO_LENGTH, AsUser, NULL,
                           &asUser) != napi_ok ||
      napi_set_named_property(env, exports, "asUser", asUser) != napi_ok ||
      napi_create_function(env, "readlinkFd", NAPI_AUTO_LENGTH, ReadlinkFd,
                           NULL, &readlinkFd) != napi_ok ||
      napi_set_named_property(env, exports, "readlinkFd", readlinkFd) != napi_ok)
    return NULL;
  return exports;
}
