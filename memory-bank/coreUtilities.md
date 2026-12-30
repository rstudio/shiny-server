---
title: Core Utilities
description: Inventory and rationale for the shared helper modules under lib/core/ and lib/events/ — promise helpers in promises.ts (ignoreFailure, crashOnFailure, serialized, forEachPromise_p, map_p), null-prototype maps, fsutil, paths, permissions, iputil (wraps ip-address), url-util, re-quote, shutdown, connect-util, python venv resolution, SimpleEventBus, and lib/globals.d.ts. Read this before writing a new helper, when starting work that nobody waits for, or when touching the graceful-shutdown or vacantSched event protocols.
---

# Core Utilities

`lib/core/` is the bottom of the dependency graph: no module here imports from
`lib/router/`, `lib/proxy/`, `lib/scheduler/`, or `lib/config/`. Most are under
40 lines. This doc is the "reach for this instead of writing a new one" index.

Out of scope here: `lib/core/log.ts`, `lib/core/render.ts`, and
`lib/core/errors.ts` — see `memory-bank/loggingAndErrors.md`.

## `lib/core/promises.ts` — promise helpers

The server uses native promises and `async`/`await`. Until 2026-12 it used the Q
library, which this file (then `qutil.ts`) extended. The suffix `_p` still means
"returns a promise"; see `systemPatterns.md`.

### Work that nobody waits for

Say what should happen if it fails:

- **`ignoreFailure(promise)`** — nothing. For a failure that doesn't matter, or
  that another handler of the same promise reports. It was `.eat()`.
- **`crashOnFailure(promise)`** — the error is thrown where nothing can catch it,
  which stops the server. For code that has already handled every failure it
  could have, so that another one is a bug. It was Q's `.done()`.

Without either, a rejection is logged as `Unhandled rejection: ...` and the
server keeps running (`lib/main.ts`). Q said nothing at all in that case, and
Node.js by itself would exit. So the log line is a safety net: when it appears,
some code forgot to choose.

`promise.finally(...)` and `promise.then(...)` return a *new* promise, which fails
too if `promise` does. That one needs a handler of its own, even if `promise`
has one.

### The others

- **`serialized(func)`** — wraps a promise-returning function so that concurrent
  invocations queue rather than overlap. Its only user is `loadConfig_p` in
  `lib/server-init.ts`, so a burst of `SIGHUP`s never interleaves two reloads.
  **A queued caller gets the outcome of the call before it, not its own**: it
  waits with `.finally()`, which keeps the first outcome. Harmless only because
  that caller ignores it.
- **`forEachPromise_p(array, iterator, accept, defaultValue)`** — sequential
  first-match search. The first result that `accept` takes wins; a rejection ends
  the search. It is how routers are tried in order (`getFirstAppSpec_p` in
  `lib/router/router.ts`), and how `lib/router/directory-router.ts` looks for the
  app folder in a URL.
- **`map_p(collection, func_p)`** — a **sequential** map, not a parallel one. Used
  for the entries of a folder, so that a big one doesn't open everything at once.

All are pinned in `test/promises.ts`, apart from the log line, which is in
`test/integration/main.ts`.

### Asking for a result without waiting

A native promise can't be asked whether it is settled. Where the server needs to
know right away, the fact is kept next to the promise: `WorkerEntry.handle` (the
launch has succeeded), `AppWorker.exited`, and the `exited` and `connected`
variables in `lib/scheduler/scheduler.ts`.

## `lib/core/map.ts`

Two exports, and the "why" is not prototype pollution defense in the modern
attacker sense:

- **`create()`** (`map.ts:20`) — `Object.create(null)`. The comment cites
  devthought.com's "An object is not a hash" — the point is that `{}` inherits `toString`,
  `constructor`, `hasOwnProperty`, `__proto__`, etc., so `if (cache[key])` and
  `key in cache` produce false positives for keys like `"constructor"`, and
  assigning `__proto__` silently doesn't work. Since the keys here are
  user-controlled (app keys derived from URL paths and usernames, config
  directive names, env var names), a null-prototype object is the correct
  container. It is *also* a prototype-pollution mitigation, but the stated
  motivation is correctness.
  Consumers are everywhere a keyed cache or registry exists:
  `lib/scheduler/scheduler-registry.ts:35` (`$schedulers`),
  `lib/scheduler/scheduler.ts:41` (`$workers`), `lib/config/app-config.ts:25`
  (`$cache`), `lib/config/schema.ts:21,112`, `lib/core/render.ts:20,145`
  (template cache), `lib/server/server.ts:48-49`,
  `lib/router/config-router.ts:191,495`, `lib/router/config-router-util.ts:51`.
- **`compact(x)`** (`map.ts:28`) — underscore-based copy with `null`/`undefined`
  own properties removed. Used only to build child-process environments:
  `lib/worker/app-worker.ts:598` and `:623`. This is how "don't set `LANG` if the
  server doesn't have one" is expressed.

**Trap:** `compact` returns a normal `{}` (underscore's `_.omit`), not a
null-prototype object. `create()` and `compact()` are not composable in the way
the shared module name suggests.

## `lib/core/paths.ts`

- `projectRoot` (`paths.ts:15`) — `lib/core/../../`, i.e. the install root.
  Exported but **has no consumers outside this file** — vestigial.
- `projectFile(filename)` (`paths.ts:19`) — the one that matters. Resolves files
  shipped with the server: `assets/`, `templates/`, `config/shiny-server-rules.config`,
  `R/SockJSAdapter.R`, `python/SockJSAdapter.py`, `scripts/create-log.sh`,
  `ext/pandoc`, and the bundled `node_modules/shiny-server-client/dist/`.
  Consumers: `lib/main.ts`, `lib/core/render.ts:60`, `lib/config/app-config.ts:47`,
  `lib/router/config-router.ts:35`, `lib/worker/app-worker.ts:38,39,177,574`.

Use `projectFile` for anything installed alongside the server; never build such
paths from `process.cwd()`.

## `lib/core/fsutil.ts` (+ `fsutil.d.ts`)

Uses `graceful-fs` (retries on EMFILE) rather than `fs`.

- `directoryExistsSync(path)` (`:22`) — true/false; rethrows non-`ENOENT`.
  Consumer: `lib/transport/unix-socket.ts:39`.
- `exists_p(path)` (`:37`) — `fs.access`-based; resolves false on `ENOENT`,
  rejects on anything else (so a permission error is not silently "missing").
  Consumer: `lib/core/python.ts:25`.
- `safeTail_p(path, maxlen, readAs, owner)` — reads at most `maxlen`
  bytes from the end of a file and **never rejects**: any failure resolves to
  `""`. It skips leading UTF-8 continuation bytes and, when truncated, drops
  everything through the first `\n` so the result starts on a line boundary.
  This is the "show the R console log to the user" primitive — both call sites
  pass 8192: `lib/proxy/http.ts` and `lib/proxy/sockjs.ts`. Anything that reads
  an app log must pass `readAs` (home directories) or `owner` (the `run_as`
  account), because the app may have replaced the log with a link. Without
  `readAs`, symlinks are refused.
- `safeStat_p(path)` (`:127`) — resolves `null` instead of rejecting.
  Consumers: `lib/config/app-config.ts:94`, `lib/router/router.ts:97`
  (the `restart.txt` check).
- The pidfile single-instance check used to live here as `createPidFile`; it
  is now `lib/core/pidfile.ts` (see below).

**Traps.**
1. `safeTail_p` calls `logger.error` (`:106`, `:117`) using the *global* `logger`
   installed by `lib/core/log.ts` — another implicit load-order dependency.
2. `fsutil.d.ts` declares **only** `exists_p`. If you call any other fsutil
   function from a `.ts` file, `tsc` will fail until you add the declaration.
   (Verified: renaming `exists_p` in `python.ts` produces a TS2339 on
   `typeof import(".../fsutil")`.)

## `lib/core/pidfile.ts`

Acquires and releases the `--pidfile`. The lock is a BSD `flock(2)`-style
descriptor lock taken by a short-lived external helper (`flock` on Linux,
`lockf` on macOS and FreeBSD) that locks a descriptor Node passes it as fd 3 and
immediately exits — Node's own descriptor keeps the lock held, and no helper
process survives. Contention is helper exit status 75, the only status
translated to the "another instance" result. `release()` requires a prior
`acquire()` by the module (an absolute-path → `{fd, dev, ino}` ownership map)
and unlinks only while holding the lock. Consumer: `lib/main.ts`. See
`nativePrivileges.md` for the full story.

## `lib/core/user-db.ts`

Command-backed user/group database: `getCurrentUser()` (`os.userInfo()`),
`lookupUser_p(name)`, `lookupGroup(name)` (sync, for config construction), and
`getGroupIds_p(name)`. Uses `getent`/`id` on Linux and FreeBSD, and `id`/`dscacheutil`
on macOS, resolved from fixed system paths with argument arrays — NSS/Directory
Service aware, never shell-interpolated, never `/etc/passwd` parsing. "Not
found" is `null`; operational failures throw. Request-path lookups are cached
(a minute if found, 10s if not, bounded, concurrent lookups coalesced), and
the current effective user is fast-pathed through `os.userInfo()`. See
`nativePrivileges.md`.

## `lib/core/permissions.ts`

Thin wrapper over `process.getuid()` and `userDb.getCurrentUser()`.

- `isSuperuser()` (`:19`), `getProcessUser()` (`:25`, memoized by uid),
  `canRunAs(user)` (`:37` — root, or the requested user is us).

Consumers: `lib/router/config-router.ts:46,67,81,99` (validate `run_as` and
privileged-port directives at config-parse time so misconfigurations fail loudly)
and `lib/worker/app-worker.ts:326,334` (decide whether to wrap the worker
spawn in a user switch).

## `lib/core/iputil.ts`

Wraps the `ip-address` package. Exists
because IPv6 comparison is not string comparison.

- `isValid(addr)` (`:32`), `isWildcard(addr)` (`:18`), `hasZone(addr)` (`:57`),
  `normalize(addr)` (`:62`), `equal(a, b)` (`:74`),
  `addrToHostname` / `hostnameToAddr` (`:95`, `:109` — add/strip the `[...]`
  brackets required for IPv6 literals in URLs).

Non-obvious behaviors:
- `equal` promotes IPv4 to IPv6 via `Address6.fromAddress4`, so
  `equal("::ffff:10.11.12.13", "10.11.12.13")` is **true**
  (`test/iputil.ts:68`). Zone IDs are compared, so `…%ens33` ≠ the same address
  without a zone.
- `normalize` returns `correctForm() + zone` for IPv6, preserving the zone.
- `isWildcard` accepts the literal strings `"*"` and `"0.0.0.0"` specially, then
  canonical-compares against `::`. But `normalize("*")` **throws** — `"*"` is not
  a valid address. This is safe today only because
  `lib/router/config-router.ts:205-207` rewrites `listen *` to `::` at
  config-parse time, before `lib/server/server.ts:28` (`addressToKey`) ever calls
  `normalize`. Preserve that invariant.
- Zone IDs are accepted by `isValid` but explicitly rejected for `listen`
  directives at `lib/router/config-router.ts:214-217`.

**The ip-address 6 → 7 migration** (commit `fba8b83`, "Upgrade ip-address
package ... semver-major") is why the file has private `isValidIPv4`/`isValidIPv6`
try/catch wrappers (`:38`, `:47`): from v7 on, the `Address4`/`Address6`
constructors *throw* `AddressError` on invalid input, whereas the older API let
you construct then call `.isValid()`. The package is now on `^10`, which keeps
the throwing constructors. If you touch this file, keep every `new Address*`
behind a validity check or a try/catch.

**Bug worth fixing:** `iputil.ts:70` reads
``throw new Error(`Invalid IP address: "addr"`)`` — the `${}` is missing, so the
message always says the literal string `addr`.

Consumers: `lib/server/server.ts:28,84,161` and `lib/router/config-router.ts:209,214,310,312`.
`test/iputil.ts` is the spec and is worth reading before changing anything here.

## `lib/core/url-util.ts`

One function, `isAppPagePath(path)` (`:14`): true for `/` or a path ending in
`.Rmd`/`.qmd` (case-insensitive). Sole consumer: `lib/proxy/http.ts:136`, to
decide whether a request that found no worker should render a friendly app-error
page vs. a plain 404.

## `lib/core/re-quote.ts`

`module.exports = function(str)` (`:16`): escapes regex metacharacters so a
literal string can be interpolated into a `new RegExp(...)`. Consumers are the
routers that build prefix-matching regexes from configured URL paths:
`lib/router/router.ts:26`, `lib/router/user-dirs-router.ts:18`,
`lib/router/directory-router.ts:19`. Modern code could use
`RegExp.escape`/a library, but this predates them; don't hand-roll a second copy.

## `lib/core/shutdown.ts`

A one-line module (`:13`) exporting a single mutable boolean, `shuttingDown`.
It exists purely as a shared mutable cell — requiring it from two modules gives
them the same object.

The protocol, driven from `lib/main.ts` through the handle that
`lib/server-init.ts` returns:
1. `SIGINT` / `SIGTERM` / `SIGABRT` / the synthetic `uncaughtException2` event
   route to `gracefulShutdown()`: set `shutdown.shuttingDown = true`, call the
   handle's `stopListening_p()` (which is `Server#destroy()`) and
   `shutdownWorkers()` (which calls `shutdown()` on every scheduler), then
   `process.exit(exitCode)` after a **500 ms** grace window so clients can
   receive their close messages. Exit code is `128 + signo`. The handle also
   offers `shutdown_p()`, which does both and resolves once the listeners have
   closed; that is what the test harness uses.
2. `process.on('exit')` runs `lastDitchShutdown` (`main.ts:362-374`) — same flag,
   same registry shutdown, but no timers (they won't fire during `exit`), so no
   client notification.
3. `needsCleanup` guards against the signal being delivered twice.

The flag's only *reader* is `lib/proxy/sockjs.ts:215,225`: it changes the message
shown to the browser from "The application unexpectedly exited" to
"The server is restarting… refresh the page", and the SockJS close code from
`APP_EXIT` to `SHUTTING_DOWN` (so shiny-server-client won't treat the session as
permanently dead).

**Note:** `lib/proxy/http.ts:23` requires `shutdown` but never reads it —
a leftover import.

## `lib/core/connect-util.ts`

`filterByRegex(pathRegex, app)` (`:16`) returns Connect/Express middleware that
delegates to `app` only when `url.parse(req.url).path` matches, and otherwise
calls `next()`. Sole consumer: `lib/server-init.ts`, gating the `__assets__/`
static-file handlers. Uses the legacy `url.parse` (deprecated but not removed);
`lib/server/server.ts:155` uses `new url.URL` — the codebase is inconsistent.

## `lib/core/python.ts` / `python.ts`

`resolvePython_p(pythonPath, baseDir?)` (`python.ts:15`) turns the configured
`python` app-default into the pieces needed to spawn a Python Shiny worker.
Returns `{ exec?, command?, path_prepend?, env? }`. Four cases:

| Input | Result |
|---|---|
| absolute path to a directory (`python.ts:18-35`) | treated as a virtualenv: `exec = <dir>/bin/python`, `path_prepend = <dir>/bin`, `env` sets `virtual_env` and clears `pythonhome`. Throws if `bin/python` is missing. |
| absolute path to a file (`:36-45`) | `exec = path`, after an `X_OK` access check (throws a clear "Can't execute" error otherwise). |
| bare name, no separator (`:50-55`) | `command = name`, resolved from `PATH` **later**, deliberately: the `PATH` search must happen after dropping to the `run_as` user, whose `PATH` may differ. |
| relative path + absolute `baseDir` (`:56-57`) | resolved against the app dir and re-entered. |

Sole consumer: `lib/worker/app-worker.ts:621` (`createPyShinySpawnSpec`), which
merges `pythonResult.env` through `map.compact`, prepends `path_prepend` to
`PATH`, and forces `PYTHONUNBUFFERED=1`.

**Suspected bug (flagging, not fixing):** the venv branch returns the env keys as
lowercase `virtual_env` / `pythonhome`, and they are passed verbatim into
`child_process.spawn`'s `env` alongside uppercase `HOME`/`LANG`/`PATH`. POSIX env
var names are case-sensitive, so the child sees `virtual_env`, not `VIRTUAL_ENV`.
The `pythonhome: null` is separately a no-op, because `map.compact` strips null
values and the env object is built from scratch anyway (nothing to clear).
Neither appears to break venv support in practice — `exec` and `path_prepend` do
the real work — but verify before relying on `VIRTUAL_ENV` being set.

## `lib/events/simple-event-bus.ts`

`SimpleEventBus` (`:17-21`) is an `events.EventEmitter` subclass with an
**empty prototype body**. It adds nothing; it exists as a named type so that the
"there is one global bus" intent is legible at the injection sites.

Exactly one event flows over it: **`vacantSched`**, carrying an `appSpec.getKey()`.

- **Publisher:** `lib/scheduler/scheduler.ts:188` — inside the `.fin` on a
  worker's exit promise, when the last worker for an app has gone away.
- **Subscribers:**
  - `lib/scheduler/scheduler-registry.ts:38` — deletes the scheduler from
    `$schedulers`, so a future request creates a fresh one.
  - `lib/config/app-config.ts:28` — evicts that app's cached
    `shiny-server-rules.config` overlay, so per-app config is re-read next time.

The bus is constructed once in `lib/server-init.ts` and passed into
`SchedulerRegistry` (`main.ts:133`) and `LocalConfigRouter` → `AppConfig`.
Tests construct their own (`test/scheduler.ts`, `test/simple-scheduler.ts`,
`test/scheduler-registry.ts`, `test/app-config.ts`).

**Trap:** the ordering of these two listeners is registration order, and the
config-cache eviction is what makes "edit `shiny-server-rules.config`, wait for
idle timeout, reload" work. Adding a listener that resurrects the scheduler
synchronously would break the eviction.

## `lib/globals.d.ts`

Declares the two ambient globals the `.ts` files rely on:
`SHINY_SERVER_VERSION` (a `var`, assigned in `lib/core/version.ts`, read in
`lib/worker/app-worker.ts:571`) and `logger` (the log4js logger installed as a
global by `lib/core/log.ts:23`). `tsconfig.json` includes
`lib/**/*.ts`, so this file applies to all TypeScript in the project.

## Summary: dead or vestigial

- `paths.projectRoot` — exported; used only by `paths.ts` itself and the test
  harness (`test/support/config.ts`).
- `SimpleEventBus` — a bare `EventEmitter` subclass with an empty prototype
  block; only meaningful as a named type for one event.

## Cross-cutting traps

1. **Implicit global installation.** Requiring `lib/core/log.ts` installs
   `global.logger`.
   Modules use it without requiring it. `.mocharc.json` does so for the tests, and
   any new entry point must, too.
2. **`.finally()` and `.then()` return a new promise**, which needs a failure
   handler of its own (see `promises.ts` above).
3. **`_p` is the signal at the call site.** Preserve the suffix on new promise-returning functions.
4. **Sequential, not parallel.** `map_p` and `forEachPromise_p` both
   run one at a time by design (ordering matters for router precedence and for
   not fd-storming a directory). Don't "optimize" them into `Promise.all`.
5. **Sync-in-name functions really are sync.** `directoryExistsSync` and
   `pidfile.acquire`/`release` block the event loop; all are startup-only.
