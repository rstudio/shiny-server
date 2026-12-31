---
title: Testing Guide
description: How Shiny Server is tested — the three tiers (unit tests in test/, the in-process integration harness in test/integration/ built on test/support/, and the real-R tier in test/integration-r/), the checks of an installed package with real apps (test/package/), the Mocha/Should.js/Sinon/Rewire conventions, what each file covers and the gaps that remain, the bit-rotted manual.test/ scripts, fixtures and tools/test-config.sh, Q-promise async conventions, and the traps (wrong Node ABI, ephemeral-port shadowing, socket pooling across recycled ports, no-op `.should.be.true`, root-only paths, fake timers vs. nextTick) to avoid when adding tests.
---

# Testing Guide

## Runner setup

There are three tiers, and **mocha is not recursive**, so every test directory has to
be named explicitly wherever tests are invoked:

| Command | What it runs | Needs |
|---|---|---|
| `npm test` | `mocha test test/integration` — unit tests **and** the fast integration tier | nothing beyond `npm ci` |
| `npm run test:unit` | `mocha test` only | nothing |
| `npm run test:integration` | `mocha test/integration` only | nothing |
| `npm run test:r` | `mocha test/integration-r` — real R processes, and a Python one | R with the `shiny` package. Tests that need more skip themselves: `rmarkdown`, or the virtual environment of `dev/apps/py-hello` (`uv sync --project dev/apps/py-hello`). CI installs all of it, and fails if any test is skipped |
| `npm run test:browser` | `pytest` in `test/browser` — apps in a real browser | R with the `shiny` package, `uv`, and `uv run playwright install chromium` in that folder |

`test/support/` holds the harness and is deliberately *not* a test directory, so mocha
never loads it directly.

There is no watch mode, no coverage tooling, and no linting step.
`.github/workflows/ci.yml` runs this on Linux and macOS. A new test directory must be
added to the `test` script in `package.json`, or it silently doesn't run. Jenkins runs
no tests of its own: it starts that workflow and publishes what it built.

**`test-oldest` runs the same tests on Ubuntu 20.04 and Rocky Linux 8,** with the
bundled Node and not as root. Red Hat systems differ in small ways, such as which
group IDs exist.

**`pr-done` is the one check meant to be required on `master`,** so that GitHub's
auto-merge waits for everything. It waits for every other check on the pull request,
so new jobs need no change there. Don't require Jenkins itself: it reports on only
some pull requests (in December 2026, those whose branch name starts with `ci-`), and
a required check that never reports blocks the merge. After re-running a failed job,
re-run `pr-done` too.

**`test/integration-r/app-folders.js` backs `docs/app-folders.md`,** the user-facing
list of which files make a folder an app: each row of its tables has a test (most
Python rows in `test/router.js`). Change both together. FreeBSD CI has no
`rmarkdown`, so that file skips itself there.

## In a real browser (`test/browser/`)

Python, with pytest and `shiny.playwright`, whose controls also work for apps in R:
both have the same browser code. The same app exists in R and in Python, and most
tests run for both, each with WebSockets and with `disable_protocols websocket`.
They cover what needs a real browser or its files: file upload and download, and
continuing a session after its connection drops.

`conftest.py` starts the server as the current user, from this checkout or with the
command in `SHINY_SERVER`. CI sets that to test the installed .deb. That job, like
those for the installed package below, doesn't run on pull requests: see "CI" in
`buildAndPackaging.md`.

## The installed package (`test/package/`)

Not mocha: `check.sh` installs a package on a whole machine and uses it as a visitor
would. CI (when Jenkins or a person starts it, not on pull requests) runs it for the
packages that the `package` job built: the .deb in `test-package`, the .rpm in
`test-package-rpm` (virtual machines, with SELinux) and `test-package-rpm-container`
(SUSE, and everything on arm64). Together they cover every system that the admin
guide lists, with Rocky Linux standing in for Red Hat. Add new ones there.

On arm64, SELinux and upgrades are not covered: GitHub's arm64 machines can't run
virtual machines, and there is no arm64 release to upgrade from. Once there is one,
download it as `old.deb`/`old.rpm` there too. R packages are ready-built there only
for Ubuntu 24.04 and Red Hat 9 and newer; `install-r.sh` compiles them on the others.

It covers what only shows up on such a machine: apps started as another account
through `su`, `user_dirs`, `members_of`, bookmarks, the bundled pandoc, and an
upgrade that keeps the configuration. `tools/test-package.sh` is about the
package's install scripts instead, and needs no R.

- **`install-r.sh`** installs ready-built R, `shiny` and `rmarkdown` in R's site
  library. Apps start with only `HOME`, `LANG` and `PATH`, so they never see
  `R_LIBS_USER`.
- **`check.sh [--upgrade-from <old>] <package>`** needs root, systemd and a machine
  you can throw away. It refuses to run if Shiny Server is already there. It takes
  a .deb or an .rpm. If a check fails, it goes on, and prints the logs of the
  server and the apps at the end.
- **`check.sh --no-systemd <package>`** is for a plain container. It starts the
  server itself and runs only the checks on apps. CI does this on Ubuntu 20.04:

  ```bash
  docker run --rm --platform linux/amd64 -v "$PWD:/src:ro" -w /src ubuntu:20.04 \
    sh -c 'test/package/install-r.sh &&
           test/package/check.sh --no-systemd <package>'
  ```
- **`check-in-rocky-vm.sh <8, 9 or 10> <package> <old package>`** runs it in a virtual
  machine, because a container has no SELinux of its own. It needs x64 Linux with
  KVM, which GitHub's Ubuntu runners have. At the end it prints what SELinux
  refused; that alone isn't a failure.
- **`check-in-container.sh <image> <package> <old package>`** is for SUSE Linux
  Enterprise Server, which has no public virtual machine image. It adds systemd to
  SUSE's container image. The packages that R needs come from openSUSE Leap.
- **`checks.js`** has the checks on apps. It runs on the Node.js in the package and
  uses nothing else, so it needs no `npm ci`. It talks to apps over a WebSocket, as
  shiny-server-client does, and looks in `/proc` for the account an app runs as.

When adding a check, break what it checks once, to see it fail. Things that could
hide a failure:

- `rmarkdown` uses the newest pandoc it finds, so the document prints which one
  that was.
- The server remembers accounts for a while, so users and groups are made before
  it starts.
- A 404 is also what a missing app gives, so the `members_of` check first loads
  the same app where there is no `members_of`.

`.mocharc.json` auto-requires three modules before any test file, and sets a timeout
that a server boot can survive (mocha's 2s default cannot):

```json
{ "require": ["should", "./lib/core/log", "./lib/core/qutil"],
  "reporter": "./test/support/quiet-reporter.js", "timeout": 20000 }
```

Why each one is there:

- **`should`** — Should.js installs a `.should` getter on `Object.prototype`. It has
  to be loaded once, globally, before assertions like `merged.settings.appDefaults
  .initTimeout.should.equal(50)` will work. Several test files still `require('should')`
  themselves, but only because they need the *static* helpers (`should.not.exist(...)`);
  see the comments at `test/config-router-util.js:24` and `test/scheduler.js:22`.
- **`lib/core/log`** — production code calls a bare global `logger`, which this module
  installs (`lib/core/log.ts:23`). Without the auto-require, essentially every module
  under `lib/` would throw `ReferenceError: logger is not defined` on first log call.
- **`lib/core/qutil`** — monkey-patches Q: it adds `.eat()` to `Q.makePromise.prototype`
  (`lib/core/qutil.ts:20-22`). Production code calls `.eat()` on promises, so the patch
  must be installed globally, not per-test.

The reporter is mocha's `spec`, except that it holds back the server's log and prints it
only for a test or hook that fails, or if the run is cut short. Many tests make the server
fail on purpose, so its errors are expected in a passing run. To see the whole log live, set
`SHINY_LOG_LEVEL` (such as `SHINY_LOG_LEVEL=INFO npm test`) or pass `--reporter spec`.

## Current real state of `npm test`

The whole suite should pass on Linux and macOS, with no known failures, in a
few seconds. `npm run test:r` adds about 40 real-R tests and takes about half a
minute, as most of them start R.

The macOS-only `test/app-worker.js` failure (the `/blah` mkdir case returns `EROFS`
rather than `EACCES` on darwin) is fixed — the assertion now accepts either errno.

- The `app-worker` block prints four log4js lines mid-spec about bookmark state
  directories under `$TMPDIR/app-worker-test-bookmarks`. Expected, not a failure.

## The integration harness (`test/support/`)

`test/integration/` boots a **real, complete server in-process** on an ephemeral port,
for each test, in about 15ms. Three modules make that possible:

- **`test/support/server.js`** — `start_p(configText, options)` resolves to a test
  server with `.port`, `.baseUrl`, `.get_p(path, init)`, `.workerEntries()` and
  `.stop_p()`. It is built on `lib/server-init.ts`'s `createServer_p`.
- **`test/support/config.js`** — writes a throwaway config into a fresh temp dir,
  substituting `$USER` (the process user, which `run_as` must name), `$ROOT` (the
  checkout) and `$DIR` (that temp dir). `siteDirConfig(opts)` is the shape most tests
  want.
- **`test/support/fake-worker.js`** — `install()` replaces the
  `lib/worker/app-worker` module's `launchWorker_p` export with one that binds a real
  `http.Server` on the endpoint's port. Everything else stays live: the real
  `TcpTransport`, the real endpoint and shared secret, the real
  `connectEndpoint_p` handshake, the real proxy. Only `su` and R are skipped.
  An `onUpgrade` option handles the worker side of WebSockets; upgrades are
  recorded in `requests` like any other request, and `kill()` destroys the
  upgraded sockets too, because `closeAllConnections()` does not reach them.
- **`test/support/sockjs-client.js`** — a browser-side SockJS client over the
  native WebSocket transport. `connect_p(port, '/myapp/')` gives a plain session;
  `RobustSession` adds the `n=`/`o=` ids, `<hex>#` tagging and CONTINUE handshake
  of shiny-server-client's reconnect support, and records the CONTINUEs it
  receives. Multiplex framing (`0|o|`, `0|m|...`) is left to the test on purpose,
  since that protocol is what the tests check. **Close every client before
  `stop_p()`**: `$destroyConnections` cannot see upgraded sockets either, so an
  open client stalls shutdown until mocha times out.
  `rawConnect_p(port, path)` opens a plain session over a hand-written upgrade
  on a raw TCP socket, so the request path goes out byte for byte. Use it for
  any test that sends a path a real client would normalize. websocket-driver
  0.8 (via faye-websocket 0.12) parses URLs with WHATWG `new URL()`, which
  collapses `..` and `%2e%2e`. So does Node's `http.request(urlString)`, though
  `http.request({path})` does not. The "not a servable app" cases in
  `test/integration/sockjs.js` use it for that reason. Check the server log
  for `Websocket 404: <raw path>` to confirm the raw path arrived.

Pass `worker: false` to `start_p` to keep the real launcher and spawn actual R — that
is what `test/integration-r/` does.

### Why the seam is a module-export swap, not rewire

`lib/scheduler/scheduler.ts:28` declares `let app_worker` specifically so rewire can
reach it, and `test/scheduler.js` uses that. The integration harness **cannot**: rewire
loads a second copy of the module, and the server built by `lib/server-init.ts` would
still be using the first. What makes the plain assignment work is that
`scheduler.ts:176` resolves `app_worker.launchWorker_p` as a property *at call time*.

Note also that `Scheduler.setTransport()` alone is not a sufficient seam:
`spawnWorker` resolves `appSpec.runAs` through `lib/core/user-db.ts` and calls
`launchWorker_p` regardless of transport. That is why test configs must
`run_as $USER` — so the real account lookup succeeds (for the current user it
is fast-pathed through `os.userInfo()`, no external command).

### Two traps that produced days of "impossible" flakiness

Both are recorded here because the symptoms point nowhere near the cause.

- **Ephemeral-port shadowing.** `TcpTransport.alloc_p` allocates a worker port by
  binding `127.0.0.1:0`, reading the port, and *closing again* (`lib/transport/tcp.ts`).
  If a server listening on the wildcard `::` is started in that window, the kernel can
  hand it the very port that was just released; the stand-in worker then binds
  `127.0.0.1:<same port>`, **which succeeds** — a specific-address bind is permitted
  alongside a wildcard one — and from then on shadows the server for all loopback
  traffic. Requests silently reach the worker instead of Shiny Server, showing up as
  inexplicable 404s and `Parse Error: Expected HTTP/`. The harness avoids it by
  pinning the listener to `127.0.0.1` (`listen 0 127.0.0.1`), putting it in the same
  address space as the worker ports so the allocator won't double-assign.
- **Socket pooling across recycled ports.** `fetch()` pools keep-alive sockets per
  origin. Test servers are torn down and restarted milliseconds apart and ephemeral
  ports get recycled, so a pooled socket belonging to a dead server gets handed to the
  next test — which then talks to the *previous* test's config. `Connection: close` is
  not a fix: fetch treats `Connection` as a forbidden header and drops it silently.
  The harness therefore uses `http.request` with `agent: false`, one connection per
  request. It also destroys established connections at teardown, because
  `Server#destroy()` deliberately does not (see `requestLifecycle.md`).

## Testing patterns in use

### Should.js assertions

Idiomatic style is `value.should.equal(x)` / `.eql(x)` / `.have.keys(...)` /
`.containEql(...)`. `test/app-config.js` is the cleanest example. Static helpers
(`should.not.exist(x)`) appear at `test/config-router-util.js:151-152`.

Newer files skip Should.js entirely and use Node's `assert` — `test/iputil.js` and
`test/app-worker.js` are fully `assert`-based. Both styles are acceptable; prefer
`assert` for new tests, since it fails loudly (see the trap below).

### Sinon: spies, stubs, fake timers

- **Spies on real prototypes**: `test/scheduler-registry.js:45` spies
  `SimpleScheduler.prototype.acquireWorker`, then `resetHistory()` in `afterEach`
  (`:49-51`).
- **Stubs with per-argument behavior**: `test/render.js:58-59` stubs a hand-rolled
  `mockFS` object, then programs it per path (`existsStub.withArgs(PATH+'error.html')
  .returns(true)`).
- **Stubs with per-call behavior**: `test/app-worker.js:144-172` — `mock_spawn.callsFake(...)`
  for the general case plus `mock_spawn.onCall(0).callsFake(...)` for the first
  (log-creating) spawn when `logAsUser` is on.
- **Fake timers**: always pass `toNotFake`. Q resolves promises via `process.nextTick`,
  and since Sinon 19 / fake-timers 13 `useFakeTimers()` fakes `nextTick` and
  `queueMicrotask` by default — which would stall every Q promise until you call
  `clock.tick()`. The correct incantation, documented in a comment at
  `test/scheduler.js:44-49` and repeated at `test/robust-sockjs.js:59`:

  ```js
  clock = sinon.useFakeTimers({toNotFake: ['nextTick', 'queueMicrotask']});
  ```

### Rewire — the distinctive pattern here

Most modules in `lib/` `require()` their collaborators at module top level and hold
them in file-scope `var`s. There is no DI container and no constructor injection for
these. `rewire` is how the tests reach in and swap them. The shape is always:

```js
var rewire = require("rewire");
var Scheduler = rewire('../lib/scheduler/scheduler.js');   // instead of require()
Scheduler.__set__("app_worker", { launchWorker_p: function() { /* fake */ } });
```

Real uses, each worth reading:

- `test/scheduler.js:25,30-36` — replaces the whole `app_worker` module so the scheduler
  never spawns R; the fake returns a handle with `kill`, `getExit_p`, `isRunning`.
- `test/scheduler-registry.js:20,29` — replaces the `SimpleScheduler` constructor with a
  stub class so registry bookkeeping can be tested without a real scheduler.
- `test/nested-locations.js:21,25` — `config_router.__set__("checkPermissions", function() {})`.
  This is the canonical "escape a root-only check" move: real permission validation
  would require running the suite as root.
- `test/render.js:20,39` — replaces `fs` wholesale with a mock object, then Sinon-stubs
  that object's methods.
- `test/app-worker.js:11,31-36` — the most careful version: uses `__get__("child_process")`
  to read the real module, spreads it into a new null-prototype object, and overrides
  only `spawn`. This keeps every other `child_process` function intact.

**Reach for rewire when** the thing you need to fake is a module-level `require` in the
unit under test and there's no seam to inject through. **Don't** reach for it when the
collaborator is already a constructor argument (e.g. the event bus — tests just pass a
real `new SimpleEventBus()`).

Known rewire limitation, documented in-place at `test/simple-scheduler.js:62-72`:
rewiring a prototype method doesn't take effect through `util.inherits()`, so
`SimpleScheduler` tests monkey-patch `scheduler.spawnWorker` on the instance instead.

### Async Q-promise conventions

Two idioms coexist.

1. **Legacy `done` callback + `.then(done, done)`** — the terminal `.then(done, done)`
   forwards success as `done()` and failure as `done(err)`. Often followed by `.done()`
   to make Q surface otherwise-swallowed rejections. `test/squash-run-as-router.js:30-36`
   is the compact example; `test/scheduler.js:69-85` the fuller one.
2. **`async`/`await`** — newer tests just `await` the Q promise (Q promises are
   thenable, so `await` works) or use `Q.nfcall` to promisify node-style callbacks.
   `test/config-router-util.js:169-184` and all of `test/app-worker.js` do this. Prefer
   this for new tests.

For rejection tests, the older style asserts inside the failure handler and matches the
message with a regex (`test/nested-locations.js:27-43`); the newer style uses
`try { await ...; assert.fail(...) } catch (ex) { assert.match(ex.message, /.../) }`
(`test/app-worker.js:404-410`).

## Coverage map (honest)

| Subsystem | Automated coverage |
|---|---|
| `lib/worker/app-worker.ts` | **Good.** `test/app-worker.js` (6 tests, 471 lines) — the best test in the repo. Mocks `child_process.spawn`, asserts the exact `su`/`R` argv, the exact JSON written to R's stdin, stderr→logfile capture, bookmark dir creation and 0700 mode, and four failure modes. |
| `lib/core/iputil.ts` | **Good.** `test/iputil.js`, 7 tests, thorough edge cases (zones, v4-mapped v6, wildcards). |
| `lib/core/render.ts` | **Good.** `test/render.js`, template-resolution fallback order and caching. |
| `lib/scheduler/*` | **Moderate.** `test/scheduler.js` (spawn bookkeeping, acquire/release, idle-kill timer), `test/simple-scheduler.js` (maxRequests semantics), `test/scheduler-registry.js` (per-appSpec scheduler lifecycle). All against mocked workers. |
| `lib/proxy/robust-sockjs.ts` | **Moderate.** Reconnect/collision/disconnect-buffering in `test/robust-sockjs.js`; end to end, `test/integration/sockjs.js` resumes a session on a new transport and checks the CONTINUE id, the replay of a message the worker sent while the browser was away, and that the worker-side WebSocket survives. `test/reconnect-timeout.js` checks the length of the window against the real client code, and `test/integration/reconnect-timeout.js` checks `reconnect_timeout` in a running server. |
| `lib/proxy/sockjs.ts`, `multiplex.ts`, `errorcode.ts` | **Moderate.** `test/integration/sockjs.js` covers both entry points: the native WebSocket via the `upgrade` handler, and the XHR fallback via the Express middleware. It checks two-way relay including messages queued before the worker socket opens, the `/websocket/` URL rewrite and shared secret, `sockConn` accounting, the app-exit alert and `APP_EXIT` close, `ACCESS_DENIED` for a robust session on a `reconnect false` app, and subapp channels (a non-empty `o` URL): one below the page reaches the worker, one naming another app is refused. Each was checked by mutating the code it covers. Not covered: `OUT_OF_CAPACITY`, `SHUTTING_DOWN`, and the `xhr_streaming`/polling transports. |
| `lib/config/app-config.ts` | **Narrow.** Only `addLocalConfig` merge semantics. |
| `lib/router/config-router-util.ts` | **Narrow.** Only `parseApplication`. |
| `lib/router/config-router.ts` | **Narrow.** Only `createRouter_p` against 3 fixtures, with permission checks rewired out. |
| `lib/router/squash-run-as-router.ts` | **Complete** (it's tiny). |
| App logs in `log_dir` (`createLogFile`, the owner check in `safeTail_p`) | **Good.** `test/app-log-root.js` (planted symlinks and hard links, as root in a folder the app's account owns; **Linux and root only**), `test/app-worker.js`, `test/integration/app-log-excerpt.js` (the excerpt over HTTP and SockJS). |
| `lib/core/posix.ts` and `tools/compile-native.mts` | **Good.** `test/native.js` (loading, and compiling where no ready-built file works; **Linux only**). What it does as another user is in the root tests. |
| `bin/shiny-server` | **Good.** `test/launcher.js`, and the `package` CI job starts the installed one. |
| `lib/core/root-path.ts` (opening `access_log` and `log_dir`) | **Good.** `test/root-path-root.js` (planted symlinks, hard links, FIFOs and swaps, as root) and `test/root-path.js` |
| `lib/core/read-as-user.ts`, `posix.openAsUser`, and their callers (home-directory reads for `user_dirs`/`user_apps`) | **Good.** `test/read-as-user.js` (owner-only fallback anywhere; on Linux non-root, that the kernel check refuses rather than reading as root, and the native argument checks), `test/read-as-user-root.js` (the kernel check: groups, ACLs, directory search permission, hard links, FIFOs, `O_CLOEXEC`, and that no other thread's credentials ever change; **Linux and root only**, run in Docker by the `test-root` CI job, which fails on skips), `test/directory-router-user.js` (static files over HTTP: GET/HEAD/304/ranges/listings/index.html all 404 for what the user can't read; no descriptor leaks), `test/user-dirs-files.js` (`.shiny_app.conf`, log tail, the setting `UserDirsRouter` sets), `test/site-files-root.js` (`site_dir`, `app_dir`, `.shiny_app.conf` and `python` as the `run_as` account; **Linux and root only**), `test/user-log-root.js` (logs in home directories, end to end through a real `su`; **Linux and root only**) and `test/user-log.js` (development fallback, log deletion). Checked by mutation, including swapping the raw `setgroups` syscall for glibc's. `test/support/read-as-user.js` has the owner-only rewire and fixtures. |
| `lib/proxy/http.ts` | **Moderate.** `test/proxy-http.js` pins `httpListener`'s dispatch contract against a doubled router/registry: the strict `appSpec === true` check, the 404/500/503 paths, and the acquire/release accounting. `test/integration/proxy.js` covers the same ground against a live server. `test/proxy-events.js` separately greps `node_modules/http-proxy` for `.emit(` calls and diffs them against `knownEvents` (`lib/proxy/http.ts:61`) — a canary for upstream event churn, not a behavior test. |
| `lib/config/lexer.ts`, `parser.ts`, `config.ts`, `schema.ts` | **Good.** `test/config-lexer.js` (33), `test/config-parser.js` (32, incl. `ConfigNode` inheritance and `search` ordering), `test/config-schema.js` (46, incl. the real `shiny-server-rules.config`). Ported and expanded from the `manual.test/` scripts. |
| `lib/core/python.ts` | **Narrow.** `test/python.js`, 5 tests on `resolvePython_p` only: the venv-directory contract, the two rejection messages, and a bare name deferred to `PATH`. `test/site-files-root.js` checks the path as the `run_as` account, through `createPyShinySpawnSpec` (**Linux and root only**). `test/integration-r/app-folders.js` and `reconnect-timeout.js` launch real `shiny-python` apps (`npm run test:r` only). |
| `lib/core/qutil.ts` | **Good.** `test/qutil.js` — `forEachPromise_p`, `map_p` sequencing, `serialized`, `wrap`, `.eat()`. |
| `lib/server-init.ts`, the Express stack | **Moderate.** `test/integration/` — `__assets__` rewriting, static/`send` behavior, the proxy path, the access log, `X-Powered-By`. |
| `lib/server/server.ts` | **Narrow.** Exercised by every integration test's startup and teardown; the `$close` leak has a direct regression test in `test/integration/harness.js`. |
| Third-party behavior guards | `test/http-proxy.js` (http-proxy must send `Connection: close` upstream), `test/config-router-util.js:166-184` (`fs.fchmod` must accept a string mode). Both exist because a silent upstream change would break production. |

**Zero automated coverage**, roughly in descending order of how much a test would be
worth:

- `lib/router/user-dirs-router.ts` — only `test/user-dirs-files.js`, which rewires
  the user lookup to point the current user's home at a fixture and checks the
  setting it marks apps with (`readFilesAs`). No routing
  coverage, and it cannot get any from `test/integration/`: `createRouter_p` throws
  `'shiny-server must be run as root to use the user_dirs directive'`
  (`lib/router/config-router.ts:99-102`) unless the process is root, and the integration
  harness runs non-root. No fixture in `test/configs/` uses the directive; `user_dirs`
  appears only in the shipped samples (`config/user-dirs.config`,
  `config/multi-server.config`) and the schema. A unit test is nevertheless within reach
  — `test/nested-locations.js:25` already does
  `config_router.__set__("checkPermissions", function() {})` to bypass exactly that root
  check, so a `user_dirs` fixture would load. Testing `getAppSpec_p` itself additionally
  needs `lib/core/user-db.ts` rewired to resolve a fake user.
- `lib/router/directory-router.ts`, `local-config-router.ts`, and the combinators in
  `router.ts` (`CompositeRouter`, `PrefixFilterRouter`, `RestartRouter`,
  `RedirectRouter`) — covered end-to-end by `test/integration/`, but not unit-tested;
  they are pure-ish functions that would be easy to test directly.
- `lib/transport/tcp.ts`, `unix-socket.ts`; `lib/worker/app-worker-handle.ts`.
- `lib/main.ts` (the CLI wrapper), `lib/core/permissions.ts`, `fsutil.ts`,
  `connect-util.ts`, `url-util.ts`, `shutdown.ts`.

## Fixtures

- **`test/configs/`** — `valid.config`, `bad1.config` (illegal `app_dir` inheritance),
  `bad2.config` (no hosting model). Consumed by `test/nested-locations.js` via
  `paths.projectFile('test/configs/...')`. Add a fixture here when you need to assert a
  parse/validation outcome, and use `testBadConfig(desc, file, /regex/)`
  (`test/nested-locations.js:27`) for the negative cases.
- **`test/configs/testapps.config.in`** — a *template*, not a fixture. `$USER` and
  `$ROOT` are substituted by `tools/test-config.sh`, which writes
  `/tmp/shiny-server-test/testapps.config` and then launches `bin/shiny-server` against
  it. That's the one-liner for bringing up a real server serving `test/apps/`:
  `tools/test-config.sh` (defaults to `testapps`).
- **`test/apps/01_hello/`** — a two-file R Shiny app (`ui.R` + `server.R`). It is used
  as an `appDir` that must *exist on disk* (`test/app-worker.js:237`); R is never
  actually run against it in the automated suite. It's also the app served by
  `tools/test-config.sh`.

## `manual.test/` — what it is and its current state

These are **not mocha tests**. They are standalone scripts you run by hand with
`./bin/node manual.test/<script>.js`; most either print output for a human to eyeball or
`assert()` at module top level and crash on failure. Nothing runs them in CI. Several
have bit-rotted.

| Script | Purpose | State (verified) |
|---|---|---|
| `test-config-lexer.js` | Top-level `assert()`s over the config lexer's character classification and tokenization. | **Ported** to `test/config-lexer.js`. Kept for reference only. |
| `test-config-parser.js` | Parses two snippets and `console.log`s the AST for eyeballing. Its "assertions" at lines 9-11 are bare expressions that assert nothing. | **Superseded** by `test/config-parser.js`. |
| `test-config-config.js` | Config + schema validation, incl. good/bad fixtures under `manual.test/config/`. | **Fails**, and it is the script that is wrong: it asserts `bad2.config` (`run_as;`) is rejected for "too few arguments", but the schema declares `param String users...` (`config/shiny-server-rules.config:6`), so zero args is legal. `test/config-schema.js` pins the correct behaviour ("lets a vararg match zero arguments"). **Superseded.** |
| `test-serialized.js` | Demonstrates `qutil.serialized()` by interleaving sleeps; verify by reading the printed ordering. Takes ~10s. | **Superseded** by `test/qutil.js`, which also pins the queued-caller defect below. |
| `test-proxy.js` | Stands up a `ShinyProxy` on :8001. | **Dead.** Requires `lib/worker/worker-registry` and `router.AutouserRouter`, neither of which exists anymore. |
| `test-worker-registry.js`, `test-worker-registry-leak.js` | Worker registry smoke test / memory-leak logger. | **Dead** — same missing `worker-registry` module; the leak script also wants `webkit-devtools-agent` and hardcodes `/Users/jcheng/...`. |
| `loadtest.mts` | Load generator: N sessions at once, each fetching what the app's page links to, plus a WebSocket session that waits for output. Usage: `node manual.test/loadtest.mts <app-url> [session-count]` (default 200). The `init` message is written for `01_hello`, but any app with an output works. `SHINY_SERVER=false` at the top switches it to a bare Shiny process. | Works (checked 2026-12). Needs a live server. |
| `loadtest-xhr.mts` | The same through SockJS `xhr_streaming`/`xhr_send` instead of WebSockets, 50 at once, until you stop it. Takes the app's URL, or else uses `http://localhost:3838/01_hello/`. | Works (checked 2026-12). Needs a live server. |
| `phantomjs/*.js` | `loadtest.js`, `loadtest-user.js`, `loadtime.js` — browser-driven load and page-load timing, hardcoded to `localhost:3838`. | **Obsolete.** PhantomJS is dead and isn't a dependency. Treat as historical. |

**Prerequisites summary:** the config/qutil scripts need nothing but Node. The load
tests need a running server (via `tools/test-config.sh`) and therefore R installed.
Nothing in `manual.test/` needs root. Nothing in `test/` needs root either — by design,
see the `checkPermissions` rewire.

## Adding a test

- **Where**: a `.js` file directly in `test/` (no subdirectories are scanned — mocha is
  invoked as `mocha test`, non-recursive). Name it after the module under test:
  `lib/router/foo-router.js` → `test/foo-router.js`. Plain JS even when testing a `.ts`
  module — `test/app-worker.js` requires the compiled `dist/worker/app-worker` (`npm
  test` builds it; before a bare `npx mocha`, run `npm run build`).
- **Header**: copy the AGPL comment block from any existing test.
- **What to mock**: anything that spawns a process, touches a real user account, binds a
  privileged port, or calls into permissions. Use rewire for module-level `require`s;
  pass real `SimpleEventBus` instances (they're cheap and real).
- **What to run for real**: pure logic, config parsing, promise plumbing, and — as
  `test/http-proxy.js` shows — genuine loopback HTTP servers on high ports when you're
  pinning down third-party behavior.

### Traps

- **`.should.be.true` without parentheses asserts nothing.** In Should.js 13, `true`,
  `false`, and `empty` are *methods*. `x.should.be.true;` evaluates to a function and
  silently passes. `test/render.js:71,75-76` and `test/robust-sockjs.js:39` have this
  bug; `test/robust-sockjs.js:26,44` do it correctly with `()`. Verified empirically.
  Prefer Node's `assert` in new tests.
- **A `done` parameter on `describe`, not `it`.** `test/simple-scheduler.js:90` declares
  `describe('#acquireWorker()', function(done){` and the first test at `:91-98` takes no
  `done` but calls `.then(done, done)` — resolving `done` from the enclosing describe
  (which is `undefined`). The test finishes synchronously; its assertion is never
  awaited. If it ever *did* fail, `.done()` would rethrow asynchronously and get blamed
  on some later test.
- **Empty test bodies pass.** `test/simple-scheduler.js:195-197` is an unimplemented
  placeholder that reports green.
- **`beforeEach` ordering.** `test/simple-scheduler.js:60-86` constructs the scheduler at
  `:61` but doesn't assign `appSpec` until `:78`, so each scheduler is built with the
  *previous* test's appSpec. Harmless today because the constructor ignores it; don't
  copy the pattern.
- **Fake timers stall Q.** Always `toNotFake: ['nextTick', 'queueMicrotask']` (above).
- **Cross-test timer bleed.** `test/scheduler.js:119-125` has to `clock.tick(5500)` and
  `killSpy.resetHistory()` just to flush kill timers left pending by earlier tests,
  because the module-level `killSpy` is shared. Prefer per-test fakes.
- **Tests that would need root** are avoided where possible: rewire out the permission
  check (`test/nested-locations.js:25`) or accept the limitation and say so — see
  `test/app-worker.js:225-226`, which comments out an ownership assertion because
  `chown` fails as non-root. The exceptions are `test/read-as-user-root.js`,
  `test/user-log-root.js`, `test/app-log-root.js`, `test/root-path-root.js` and
  `test/site-files-root.js`: what they test can only happen as root,
  so they skip themselves otherwise. `npm run test:root`
  (`tools/test-root.sh`, `docker/root-tests/Dockerfile`) runs them in Docker, on
  any machine and in the `test-root` CI job, and fails if any is skipped. Other
  root-only tests need adding to that Dockerfile's `CMD`.
- **FreeBSD** has the `freebsd` CI job, in a virtual machine
  (`tools/test-freebsd.sh`): the normal tests, the real-R tier, and a server
  started as root with an app that runs as another user.
- **Floating promises.** `test/app-worker.js:216` calls `assert.rejects(...)` without
  `await`; the assertion effectively doesn't run. Always `await` `assert.rejects`.
- **Hardcoded ports.** `test/http-proxy.js` binds 9111 and 9112. Pick unused ports if
  you add a network test.
