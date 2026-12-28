---
title: Native Components And The Privilege Model
description: What the two C++ pieces of shiny-server actually do — the `posix` node-gyp addon (src/posix.cc: getpwnam/getpwuid/getgrouplist/getgrnam/acquireRecordLock lookups, plus openAsUser/findAsUser/createFileAsUser/mkdirAsUser/unlinkAsUser, which do one file operation with a user's permissions on a private thread, for home directories, site_dir and app_dir) and the `shiny-server` launcher binary (src/launcher.cc: a non-setuid exec trampoline built by CMake, NOT a privilege helper, despite CLAUDE.md) — plus the real privilege model: server stays root, workers drop to `run_as` by shelling out to `su`, supplementary groups, root-vs-non-root config validation, macOS/dev vs Linux, and the node-gyp-vs-CMake build split. Read before touching user switching, `run_as`, log-file ownership, `members_of`, the pidfile lock, reading files in users' home directories, site_dir or app_dir, or anything under src/.
---

# Native Components And The Privilege Model

Shiny Server has exactly two pieces of C++:

1. **`posix`** — a Node addon (`src/posix.cc`, built by `binding.gyp`) that
   exposes a handful of POSIX identity calls Node doesn't provide.
2. **`shiny-server`** — a standalone native executable (`src/launcher.cc`, built
   by CMake) that is the entry point installed on `PATH`.

Neither is setuid. The only identity change in either is in the addon's
`...AsUser` functions, which switch one private thread for one file operation.
Apps get their account from `su`.

> ## Correcting the record
>
> The project's `CLAUDE.md:62` says of `src/`: *"C++ launcher (`launcher.cc`)
> and POSIX bindings (`posix.cc`) compiled via node-gyp. Provides user/group
> switching and Unix permissions management."* **Two of those three claims are
> wrong**, and they are a persistent source of confusion:
>
> - `src/launcher.cc` never calls `setuid`, `setgid`, `initgroups`, or `su`. It
>   is a ~128-line front-end shim that locates the install base directory and
>   `execv`s into the bundled Node. It is not setuid, and nothing in
>   `packaging/` sets a setuid bit on it.
> - `src/posix.cc` never changes the identity of the server's process. It has
>   passwd/group *lookups*, one `fcntl` record lock, and the `...AsUser` file
>   operations below, each on a thread of its own.
> - Real `run_as` user switching is done by shelling out to `su` from
>   `lib/worker/app-worker.ts` (`wrapWithUserSwitch`, line 654). The only native
>   involvement is `posix.getpwnam` to resolve the username.
> - `lib/worker/run-as.js` *does* contain `setuid`/`setgid`/`initgroups`, but it
>   is **dead code** — nothing in `lib/`, `test/`, `tools/`, `scripts/`, or
>   `src/` requires it. Do not read it as the live mechanism.
> - Only `posix.cc` is compiled by node-gyp. `launcher.cc` is built by **CMake**
>   (`src/CMakeLists.txt`); node-gyp never sees it (`binding.gyp:1-10` lists
>   `src/posix.cc` as its sole source). See "Build wiring" below.

## The `posix` addon — what Node can't do

Node's built-ins cover *changing* identity (`process.setuid`, `setgid`,
`initgroups`) but not *querying* the user/group databases, and not POSIX record
locks, and Node has no way to open a file with another user's permissions.
`Initialize` at the end of `src/posix.cc` exports these functions:

| Export | Backed by | Used for |
|---|---|---|
| `getpwnam(name)` | `getpwnam_r` (`src/posix.cc:57`) | resolve `run_as` user → uid/gid/home/shell (`lib/scheduler/scheduler.js:171`, `lib/router/user-dirs-router.js:66`) |
| `getpwuid(uid)` | `getpwuid_r` (`src/posix.cc:98`) | name of the current process user (`lib/core/permissions.js:30`) |
| `getgrouplist(name)` | `getgrouplist` (`src/posix.cc:141`) | **supplementary groups** of a user, for `members_of` access control (`lib/router/user-dirs-router.js:72`) |
| `getgrnam(name)` | `getgrnam` (`src/posix.cc:209`) | group name → gid when parsing `members_of` (`lib/router/config-router.js:441`) |
| `acquireRecordLock(fd, type, whence, start, len)` | `fcntl(F_SETLK)` (`src/posix.cc:247`) | non-blocking exclusive lock on the pidfile (`lib/core/fsutil.js:144`) |
| `createFileAsUser(path, uid, gid, groups, mode, cb)`, `mkdirAsUser` and `unlinkAsUser` `(path, uid, gid, groups, cb)` | the same private-pthread mechanism as `openAsUser`. **Linux only** | creating and deleting app logs in `~/ShinyApps/log` as the home directory's owner, via `lib/core/user-log.ts` |
| `readlinkFd(fd)` | `readlinkat(fd, "")`. **Linux only** | reading a symlink held open, via `lib/core/root-path.ts` |
| `openAsUser(path, uid, gid, groups, directory, cb)` | raw `setgroups`/`setfsgid`/`setfsuid` syscalls + `open` on a private pthread. **Linux only**; not exported elsewhere | opening files in a `user_dirs`/`user_apps` home directory with that user's permissions, and in a `site_dir`/`app_dir` with the `run_as` account's, via `lib/core/read-as-user.ts`. See below |
| `findAsUser(path, uid, gid, groups, cb)` | the same as `openAsUser`, but with `O_PATH`: the user must be able to reach the file, not read it. **Linux only** | `stat` as the `run_as` account, for the `python` setting (`statAsUser` in `lib/core/read-as-user.ts`), and checking that the user may enter a folder (`checkDirectoryAsUser`) |

Notes and portability details worth knowing:

- All lookups return `null` (not an error) when the entry simply doesn't exist —
  the code distinguishes "not found" from "error" by checking `errno == 0`
  (`src/posix.cc:75-84`). Callers rely on this: `lib/worker/app-worker.ts:124`
  rejects with "User X does not exist" on a `null` pw.
- `getgrouplist`'s result type differs by platform: `gid_t` on Linux, `int` on
  BSD/macOS, and on BSD a non-zero return is an error while on Linux it isn't
  (`src/posix.cc:158-193`). It retries up to 3 times, growing the buffer from an
  initial 64 groups (`src/posix.cc:176-203`).
- `acquireRecordLock` returns `false` (rather than throwing) for
  `EACCES`/`EAGAIN` — i.e. "someone else holds it"
  (`src/posix.cc:268-275`). `createPidFile` (`lib/core/fsutil.js:141-155`) turns
  that into the "Is another instance of shiny-server running?" error at
  `lib/main.js`. A record lock (not a lockfile) is used so the lock dies
  with the process, even on SIGKILL.
- The addon is loaded by **absolute relative path** — `require('../../build/Release/posix')`
  in `lib/core/permissions.js:13`, `lib/core/fsutil.js:16`,
  `lib/scheduler/scheduler.js:29`, `lib/worker/app-worker.ts:32`,
  `lib/router/router.js:22`, `lib/router/user-dirs-router.js:16`,
  `lib/router/config-router.js:26`, `lib/worker/run-as.js:22`. There is no
  `bindings`-style resolution and no Debug fallback, so `build/Release/posix.node`
  must exist or the server won't boot. This is why `build/` is one of the
  directories installed into the package (`CMakeLists.txt:40`).

## The `launcher` binary — a path-discovery trampoline, not a setuid helper

`src/launcher.cc` is **not** setuid; nothing in `packaging/` sets a setuid bit,
and the systemd unit runs the process as root by omission (no `User=` in
`config/systemd/shiny-server.service`). Its stated purpose
(`src/launcher.cc:33-34`) is "to provide a clean entry point for shiny-server,
that is capable of running either daemonized or not."

What it actually does (`src/launcher.cc:38-66`):

1. Find its own absolute path, then take `dirname(dirname(...))`
   (`src/launcher.cc:125`) — so a binary at `/opt/shiny-server/bin/shiny-server`
   yields base dir `/opt/shiny-server`.
2. Build `<base>/ext/node/bin/shiny-server` and `<base>/lib/main.js`
   (`src/launcher.cc:45-46`).
3. `execv` the bundled Node with `main.js` prepended to the original argv
   (`src/launcher.cc:49-58`). Argument contract: **argv[0] is discarded**;
   `argv[1..]` are forwarded verbatim as `argv[2..]` of the new process. So
   `shiny-server --pidfile /x` becomes
   `<base>/ext/node/bin/shiny-server <base>/lib/main.js --pidfile /x`.
   `execv` replaces the image, so it inherits the same pid, uid, fds, and
   environment.

Why a native binary instead of a shell script:

- **Self-location without `$0` games.** Path discovery is platform-specific:
  `readlink("/proc/<pid>/exe")` on Linux (`src/launcher.cc:74-113`),
  `_NSGetExecutablePath` on macOS (`src/launcher.cc:114-120`), and a hard
  `#error "Unsupported platform"` otherwise (`src/launcher.cc:121-123`). This
  makes the install relocatable — the whole tree can live anywhere.
- **Same-pid exec**, which is what makes systemd's `Type=simple` /
  `$MAINPID` (`config/systemd/shiny-server.service`) and the pidfile agree.
- **Process name.** `external/node/install-node.sh:61` copies `ext/node/bin/node`
  to `ext/node/bin/shiny-server` purely so that `ps` shows `shiny-server` rather
  than `node`. `install-node.sh:62` then deletes the bundled `npm`.

`src/launcher.h.in` defines `SHINY_SERVER_DEFAULT_BIN_PATH` from
`${CMAKE_INSTALL_PREFIX}`, but **`launcher.cc` never references it** — it is
dead configuration left over from an earlier design. The generated `src/launcher.h`
is gitignored (`.gitignore:9`), as is the built `bin/shiny-server`
(`.gitignore:5`).

## The privilege model

**The server process stays root for its entire life.** There is no
`process.setuid` anywhere in `lib/main.js` or the request path. The only
`setuid`/`setgid`/`initgroups` calls anywhere in the tree are in the dead
`lib/worker/run-as.js:29-31` (see below). Root is retained because the server
must:

- bind privileged ports (`listen 80`),
- `getpwnam` arbitrary users and serve their home dirs (`user_dirs`,
  `user_apps`), but only what each user could read; see "Reading files in a
  user's home directory" below,
- create and `chown` per-app log files and bookmark-state dirs to the app user
  (`lib/worker/app-worker.ts:193-250`, `:256-305`). Not in home directories:
  there the log is created as the home directory's owner; see "App logs in a
  user's home directory" below,
- and, crucially, `su` to *any* `run_as` user.

**Workers drop privileges via `su`, not via `setuid` in Node, and not via any
native code.** The rationale is in the comment at
`lib/worker/app-worker.ts:314-316`: "Spawn worker process via `su`, to ensure
proper `setgid`, `initgroups`, `setuid`, etc. are called correctly." Delegating
to `su` also gets the login-session machinery (PAM on Linux), environment
initialization, and supplementary groups for free rather than reimplementing
them.

The construction of that command lives in `wrapWithUserSwitch`
(`lib/worker/app-worker.ts:654-682`) and is documented in detail in
`memory-bank/appWorkers.md`. Two facts matter for the privilege story:

- Every path and argument is passed through `bash.escape()`
  (`app-worker.ts:662-664`) before landing inside `su ... -c "<string>"`. That
  is the injection boundary; do not add an unescaped interpolation there.
- The child is spawned `detached: true` (`lib/worker/app-worker.ts:391-397`) so
  signals reach the whole process group — `su` forks the real worker, and
  killing only `su` would orphan the app.

### Security invariants

- **`lib/worker/app-worker.ts:334-335`: never launch a worker as root.** If the
  server is superuser and `switchUser` is false (meaning `appSpec.runAs` equals
  the current user, i.e. root), it throws "Aborting attempt to launch worker
  process as root". `switchUser` is computed at `app-worker.ts:325-326` as
  `runAs !== null && processUser !== runAs`.
- **`appSpec.runAs` must be a plain string by launch time.** `run_as` in config
  can hold a *list* (including the `:HOME_USER:` keyword); `SquashRunAsRouter`
  (`lib/router/squash-run-as-router.js`, wired at `lib/main.js`) collapses it,
  and `app-worker.ts:328-332` asserts the collapse happened. A non-string here
  would reach the `su` command line.
- **`permissions.canRunAs(user)`** (`lib/core/permissions.js:37-39`) is the
  single definition of "may I become this user": true iff we are root, or the
  user *is* us. Config validation uses it (`lib/router/config-router.js:44-48`).
- **Worker addresses/secrets never appear in argv.** The whole `ShinyInput` blob
  goes over stdin specifically so `ps` can't leak it
  (`lib/worker/app-worker.ts:317-319`). See `memory-bank/transportLayer.md`.
- **Stdin, not env, for secrets** — but note `lib/worker/run-as.js:44-47` (dead
  code) does pass `SHINY_PORT` via environment.

### Reading files in a user's home directory

For `user_dirs` and `user_apps`, root serves files out of `~user/ShinyApps`,
which the user controls, including symlinks and hard links that can point
anywhere. Until GHSA-jqhf-mcc4-g636 root followed them, so any local user
could publish `/etc/shadow`. The rule now: **root reads a file there only if
the user could have, and only through `lib/core/read-as-user.ts`.** That
module opens the file once with the user's permissions and everything is read
from that descriptor; nothing reopens the path, which would let the user swap
a symlink between check and read.

- **Linux: `posix.openAsUser`.** Linux credentials are per thread at the
  kernel level, so the addon starts a pthread just for the open, gives *that
  thread* the user's groups/fsgid/fsuid with raw `syscall()`s, opens, and lets
  the thread exit. Two rules make it safe: never the glibc wrappers (POSIX
  makes glibc's `setgroups` apply to *every* thread, so it would switch the
  whole server), and never change credentials on a libuv pool thread (they
  are reused for every request's I/O). `setfsuid` can't report failure, so the
  thread reads the ids back with `setfsuid(-1)` and refuses on mismatch. It then
  gives up every capability with `capset`, because `setfsuid` drops only the
  file-related ones, and none at all under the `no_setuid_fixup` securebit. The
  open uses `O_CLOEXEC` (raw `open` doesn't add it, and workers would inherit
  the descriptor) and `O_NONBLOCK` (a FIFO would otherwise block a thread
  forever).
- **Linux: `/proc/self` needs its own check.** The thread has the user's ids
  but is still part of the server's process, so the kernel lets it through the
  server's own `/proc/self/fd/N` links, which skip the permissions of every
  directory above the file. `OpenVerified` therefore asks for the opened file's
  real path (`readlink /proc/self/fd/N`), and refuses unless the user can reach
  the same inode by that path, without meeting a symlink on the way
  (`OpenWithoutSymlinks`). A real path has none, so one there means the user is
  swapping folders to lead the check back through `/proc`. It refuses anything in `/proc` outright, even
  what the user could read. `openat2(RESOLVE_NO_MAGICLINKS)` would be neater but
  needs Linux 5.6. Create, mkdir and unlink reach the parent folder the same way.
- **Elsewhere (macOS dev): owner-only fallback.** Root opens the file, and
  the descriptor's `fstat` must show the user as owner. Stricter than the
  kernel. Directory listings there are by path, re-checked by inode
  afterwards, leaving a narrow race that can leak only names.
- Only regular files and directories are accepted, even if the user could
  open a FIFO or device.
- Covered by `test/read-as-user-root.js` and `test/site-files-root.js`, which
  need Linux and root; CI runs them as root.

Callers: static files (`directory-router.js` overrides `send`'s private
`send()`/`stream()` per request so headers come from the descriptor's
`fstat` and the body from the descriptor), directory listings, the Rmd
`index.html`, `.shiny_app.conf` (`app-config.js`), and the error pages' log
tail (`fsutil.safeTail_p`). They know an app is in a home directory from
`settings.readFilesAs` (the username), which `UserDirsRouter` sets.

Still read as root, deliberately: the `restart.txt` stat (only an mtime), and
the `readdir` that detects whether a directory is an app. In a home directory,
`DirectoryRouter.$mayRevealApp_p` hides the answer if a symlink led to a folder
the user can't enter. Nothing in a hidden app's folder is served as a static file
either, since that could be the app's source. Without a symlink it skips the user lookup, which would
otherwise hold up every request to an app.

### Reading files in site_dir and app_dir

The same module serves these, as the **`run_as` account**
(`permissions.readFilesAs`). Whoever can write there, a publisher or an app, can
already run code as that account, so what it can read is the right limit: links
between users' folders keep working, whoever made them, and hard links need no
rule of their own. This covers static files, listings, the Rmd `index.html` and
`.shiny_app.conf`. `settings.readFilesAs` stays unset, because it also means
"this app is in a home directory" (logs, for example). App detection still reads
as root here, so a publisher can learn whether a root-only folder holds an app.

A folder's URL needs only permission to enter the folder, so one with mode 711
serves its `index.html`, but no listing. That goes for home directories too.

`rememberFileUser` keeps a user's uid and groups for a minute, for these files and
for home directories, because the lookup blocks the server. So a change to the
groups takes that long to apply; a reload or restart applies it at once
(`createRouter_p` calls `forgetFileUsers`). Launching an app always looks the user
up again. File permissions are never
remembered: the kernel checks them on every open. Apps that are already running
keep their old groups until they exit, whatever the server does.

It applies only as root on Linux. Otherwise the server reads files itself.

If `run_as` holds only `:HOME_USER:`, there is no account to read as, so nothing
is served. `pickFileReader` in `config-router.js` warns about it at startup; it
isn't an error, because the `user_dirs` locations still work.

`resolvePython_p` also looks at the `python` path as the `run_as` account, with
`posix.findAsUser` (`O_PATH`: the account must reach the file, not read it).
The app can choose that path, and visitors see the error. Whether the account may
execute the file is judged from the mode bits of that same `stat`, not with
`fs.access`, which would answer for root. With an ACL the bits can't rule it out,
so then the answer is yes, and a mistake shows up when the app starts.

### The helper process (not used yet)

`lib/core/user-files.ts` does the same file operations without the addon, so that
the addon can go away. It starts one helper, `lib/core/user-file-helper.ts`, which
switches its *effective* user and groups, does one operation, and switches back.
Node can only switch the whole process, so the rule there is: everything between
the two switches is synchronous, and nothing in that file may start an
asynchronous file operation.

- The helper can't hand over a descriptor, since Node only sends sockets. So it
  keeps the file, and its contents go through the IPC channel.
- It does one thing at a time. If a network drive hangs, it is killed after a
  timeout and replaced, and every file it had open is lost.
- `openVerified` there is a port of `OpenVerified` in `src/posix.cc`, with the
  same reason: a process may always use its own `/proc/self`.

Covered by `test/user-files-root.js` (Linux and root) and `test/user-files.js`.

### App logs in a user's home directory

`lib/core/user-log.ts` creates and deletes logs in `~/ShinyApps/log` as the
home directory's owner, with the same kernel mechanism. Before, root created and
`chown`ed them by path, so a planted symlink could redirect root. The file is
opened with `O_EXCL`, so it is certain to be new and the owner's; root then
writes the app's stderr through the descriptor. Even the `chmod` happens on the
owner's thread, because NFS with `root_squash` refuses root's. The `run_as`
account gets no access, which matters with a fixed account: every user's apps
run as it.

`reclaimLogFolder` is the one place root changes something there. Versions up to
1.5.25 gave the folder to the `run_as` account, so its owner couldn't write to
it. At app launch, root gives it back if `log` is a real folder (`O_NOFOLLOW`)
owned by the `run_as` account, inside a folder owned by the home directory's
owner. The parent check stops `~/ShinyApps` being a symlink to the account's own
files. Everything is checked and changed through descriptors. It happens at
launch, not at server start, because the server doesn't know which users exist
until a URL names one. It is best effort: if root may not look (`root_squash`),
the server logs a warning and still tries to create the log as the owner. Old
log files keep their owner.

Covered by `test/user-log-root.js` (Linux and root; CI runs it) and
`test/user-log.js`.

### App logs in `log_dir`

The packages give `/var/log/shiny-server` to `shiny`, and root creates each log
in it (`createLogFile` in `lib/worker/app-worker.ts`). Root can't be replaced by
the `run_as` account here, as it was in home directories, because `log_dir` may
be a folder only root can write to. So these rules hold instead:

- The log must be a new file (`"ax"`, `O_EXCL`), so a planted symlink or hard
  link is refused and the launch fails. Before, root opened, `chown`ed and
  `chmod`ed whatever the link led to.
- Root doesn't follow a symlink an app could have put anywhere on the path to
  the folder. See the next section.
- A log folder root just made is `chown`ed through a descriptor, and only if it
  is empty and root's.
- `/dev/null`, which stands for no `log_dir`, is never `chown`ed.
- `fsutil.safeTail_p` returns the error pages' excerpt only if the path
  is not a symlink and the `run_as` account owns the file, since the app may
  have replaced its log with a link.

Covered by `test/app-log-root.js` (Linux and root), `test/app-worker.js` and
`test/integration/app-log-excerpt.js`.

### Paths root opens through a folder an app can write to

`lib/core/root-path.ts` opens the `access_log` file and `log_dir`. Both are
often in or below `/var/log/shiny-server`, where an app can replace a file or a
folder with a symlink. It walks the path one name at a time, holding each step
open with `O_PATH`, and follows a symlink only if

- only root can change the folder that holds it, or
- the symlink belongs to root and has no other hard link.

The second rule is there for symlinks an admin made in the app's folder, such as
`access.log -> /dev/stdout` in a Dockerfile. A link to the server's own stdout or
stderr is followed whoever owns it, because a `chown -R` in a Dockerfile changes
that. A server that isn't root skips these rules: its apps run as its own
account. An access log that is a hard link, or another account's
FIFO, is refused too, unless only root can change its folder. Links in `/proc`,
which is where `/dev/stdout` leads, are followed by the kernel, because what they
say isn't always a path.

`posix.readlinkFd` reads the symlink that was checked; Node can only read one by
path, and by then it could be another. On macOS all this is done by path, so
someone could win a race there.

Known limit: with `user_allow_other` in `/etc/fuse.conf` (off by default), an app
can mount a FUSE file system that claims its symlinks belong to root.

Still by path: deleting an app's log when the app exits. An app that swaps the
folder could redirect that, but only to a file with the log's own unique name.

`createBookmarkStateDirectory` uses `openOrCreateFolder` too, so the same rules
hold for `bookmark_state_dir`.

Covered by `test/root-path-root.js` (Linux and root), `test/root-path.js` and
`test/integration/access-log.js`.

### Supplementary groups

Two distinct uses, both via the `posix` addon:

- **Access control (`members_of`).** `lib/router/config-router.js:436-451`
  resolves each configured group name to a gid with `posix.getgrnam` at config
  parse time (failing fast on unknown groups). At request time,
  `lib/router/user-dirs-router.js:71-74` calls `posix.getgrouplist(username)` and
  intersects with those gids; an empty intersection means the request resolves to
  no app (a 404), not a 403.
- **Worker identity.** Supplementary groups for the worker process itself are
  established by `su`, not by Node — that is one of the main reasons `su` is used
  (`lib/worker/app-worker.ts:314-316`).

### Root vs. non-root startup

`checkPermissions()` (`lib/router/config-router.js:42-100`), called from
`createRouter_p` at `config-router.js:37`, validates the config against the
current identity *before* the router is built:

- **As root:** if the config uses exactly one `run_as` user, no `user_apps`/
  `user_dirs`, and no port under 1024, it logs "Running as root unnecessarily is
  a security risk!" (`config-router.js:67-71`) and otherwise proceeds.
- **As non-root:** it throws a config-node-attributed error for any `run_as` the
  process can't satisfy (`config-router.js:78-85`), for `user_apps`
  (`:87-90`), for `user_dirs` (`:91-94`), and for `listen` ports below 1024
  (`:96-100`). Errors go through `throwForNode` so the message points at the
  offending config line.

This means a non-root dev instance works fine as long as `run_as` names the
developer's own account and the port is ≥1024 — the standard
`npm start -- --config ...` workflow.

### `lib/worker/run-as.js` is dead code

Nothing references it (grep for `run-as` finds only `squash-run-as-router.js`).
It's a leftover alternative to `su`: drop privileges in-process with
`posix.getpwnam` + `setgid`/`initgroups`/`setuid`
(`lib/worker/run-as.js:27-31`), then `spawn` the real command with a hand-built
env. It also only forwards four `SHINY_*` env vars
(`run-as.js:44-47`), which predates the stdin-based `ShinyInput` protocol. Treat
it as historical; don't wire it back up without revisiting the escaping and env
story.

## macOS / dev vs. production Linux

The codebase supports macOS well enough to develop and test on, but not to
deploy on:

- `src/launcher.cc` compiles on Linux and macOS only
  (`src/launcher.cc:74`, `:114`, `:121-123`).
- `src/posix.cc:158-162` and `:188-193` branch on `__linux__` for `getgrouplist`
  types and error conventions.
- `wrapWithUserSwitch` (`lib/worker/app-worker.ts:667-673`) uses a different
  `su` invocation on non-Linux because macOS `su` lacks `-s`.
- Defaults such as `/var/shiny-server/sockets`, `/srv/shiny-server`, and
  `/var/log/shiny-server` (`config/default.config`) don't exist on a Mac; dev
  usually runs non-root with a custom config.
- Packaging (deb/rpm via CPack, `CMakeLists.txt:80+`) is Linux-only, and the
  `shiny` service account is created (`useradd -r -m shiny`) by the postinst
  scripts (`packaging/debian-control/postinst.in:7-16`), which also symlink
  `/usr/bin/shiny-server` to the launcher (`postinst.in:6`) and chown
  `/var/log/shiny-server` to `shiny` (`postinst.in:41`).
- Running non-root on a dev box means `permissions.isSuperuser()` is false, so
  workers are spawned **without** `su` at all (`app-worker.ts:325-326`,
  `:373-375`) — the user-switching path is effectively untested locally. Keep
  that in mind when changing it.

## Build wiring — two build systems, two artifacts

**node-gyp / `binding.gyp` → `build/Release/posix.node`.** `binding.gyp` is
minimal (`binding.gyp:1-10`): one target `posix`, one source `src/posix.cc`, and
an include dir resolved by shelling out to `node -e "require('nan')"`. NAN is a
regular npm dependency (`nan` in `package.json`), so the addon is rebuilt
automatically by `npm install`. `binding.gyp` itself is installed into the
package (`CMakeLists.txt:68`) so the addon can be rebuilt in place.

**CMake → `bin/shiny-server` (the launcher).** `src/CMakeLists.txt` is two
lines: `configure_file` for `launcher.h.in` → `src/launcher.h`, then
`add_executable(shiny-server launcher.cc)`. The top-level
`CMakeLists.txt:5` sets `CMAKE_RUNTIME_OUTPUT_DIRECTORY` to `<source>/bin`, so
the binary lands *in the source tree* at `bin/shiny-server` (gitignored) rather
than in a build dir. `CMakeLists.txt:57-61` then installs `bin/node`, `bin/npm`,
`bin/shiny-server`, and the generated `bin/deploy-example` into
`<prefix>/shiny-server/bin`.

**What CMake does not build:** the JS/TS. `CMakeLists.txt:38-52` installs
`lib`, `node_modules`, `build`, `R`, `python`, `ext`, etc. wholesale with
`USE_SOURCE_PERMISSIONS` — meaning `npm install` (which runs node-gyp and
produces `build/Release/posix.node`) and `npm run build` (tsc) must have been run
*before* CMake's install step. `external/pandoc` is a separate subproject
(`CMakeLists.txt:36`) and Node itself is downloaded by
`external/node/install-node.sh` into `ext/node`.

Layout of a finished install (`--prefix /opt` → `/opt/shiny-server/`):

```
/opt/shiny-server/bin/shiny-server        <- native launcher (src/launcher.cc)
/opt/shiny-server/ext/node/bin/shiny-server <- copy of node (install-node.sh:61)
/opt/shiny-server/lib/main.js             <- JS entry point
/opt/shiny-server/build/Release/posix.node<- node-gyp addon
```

The launcher's `dirname(dirname(argv0))` walk (`src/launcher.cc:125`) is exactly
what ties the first line to the other three.
