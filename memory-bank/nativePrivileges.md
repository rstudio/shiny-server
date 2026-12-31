---
title: Native Component And The Privilege Model
description: How a server that stays root acts as other accounts — the one piece of C++ (src/posix.cc, wrapped by lib/core/posix.ts and committed ready-built in lib/native by tools/build-native.sh), which does one file operation with a user's permissions on a private thread, for home directories, site_dir and app_dir, and reads open symlinks; tools/compile-native.mts, which compiles it where no ready-built file works; root-path.ts, which opens the access log, log_dir and bookmark_state_dir and refuses symlinks an app could have made; command-backed account lookups (lib/core/user-db.ts: getent/id/dscacheutil); BSD descriptor locking for the pidfile via a short-lived flock/lockf helper (lib/core/pidfile.ts); the bin/shiny-server launcher script; and the privilege model: server stays root, workers drop to `run_as` by shelling out to `su`, supplementary groups, root-vs-non-root config validation, macOS/dev vs Linux. Read before touching user switching, `run_as`, log-file ownership, `members_of`, the pidfile lock, reading files in users' home directories, site_dir or app_dir, or anything under src/.
---

# Native Component And The Privilege Model

`src/posix.cc` is the only C++. It does file operations with another user's
permissions, and reads symlinks that are already open. Node can't do either: it
can only switch the whole process, can't receive an open file from another
process, and reads a symlink only by path. Apps get their account from `su`.

Other jobs that need the system are done without C++:

1. **User/group/membership lookups** → `lib/core/user-db.ts`, which shells out
   to platform account commands (see below).
2. **The `--pidfile` lock** → `lib/core/pidfile.ts`, which has a short-lived
   `flock`/`lockf` helper take a BSD descriptor lock on an already-open fd.
3. **The launcher** → `bin/shiny-server`, a shell script.

## The C++ addon

`src/posix.cc` has two functions, `asUser` and `readlinkFd`. `lib/core/posix.ts`
checks the arguments, makes the errors, and exports these, on Linux only:

| Function | Used for |
|---|---|
| `openAsUser` | opening files in a `user_dirs`/`user_apps` home directory with that user's permissions, and in a `site_dir`/`app_dir` with the `run_as` account's, via `lib/core/read-as-user.ts` |
| `findAsUser` | like `openAsUser`, but with `O_PATH`: the user must be able to reach the file, not read it. `stat` as the `run_as` account, for the `python` setting (`statAsUser` in `lib/core/read-as-user.ts`), and checking that the user may enter a folder (`checkDirectoryAsUser`) |
| `createFileAsUser`, `mkdirAsUser`, `unlinkAsUser` | creating and deleting app logs in `~/ShinyApps/log` as the home directory's owner, via `lib/core/user-log.ts` |
| `readlinkFd` | reading a symlink held open, via `lib/core/root-path.ts` |

See "Reading files in a user's home directory" below for how they work.

It is **committed ready-built** in `lib/native`, for x64 and arm64 with glibc. After changing it, run
`tools/build-native.sh` and commit the result; the `native` CI job builds it again
and compares. It uses only Node-API, so one file works with every Node version.
On other Linux machines, such as other processors, `npm install` runs
`tools/compile-native.mts`, which compiles `lib/native/posix-compiled-here.node`.
That file is used only if no ready-built one loads. Alpine still doesn't work:
`user-db.ts` calls `getent` with `--`, and `pidfile.ts` calls `flock` with `-E`,
which Alpine's own versions don't know. On macOS and FreeBSD nothing is loaded.

## Account lookups — `lib/core/user-db.ts`

Node's built-ins cover *changing* identity (`process.setuid`, `setgid`,
`initgroups`) but not *querying* the user/group databases. `user-db.ts` runs
the host's own account utilities, so lookups stay
aware of NSS (Linux) and Directory Service (macOS) — LDAP/SSSD/centrally
managed accounts resolve exactly as local ones do. Parsing `/etc/passwd` or
`/etc/group` directly is deliberately **not** a fallback; it would bypass that
directory.

Public surface:

| Function | Backed by (Linux / macOS) | Used for |
|---|---|---|
| `getCurrentUser()` | `os.userInfo()` | name of the current process user (`lib/core/permissions.ts`) |
| `lookupUser_p(name)` | `getent -- passwd` / `id -P --` | resolve `run_as` user → `{name, uid, gid, home}` (`lib/scheduler/scheduler.ts`, `lib/router/user-dirs-router.ts`, `lib/worker/app-worker.ts`) |
| `lookupGroup(name)` (sync) | `getent -- group` / `dscacheutil -q group -a name` | group name → gid when parsing `members_of` (`lib/router/config-router.ts`) |
| `getGroupIds_p(name)` | `id -G --` (both) | **supplementary groups** of a user, for `members_of` access control (`lib/router/user-dirs-router.ts`) |

Contract details worth knowing:

- A clean "not found" maps to `null` (getent status 2, `id` status 1, empty
  `dscacheutil` output). Callers rely on this: `launchWorker_p`
  (`lib/worker/app-worker.ts`) rejects with "User X does not exist" on a null
  pw, and `user-dirs-router` treats null as fall-through (404, not 403).
  Command launch failures, unexpected exit statuses, and malformed successful
  output **throw/reject** — they are operational errors, not "not found".
- Only names are looked up, never IDs, although the commands accept both:
  `/~1000/` must not find the user with user ID 1000. An all-digit *user* name
  works; an all-digit *group* name doesn't on Linux, because `getent` takes it
  as an ID.
- Commands are resolved from fixed system locations (`/usr/bin`, `/bin` on
  Linux; `/usr/bin` on macOS), never from the ambient `PATH`, and are invoked
  with argument arrays under `LC_ALL=C` — a username from a `user_dirs` URL
  travels as exactly one argv element and can never become an option or shell
  fragment.
- A lookup of the current effective username is fast-pathed through
  `os.userInfo()` and runs no external command; the normal non-root dev/test
  path therefore never spawns anything.
- `user_dirs` does these lookups on the request path, so positive results are
  cached for a minute and negative ones for 10s (bounded, concurrent lookups
  coalesced; when full, missing names are evicted first, since anyone can ask
  for any number of them). Failures aren't cached. This is the only account
  cache, so that the times don't add up. It bounds how long a change to
  `members_of` membership takes to apply; a reload applies it at once
  (`createRouter_p` calls `userDb.forget`).
- At most 16 async lookup commands run at once; later ones wait their turn,
  for up to 10 seconds, and then reject.
  With `user_dirs`, anyone can ask for any number of different names.
- `lookupGroup` is synchronous because config construction is synchronous; it
  runs only for configured `members_of` groups at startup/reload.

FreeBSD uses the commands of macOS (`id -P`, `id -G`), except that
`lookupGroup` runs `getent group`, without `--`: its `getent` has no options.

## The pidfile lock — `lib/core/pidfile.ts`

The lock behind `--pidfile` is a **BSD `flock(2)`-style descriptor lock**, not
a lockfile and not the old `fcntl(F_SETLK)` record lock:

1. Node opens the pidfile read/write without truncating it.
2. Node passes that descriptor as fd 3 to a short-lived helper:
   `/usr/bin/flock -n -E 75 3` on Linux (`/bin/flock` fallback),
   `/usr/bin/lockf -s -t 0 3` on macOS and FreeBSD.
3. The helper takes an exclusive, nonblocking lock on fd 3 and exits. Because
   fd 3 shares Node's open file description, **the lock survives the helper's
   exit** — no helper process stays alive.
   Node then checks that the path still names the locked file, and starts again
   if a server that is exiting deleted it meanwhile.
4. Node keeps its descriptor open until `release()` or process exit; the
   kernel drops the lock when the last descriptor closes, even on SIGKILL.

Contention is exit status 75 (EX_TEMPFAIL) on both platforms, and 75 is the
*only* status translated into the "Is another instance of Shiny Server
running?" result; anything else (missing helper, signal, timeout, unexpected
status) is a distinct startup error. Do not run the server under a `flock`
wrapper instead — that would change `$MAINPID`, signal behavior, and the PID
written to the file.

`release()` requires a prior successful `acquire()` by the module (an
absolute-path → `{fd, dev, ino}` ownership map): it unlinks only while still
holding the lock, only if the pathname still identifies the held inode and the
descriptor still contains this process's PID. A replaced pathname is left
alone.

One transition caveat: BSD `flock` and the old `fcntl` record lock are
separate lock domains on Linux. Package upgrades stop the old service before
starting the new one, so the supported path never overlaps them — but manually
running an old and a new server against the same pidfile is unsupported.

## The launcher — `bin/shiny-server`

A shell script that runs `<root>/ext/node/bin/shiny-server <root>/dist/main.js`
with the arguments it got. It isn't setuid; nothing in `packaging/` sets such a
bit, and the systemd unit runs as root by omission (no `User=`).

- It finds `<root>` from its own real path (`readlink -f`), because
  `/usr/bin/shiny-server` is a symlink to it.
- It uses `exec`, so the process keeps its pid. systemd's `Type=simple` /
  `$MAINPID` and the pidfile must agree.
- `ext/node/bin/shiny-server` is a copy of `node`, made by
  `external/node/install-node.sh`, so that the command line in `ps` shows `shiny-server`. The
  short process name (`/proc/<pid>/comm`), which `pgrep` and `top` use, is set by
  `lib/main.ts`, because Node 24 changes it to `MainThread`. systemd doesn't need it.

Covered by `test/launcher.js`.

## The privilege model

**The server process stays root for its entire life.** There is no
`process.setuid` anywhere in `lib/main.ts` or the request path. Root is
retained because the server must:

- bind privileged ports (`listen 80`),
- look up arbitrary users and serve their home dirs (`user_dirs`,
  `user_apps`), but only what each user could read; see "Reading files in a
  user's home directory" below,
- create and `chown` per-app log files and bookmark-state dirs to the app user
  (`lib/worker/app-worker.ts`). Not in home directories:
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
(`lib/worker/app-worker.ts`) and is documented in detail in
`memory-bank/appWorkers.md`. Two facts matter for the privilege story:

- Every path and argument is passed through `bash.escape()` before landing
  inside `su ... -c "<string>"`. That is the injection boundary; do not add an
  unescaped interpolation there.
- The child is spawned `detached: true` so signals reach the whole process
  group — `su` forks the real worker, and killing only `su` would orphan the
  app.

### Security invariants

- **Never launch a worker as root.** If the server is superuser and
  `switchUser` is false (meaning `appSpec.runAs` equals the current user, i.e.
  root), `createAppWorker` throws "Aborting attempt to launch worker process
  as root". `switchUser` is computed as `runAs !== null && processUser !==
  runAs`.
- **`appSpec.runAs` must be a plain string by launch time.** `run_as` in config
  can hold a *list* (including the `:HOME_USER:` keyword); `SquashRunAsRouter`
  (`lib/router/squash-run-as-router.ts`, wired at `lib/main.ts`) collapses it,
  and `app-worker.ts` asserts the collapse happened. A non-string here would
  reach the `su` command line.
- **`permissions.canRunAs(user)`** (`lib/core/permissions.ts`) is the single
  definition of "may I become this user": true iff we are root, or the user
  *is* us. Config validation uses it (`lib/router/config-router.ts`).
- **Worker addresses/secrets never appear in argv.** The whole `ShinyInput`
  blob goes over stdin specifically so `ps` can't leak it. See
  `memory-bank/transportLayer.md`.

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

Callers: static files (`directory-router.ts` overrides `send`'s private
`send()`/`stream()` per request so headers come from the descriptor's
`fstat` and the body from the descriptor), directory listings, the Rmd
`index.html`, `.shiny_app.conf` (`app-config.ts`), and the error pages' log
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

`user-db.ts` keeps a user's uid and groups for a minute, for these files, for home
directories and for launching apps, because the lookup runs two commands. So a
change to the groups takes that long to apply; a reload or restart applies it at
once. (The app process itself gets its groups from `su`, which always asks the
system.) File permissions are never
remembered: the kernel checks them on every open. Apps that are already running
keep their old groups until they exit, whatever the server does.

It applies only as root on Linux. Otherwise the server reads files itself.

If `run_as` holds only `:HOME_USER:`, there is no account to read as, so nothing
is served. `pickFileReader` in `config-router.ts` warns about it at startup; it
isn't an error, because the `user_dirs` locations still work.

`resolvePython_p` also looks at the `python` path as the `run_as` account, with
`posix.findAsUser` (`O_PATH`: the account must reach the file, not read it).
The app can choose that path, and visitors see the error. Whether the account may
execute the file is judged from the mode bits of that same `stat`, not with
`fs.access`, which would answer for root. With an ACL the bits can't rule it out,
so then the answer is yes, and a mistake shows up when the app starts.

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
hold for `bookmark_state_dir`. It sets `mustGive`: if the `chown` fails, the new
folder is removed and the launch fails. For a log folder that is only logged.

Covered by `test/root-path-root.js` (Linux and root), `test/root-path.js` and
`test/integration/access-log.js`.

### Supplementary groups

Two distinct uses:

- **Access control (`members_of`).** `lib/router/config-router.ts` resolves
  each configured group name to a gid with `userDb.lookupGroup` at config parse
  time (failing fast on unknown groups). At request time,
  `lib/router/user-dirs-router.ts` awaits `userDb.getGroupIds_p(username)` and
  intersects with those gids; an empty intersection means the request resolves
  to no app (a 404), not a 403.
- **Worker identity.** Supplementary groups for the worker process itself are
  established by `su`, not by Node — that is one of the main reasons `su` is
  used (`lib/worker/app-worker.ts`).

### Root vs. non-root startup

`checkPermissions()` (`lib/router/config-router.ts`), called from
`createRouter_p`, validates the config against the current identity *before*
the router is built:

- **As root:** if the config uses exactly one `run_as` user, no `user_apps`/
  `user_dirs`, and no port under 1024, it logs "Running as root unnecessarily is
  a security risk!" and otherwise proceeds.
- **As non-root:** it throws a config-node-attributed error for any `run_as` the
  process can't satisfy, for `user_apps`, for `user_dirs`, and for `listen`
  ports below 1024. Errors go through `throwForNode` so the message points at
  the offending config line.

This means a non-root dev instance works fine as long as `run_as` names the
developer's own account and the port is ≥1024 — the standard
`npm start -- --config ...` workflow.

### `lib/worker/run-as.js` is gone

The old in-process alternative to `su` (`getpwnam` + `setgid`/`initgroups`/
`setuid`, forwarding four `SHINY_*` env vars) was dead code — nothing required
it — and was deleted. Don't resurrect it without
revisiting the escaping and env story; `su` is the live mechanism.

## macOS / dev vs. production Linux

FreeBSD is in the same position as macOS: it runs from source, and the `freebsd`
CI job (`tools/test-freebsd.sh`) tests it, but nothing there can read files as another user. So a server that runs
as root reads `site_dir` and `app_dir` as root (`readFilesAs` in
`lib/core/permissions.ts`), and home directories with the owner-only fallback.

The codebase supports macOS well enough to develop and test on, but not to
deploy on:

- `lib/core/user-db.ts` and `lib/core/pidfile.ts` have command tables for Linux,
  macOS and FreeBSD only; any other platform gets a clear "unsupported platform" error
  when an account lookup or pidfile lock is requested.
- `wrapWithUserSwitch` (`lib/worker/app-worker.ts`) uses a different `su`
  invocation on non-Linux because macOS `su` lacks `-s`.
- Defaults such as `/var/shiny-server/sockets`, `/srv/shiny-server`, and
  `/var/log/shiny-server` (`config/default.config`) don't exist on a Mac; dev
  usually runs non-root with a custom config.
- Packaging (deb/rpm via CPack, `CMakeLists.txt:78+`) is Linux-only, and the
  `shiny` service account is created (`useradd -r -m shiny`) by the postinst
  scripts (`packaging/debian-control/postinst.in:7-16`), which also symlink
  `/usr/bin/shiny-server` to the launcher (`postinst.in:6`) and chown
  `/var/log/shiny-server` to `shiny` (`postinst.in:41`).
- Running non-root on a dev box means `permissions.isSuperuser()` is false, so
  workers are spawned **without** `su` at all — the user-switching path is
  effectively untested locally. Keep that in mind when changing it.
