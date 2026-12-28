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

// See https://github.com/nodejs/nan/issues/807#issuecomment-581536991
// Clang spells this warning -Wcast-function-type-mismatch and reports __GNUC__
// as 4, so it needs a branch of its own; ignoring -Wunknown-warning-option
// first keeps the pragma harmless on clangs that know neither spelling.
#if defined(__clang__)
#define DISABLE_WCAST_FUNCTION_TYPE \
  _Pragma("clang diagnostic push") \
  _Pragma("clang diagnostic ignored \"-Wunknown-warning-option\"") \
  _Pragma("clang diagnostic ignored \"-Wcast-function-type\"") \
  _Pragma("clang diagnostic ignored \"-Wcast-function-type-mismatch\"")
#define DISABLE_WCAST_FUNCTION_TYPE_END _Pragma("clang diagnostic pop")
#elif defined(__GNUC__) && __GNUC__ >= 8
#define DISABLE_WCAST_FUNCTION_TYPE _Pragma("GCC diagnostic push") _Pragma("GCC diagnostic ignored \"-Wcast-function-type\"")
#define DISABLE_WCAST_FUNCTION_TYPE_END _Pragma("GCC diagnostic pop")
#else
#define DISABLE_WCAST_FUNCTION_TYPE
#define DISABLE_WCAST_FUNCTION_TYPE_END
#endif

DISABLE_WCAST_FUNCTION_TYPE
#include <nan.h>
DISABLE_WCAST_FUNCTION_TYPE_END
#include <stdlib.h>
#include <unistd.h>
#include <errno.h>
#include <sys/types.h>
#include <pwd.h>
#include <grp.h>
#include <fcntl.h>
#include <string>
#include <string.h>
#include <vector>
#include <memory>
#ifdef __linux__
#include <pthread.h>
#include <limits.h>
#include <linux/capability.h>
#include <linux/magic.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/syscall.h>
#endif

using namespace node;
//using namespace v8;

namespace {
  // Helper methods for setting object properties

  void ObjSet(v8::Local<v8::Object> obj, const char * name, const char * value) {
    Nan::Set(obj,
      Nan::New<v8::String>(name).ToLocalChecked(),
      Nan::New<v8::String>(value).ToLocalChecked()
    ).Check();
  }

  void ObjSet(v8::Local<v8::Object> obj, const char * name, v8::Local<v8::Number> value) {
    Nan::Set(obj,
      Nan::New<v8::String>(name).ToLocalChecked(),
      value
    ).Check();
  }
}


void GetPwNam(const Nan::FunctionCallbackInfo<v8::Value>& info) {
  if (info.Length() < 1) {
    Nan::ThrowTypeError("getpwnam requires 1 argument");
    return;
  }

  Nan::Utf8String pwnam(Nan::To<v8::String>(info[0]).ToLocalChecked());

  int err = 0;
  struct passwd pwd;
  struct passwd *pwdp = NULL;

  int bufsize = sysconf(_SC_GETPW_R_SIZE_MAX);
  if (bufsize == -1)  // value was indeterminant
    bufsize = 16384;
  std::vector<char> buf(bufsize);

  errno = 0;
  if ((err = getpwnam_r(*pwnam, &pwd, buf.data(), bufsize, &pwdp)) || pwdp == NULL) {
    if (errno == 0) {
      info.GetReturnValue().Set(Nan::Null());
      return;
    }
    else {
      Nan::ThrowError(Nan::ErrnoException(errno, "getpwnam_r"));
      return;
    }
  }

  v8::Local<v8::Object> userInfo = Nan::New<v8::Object>();
  ObjSet(userInfo, "name", pwd.pw_name);
  ObjSet(userInfo, "passwd", pwd.pw_passwd);
  ObjSet(userInfo, "uid", Nan::New<v8::Number>(pwd.pw_uid));
  ObjSet(userInfo, "gid", Nan::New<v8::Number>(pwd.pw_gid));
  ObjSet(userInfo, "gecos", pwd.pw_gecos);
  ObjSet(userInfo, "home", pwd.pw_dir);
  ObjSet(userInfo, "shell", pwd.pw_shell);

  info.GetReturnValue().Set(userInfo);
}

void GetPwUid(const Nan::FunctionCallbackInfo<v8::Value>& info) {

  if (info.Length() < 1) {
    Nan::ThrowTypeError("getpwuid requires 1 argument");
    return;
  }

  uid_t pwuid = Nan::To<v8::Integer>(info[0]).ToLocalChecked()->Value();

  int err = 0;
  struct passwd pwd;
  struct passwd *pwdp = NULL;

  int bufsize = sysconf(_SC_GETPW_R_SIZE_MAX);
  if (bufsize == -1)  // value was indeterminant
    bufsize = 16384;
  std::vector<char> buf(bufsize);

  errno = 0;
  if ((err = getpwuid_r(pwuid, &pwd, buf.data(), bufsize, &pwdp)) || pwdp == NULL) {
    if (errno == 0) {
      info.GetReturnValue().Set(Nan::Null());
      return;
    }
    else {
      Nan::ThrowError(Nan::ErrnoException(errno, "getpwuid_r"));
      return;
    }
  }

  v8::Local<v8::Object> userInfo = Nan::New<v8::Object>();
  ObjSet(userInfo, "name", pwd.pw_name);
  ObjSet(userInfo, "passwd", pwd.pw_passwd);
  ObjSet(userInfo, "uid", Nan::New<v8::Number>(pwd.pw_uid));
  ObjSet(userInfo, "gid", Nan::New<v8::Number>(pwd.pw_gid));
  ObjSet(userInfo, "gecos", pwd.pw_gecos);
  ObjSet(userInfo, "home", pwd.pw_dir);
  ObjSet(userInfo, "shell", pwd.pw_shell);

  info.GetReturnValue().Set(userInfo);
  return;
}

void GetGroupList(const Nan::FunctionCallbackInfo<v8::Value>& info) {
  if (info.Length() < 1) {
    Nan::ThrowTypeError("getgrouplist requires 1 argument");
    return;
  }

  Nan::Utf8String name(Nan::To<v8::String>(info[0]).ToLocalChecked());

  int err = 0;
  struct passwd pwd;
  struct passwd *pwdp = NULL;

  int bufsize = sysconf(_SC_GETPW_R_SIZE_MAX);
  if (bufsize == -1)  // value was indeterminant
    bufsize = 16384;
  std::vector<char> buf(bufsize);

#ifdef __linux__
  typedef gid_t result_t;
#else
  typedef int result_t;
#endif

  errno = 0;
  if ((err = getpwnam_r(*name, &pwd, buf.data(), bufsize, &pwdp)) || pwdp == NULL) {
    if (errno == 0) {
      info.GetReturnValue().Set(Nan::Null());
      return;
    }
    else {
      Nan::ThrowError(Nan::ErrnoException(errno, "getpwnam_r"));
      return;
    }
  }

  int ngrp = 64;
  gid_t gid = pwd.pw_gid;

  for (int i = 0; i < 3; i++) {

    std::vector<result_t> groups(ngrp);

    errno = 0;
    err = getgrouplist(*name, gid, groups.data(), &ngrp);
    if (err == -1) {
      // Not enough buffer space; ngrp has the necessary number
      continue;
#ifndef __linux__
    } else if (err != 0) {
      // On BSD, return value is 0 on success
      Nan::ThrowError("Unexpected error calling getgrouplist");
      return;
#endif
    }
    else {
      v8::Local<v8::Array> groupList = Nan::New<v8::Array>();
      for (int j = 0; j < ngrp; j++) {
        Nan::Set(groupList, j, Nan::New<v8::Integer>(groups[j]));
      }
      info.GetReturnValue().Set(groupList);
      return;
    }
  }

  Nan::ThrowError("Unexpected getgrouplist behavior");
  return;
}

void GetGrNam(const Nan::FunctionCallbackInfo<v8::Value>& info) {
  if (info.Length() < 1) {
    Nan::ThrowTypeError("getgrouplist requires 1 argument");
    return;
  }

  Nan::Utf8String name(Nan::To<v8::String>(info[0]).ToLocalChecked());

  errno = 0;
  struct group * group = getgrnam(*name);
  if (!group) {
    if (errno == 0) {
      info.GetReturnValue().Set(Nan::Null());
      return;
    }
    else {
      Nan::ThrowError(Nan::ErrnoException(errno, "getgrnam"));
      return;
    }
  }

  v8::Local<v8::Object> groupInfo = Nan::New<v8::Object>();
  ObjSet(groupInfo, "name", group->gr_name);
  ObjSet(groupInfo, "passwd", group->gr_passwd);
  ObjSet(groupInfo, "gid", Nan::New<v8::Integer>(group->gr_gid));
  v8::Local<v8::Array> members = Nan::New<v8::Array>();
  for (int i = 0; group->gr_mem[i]; i++) {
    members->Set(Nan::GetCurrentContext(), members->Length(),
      Nan::New<v8::String>(group->gr_mem[i]).ToLocalChecked()).Check();
  }
  groupInfo->Set(Nan::GetCurrentContext(),
    Nan::New<v8::String>("members").ToLocalChecked(),
    members).Check();

  info.GetReturnValue().Set(groupInfo);
  return;
}

void AcquireRecordLock(const Nan::FunctionCallbackInfo<v8::Value>& info) {
  // Args: fd, lockType, whence, start, len

  if (info.Length() < 5) {
    Nan::ThrowTypeError("acquireRecordLock requires 5 arguments");
    return;
  }

  v8::Local<v8::Context> ctx = Nan::GetCurrentContext();
  int fd         = info[0]->IntegerValue(ctx).ToChecked();
  short lockType = info[1]->IntegerValue(ctx).ToChecked();
  short whence   = info[2]->IntegerValue(ctx).ToChecked();
  off_t start    = info[3]->IntegerValue(ctx).ToChecked();
  off_t len      = info[4]->IntegerValue(ctx).ToChecked();

  struct flock flk;
  flk.l_type = lockType;
  flk.l_whence = whence;
  flk.l_start = start;
  flk.l_len = len;

  if (-1 == fcntl(fd, F_SETLK, &flk)) {
    if (errno == EACCES || errno == EAGAIN) {
      info.GetReturnValue().Set(Nan::False());
      return;
    } else {
      Nan::ThrowError(Nan::ErrnoException(errno, "acquireRecordLock"));
      return;
    }
  } else {
    info.GetReturnValue().Set(Nan::True());
    return;
  }
}

#ifdef __linux__
// ---------------------------------------------------------------------------
// openAsUser(path, uid, gid, groups, directory, callback)
//   Opens `path` read-only. Calls back with (err, fd).
// findAsUser(path, uid, gid, groups, callback)
//   The same, but the descriptor is only good for fstat (O_PATH), and the user
//   needn't be able to read the file, only to reach it.
// createFileAsUser(path, uid, gid, groups, mode, callback)
//   Creates the file `path` with exactly the permissions `mode`, ignoring
//   umask, and opens it for appending. Calls back with (err, fd). Fails with
//   EEXIST if anything has that name, even a symlink.
// mkdirAsUser(path, uid, gid, groups, callback)
// unlinkAsUser(path, uid, gid, groups, callback)
//   Call back with (err).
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

  enum class UserFileOp { kOpen, kFind, kCreateFile, kMkdir, kUnlink };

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

  const char* UserFileOpName(UserFileOp op) {
    switch (op) {
      case UserFileOp::kOpen: return "openAsUser";
      case UserFileOp::kFind: return "findAsUser";
      case UserFileOp::kCreateFile: return "createFileAsUser";
      case UserFileOp::kMkdir: return "mkdirAsUser";
      case UserFileOp::kUnlink: return "unlinkAsUser";
    }
    return "";
  }

  class AsUserWorker : public Nan::AsyncWorker {
  public:
    AsUserWorker(Nan::Callback* callback,
                 std::unique_ptr<AsUserRequest> request)
      : Nan::AsyncWorker(callback, "shiny-server:asUser"),
        request_(std::move(request)) {}

    // Runs on a libuv thread-pool thread. It must not change credentials
    // itself (rule 2 above); it only runs the dedicated thread to completion.
    void Execute() override {
      pthread_t thread;
      int err = pthread_create(&thread, NULL, AsUserThreadMain,
                               request_.get());
      if (err != 0) {
        request_->error = err;
        return;
      }

      err = pthread_join(thread, NULL);
      if (err != 0) {
        // pthread_join can only fail for a thread that is not joinable or is
        // the caller, neither of which is possible here. If it somehow did,
        // the thread might still be running and writing to request_, which
        // is freed when this worker is. There is no safe way to continue.
        abort();
      }
    }

    // Back on the main thread.
    void HandleOKCallback() override {
      Nan::HandleScope scope;
      if (request_->error != 0) {
        v8::Local<v8::Value> argv[] = {
          Nan::ErrnoException(request_->error, UserFileOpName(request_->op),
                              NULL, request_->path.c_str())
        };
        callback->Call(1, argv, async_resource);
      } else if (request_->fd >= 0) {
        v8::Local<v8::Value> argv[] = {
          Nan::Null(), Nan::New<v8::Integer>(request_->fd)
        };
        callback->Call(2, argv, async_resource);
      } else {
        v8::Local<v8::Value> argv[] = { Nan::Null() };
        callback->Call(1, argv, async_resource);
      }
    }

  private:
    std::unique_ptr<AsUserRequest> request_;
  };

  // A uid or gid argument must be a whole number that fits in 32 bits, and
  // must not be -1 (0xFFFFFFFF), which the system calls treat as "no id".
  bool IsValidId(v8::Local<v8::Value> value) {
    return value->IsUint32() &&
      Nan::To<uint32_t>(value).FromJust() != (uint32_t) -1;
  }
}

// The JS functions documented above, one per operation.
template <UserFileOp op>
void AsUser(const Nan::FunctionCallbackInfo<v8::Value>& info) {
  // Validate strictly. A mistake here would mean checking access as the wrong
  // user.
  const bool isOpen = op == UserFileOp::kOpen;
  const bool isCreate = op == UserFileOp::kCreateFile;
  const int callbackIndex = isOpen || isCreate ? 5 : 4;
  const char* usage =
    "Expected (path: string, uid: number, gid: number, groups: number[], "
    "[openAsUser: directory: boolean], [createFileAsUser: mode: number], "
    "callback: function)";
  if (info.Length() != callbackIndex + 1 || !info[0]->IsString() ||
      !IsValidId(info[1]) || !IsValidId(info[2]) || !info[3]->IsArray() ||
      (isOpen && !info[4]->IsBoolean()) ||
      (isCreate && !info[4]->IsUint32()) ||
      !info[callbackIndex]->IsFunction()) {
    Nan::ThrowTypeError(usage);
    return;
  }

  std::unique_ptr<AsUserRequest> req(new AsUserRequest());
  req->op = op;

  Nan::Utf8String path(info[0]);
  // A NUL byte would silently cut the path short when it reaches open().
  if (path.length() == 0 || strlen(*path) != (size_t) path.length()) {
    Nan::ThrowTypeError("path must be non-empty and contain no NUL bytes");
    return;
  }
  req->path = std::string(*path, path.length());
  req->uid = Nan::To<uint32_t>(info[1]).FromJust();
  req->gid = Nan::To<uint32_t>(info[2]).FromJust();

  v8::Local<v8::Array> groups = info[3].As<v8::Array>();
  for (uint32_t i = 0; i < groups->Length(); i++) {
    v8::Local<v8::Value> group = Nan::Get(groups, i).ToLocalChecked();
    if (!IsValidId(group)) {
      Nan::ThrowTypeError(usage);
      return;
    }
    req->groups.push_back(Nan::To<uint32_t>(group).FromJust());
  }

  if (isOpen)
    req->directory = Nan::To<bool>(info[4]).FromJust();
  if (isCreate)
    req->mode = Nan::To<uint32_t>(info[4]).FromJust();

  Nan::Callback* callback =
    new Nan::Callback(info[callbackIndex].As<v8::Function>());
  Nan::AsyncQueueWorker(new AsUserWorker(callback, std::move(req)));
}
#endif // __linux__

#ifdef __linux__
// readlinkFd(fd)
//   Returns what a symlink says, given a descriptor of the symlink itself
//   (opened with O_PATH | O_NOFOLLOW). Node can only read a symlink by path,
//   and then it could be another one by now. See lib/core/root-path.ts.
void ReadlinkFd(const Nan::FunctionCallbackInfo<v8::Value>& info) {
  if (info.Length() != 1 || !info[0]->IsInt32()) {
    Nan::ThrowTypeError("Expected (fd: number)");
    return;
  }

  char target[PATH_MAX];
  ssize_t length = readlinkat(Nan::To<int32_t>(info[0]).FromJust(), "", target,
                              sizeof(target));
  if (length == -1) {
    Nan::ThrowError(Nan::ErrnoException(errno, "readlinkFd"));
    return;
  }
  if ((size_t) length == sizeof(target)) {
    // It may have been cut short.
    Nan::ThrowError(Nan::ErrnoException(ENAMETOOLONG, "readlinkFd"));
    return;
  }
  info.GetReturnValue().Set(
    Nan::New<v8::String>(target, length).ToLocalChecked());
}
#endif // __linux__

NAN_MODULE_INIT(Initialize) {
  Nan::Export(target, "getpwnam", GetPwNam);
  Nan::Export(target, "getpwuid", GetPwUid);
  Nan::Export(target, "getgrouplist", GetGroupList);
  Nan::Export(target, "getgrnam", GetGrNam);
  Nan::Export(target, "acquireRecordLock", AcquireRecordLock);
#ifdef __linux__
  // Only Linux has per-thread credentials. Elsewhere the JS side falls back
  // to a stricter owner-only check; see lib/core/read-as-user.ts.
  Nan::Export(target, "openAsUser", AsUser<UserFileOp::kOpen>);
  Nan::Export(target, "findAsUser", AsUser<UserFileOp::kFind>);
  Nan::Export(target, "createFileAsUser", AsUser<UserFileOp::kCreateFile>);
  Nan::Export(target, "mkdirAsUser", AsUser<UserFileOp::kMkdir>);
  Nan::Export(target, "unlinkAsUser", AsUser<UserFileOp::kUnlink>);
  Nan::Export(target, "readlinkFd", ReadlinkFd);
#endif

  // acquireRecordLock passes lockType and whence straight through to
  // struct flock, so the caller has to supply this platform's values -- and
  // they differ: F_WRLCK is 1 on Linux but 3 on macOS/BSD, where 1 means
  // F_RDLCK. JS used to hardcode the Linux numbers, which silently downgraded
  // the pidfile's exclusive lock to a shared one on macOS. Export the real
  // ones so there is nothing to get wrong.
  Nan::Set(target, Nan::New("F_RDLCK").ToLocalChecked(), Nan::New(F_RDLCK));
  Nan::Set(target, Nan::New("F_WRLCK").ToLocalChecked(), Nan::New(F_WRLCK));
  Nan::Set(target, Nan::New("F_UNLCK").ToLocalChecked(), Nan::New(F_UNLCK));
  Nan::Set(target, Nan::New("SEEK_SET").ToLocalChecked(), Nan::New(SEEK_SET));
}
DISABLE_WCAST_FUNCTION_TYPE
NODE_MODULE(posix, Initialize)
DISABLE_WCAST_FUNCTION_TYPE_END
