# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

Shiny Server is an open-source (AGPLv3) Node.js server for hosting R Shiny applications, R Markdown documents, and Python Shiny apps over the web. It manages worker processes, proxies HTTP/WebSocket traffic to them, and supports multi-user and multi-app configurations.

## Memory Bank

The `memory-bank/` directory contains architectural documentation, with YAML frontmatter (`title`, `description`) on each file. **Before exploring the codebase, invoke the `memory-bank` skill** to discover and read the relevant documents — they provide context that should guide any code exploration, and they record verified findings (including known bugs and dead code) that are expensive to rediscover.

### Key Architecture Documents

- `projectbrief.md` — What Shiny Server is, deployment model, subsystem map, maintenance posture. **Read first when orienting.**
- `requestLifecycle.md` — The spine document: startup order, middleware stack, and the end-to-end dispatch of HTTP / WebSocket / SockJS requests. Read this when you need the whole story rather than one layer.
- `systemPatterns.md` — Code conventions: classes, imports and exports, the global `logger`, Q and the `_p` suffix, how `lib/` is compiled to `dist/`. **Read before writing or reviewing code in `lib/`.**
- `techContext.md` — Dependency set and pinned forks, lockfile policy, license compliance, Node version pinning, `.npmrc` release age, npm traps. The `overrides` in `package.json` are explained in `OVERRIDES.md` at the repo root; update it whenever that block changes. Read before adding, upgrading or auditing a dependency.
- `configSystem.md` — The bespoke config language: lexer, parser, schema, inheritance, per-app overlays, adding a directive.
- `routerChain.md` — URL → `AppSpec` resolution, the router wrapper stack, `AppSpec.getKey()` and scheduler pooling.
- `proxyLayer.md` — `ShinyProxy`, the three traffic paths, connection accounting, SockJS robustness and multiplexing.
- `schedulerSystem.md` — Worker pooling, `WorkerEntry` reference counting, idle reaping, capacity limits.
- `appWorkers.md` — How an R/Python app process is actually launched, the stdin handshake, per-worker logging, teardown.
- `transportLayer.md` — TCP vs. Unix socket endpoints, the per-worker shared secret.
- `nativePrivileges.md` — The root/`run_as` privilege model, the C++ thread that opens files as another user, command-backed account lookups, the pidfile lock, and the launcher script.
- `coreUtilities.md` — The `lib/core/` helper inventory and the Q promise idioms.
- `loggingAndErrors.md` — The three log streams, error-to-HTTP-response path, `sanitize_errors`, template cascade.
- `testingGuide.md` — Test runner setup, Rewire/Sinon patterns, the honest coverage map, traps.
- `buildAndPackaging.md` — CMake, vendored Node and pandoc, deb/rpm, service registration, CI.

### Updating the Memory Bank

Update it when: discovering an architectural pattern worth recording, after significant changes to core architecture, when the user asks to **update memory bank**, or when important context needs clarifying. Keep the frontmatter `description` in sync with the content — it is what an agent reads to decide whether to open the file.

## Common Commands

**Install dependencies:**
```bash
npm install
```

**Build TypeScript:**
```bash
npm run build        # compiles lib/ to dist/, which is what runs; not committed
```

**Regenerate the config reference (required after editing `config/shiny-server-rules.config`):**
```bash
node tools/makedocs.mts   # regenerates config.html; commit the result (CI enforces freshness)
```

**Check the types of the scripts that Node.js runs directly (`test/`, `tools/`, `manual.test/`):**
```bash
npm run typecheck
```

**Run all tests:**
```bash
npm test             # mocha test/
```

**Run a single test file (`npx mocha` doesn't build):**
```bash
npm run build && npx mocha test/scheduler.ts
```

**Run the tests that need Linux and root (in Docker, so any machine works):**
```bash
npm run test:root    # file reading as another user, bookmark folders, app logs and the access
                     # log; run after touching src/posix.cc, read-as-user.ts,
                     # root-path.ts, createLogFile (app-worker.ts) or
                     # safeTail_p (fsutil.ts)
```

**Run the browser tests (needs uv, and R with shiny):**
```bash
(cd test/browser && uv run playwright install chromium)   # once
npm run test:browser
```

**Rebuild the C++ addon (after editing `src/posix.cc`):**
```bash
tools/build-native.sh    # writes lib/native/*.node; commit the result (CI enforces freshness)
```

**License check (run after updating dependencies, required before release):**
```bash
tools/preflight.sh
```

**Start the server (`bin/shiny-server` needs `npm run build` first; requires config and root/appropriate permissions):**
```bash
npm start -- --config config/default.config
```

**Run a local dev server (no root required):**
```bash
npm run dev          # nodemon against dev/shiny-server.conf, port 3838
```

> **First run: provision the Python sample app.** `dev/apps/py-hello` is a `uv`
> project, and `dev/.gitignore` ignores `**/.venv/`, so a fresh clone has no
> virtualenv and `/py-hello/` returns a 500. Nothing creates it for you:
>
> ```bash
> uv sync --project dev/apps/py-hello
> ```
>
> `uv.lock` is not committed, so this installs the latest packages that are at
> least 7 days old. To update them later, add `--upgrade`.
>
> `/r-hello/` is unaffected — it needs only R and the `shiny` package.
>
> This is deliberately not automated (no `predev` hook, no `uv run` in the
> server): `uv run` creates and populates a missing venv on the fly, which would
> put network access and package installation into a running server's request
> path, as the `run_as` user. Provisioning stays the operator's job.

> **Use the Node in `.nvmrc`** (`nvm use`, or `PATH="$PWD/ext/node/bin:$PATH"`). Some tests depend on the Node version.

## Architecture

### Request Flow

1. **`lib/main.ts`** — Entry point (`dist/main.js` once built). Parses CLI args, loads config, sets up Express app with middleware, creates the router/proxy hierarchy, and starts HTTP server(s).

2. **Config system (`lib/config/`)** — Custom config language with its own lexer, parser, and schema validator. Config files use an nginx-like block syntax with `server { listen ...; location / { ... } }` directives. Per-app config overlays are supported via `shiny-server-rules.config`.

3. **Router chain (`lib/router/`)** — Routers receive a request and return an `AppSpec` (app metadata), `true` (already handled), or falsy (not my route). Key routers:
   - `ConfigRouter` — main router, maps URL paths to apps based on config
   - `DirectoryRouter` — generates directory listings
   - `LocalConfigRouter` — per-app config overlays
   - `UserDirsRouter` — routes to user home directories (`~username/`)
   - `RestartRouter` — checks for `restart.txt` to trigger app restarts

4. **Proxy layer (`lib/proxy/`)** — `ShinyProxy` (in `http.ts`) takes an incoming request, resolves it to an `AppSpec` via the router, asks the scheduler for a worker, and proxies the request. Supports HTTP, WebSocket, and SockJS fallback.

5. **Scheduler (`lib/scheduler/`)** — Manages pools of worker processes per app. Handles spawning, health tracking, idle timeouts, and session counting. `SchedulerRegistry` maps `AppSpec` keys to scheduler instances. Note there is *no* spawn backoff: a crash-looping app forks a fresh process per request (see `memory-bank/schedulerSystem.md`).

6. **Workers (`lib/worker/`)** — `AppWorker` (TypeScript) launches Shiny app processes as the configured `run_as` user by shelling out to `su`, and captures stderr to log files. Supports R Shiny, Python Shiny (`shiny-python` mode), and R Markdown (`rmd` mode).

7. **Native code (`src/posix.cc`)** — The only C++, and only for what Node can't do, on Linux: one file operation with another user's permissions, on a private, short-lived thread, and reading a symlink that is already open. The thread is the only privilege switching in the server process; it exists so `user_dirs`/`user_apps` serve only what each user could read, and `site_dir`/`app_dir` only what the `run_as` account could (`lib/core/read-as-user.ts`), and so app logs in home directories are created as that user (`lib/core/user-log.ts`; see `memory-bank/nativePrivileges.md`). `lib/core/posix.ts` wraps it. **It is committed ready-built in `lib/native`: after changing it, run `tools/build-native.sh` and commit the result** (CI compares). On x64 and arm64 with glibc, `npm install` and the package build need no compiler; keep it that way. Elsewhere on Linux, `npm install` compiles it (`tools/compile-native.mts`). Account lookups are command-backed (`lib/core/user-db.ts`), the `--pidfile` lock is taken by a short-lived `flock`/`lockf` helper (`lib/core/pidfile.ts`), and `bin/shiny-server` is a shell script that `exec`s the bundled Node; it is not setuid.

### Key Data Types

- **`AppSpec`** (`lib/worker/app-spec.ts`) — Describes an application: `appDir`, `runAs` user, URL `prefix`, `logDir`, `settings` (mode, scheduler config, etc.)
- **Router interface** — `router.getAppSpec_p(req, res)` returns a promise of `AppSpec | true | falsy`

### TypeScript

`npm run build` compiles `lib/` to `dist/`, which is not committed. `dist/` is what runs and what the tests load, so an edit in `lib/` changes nothing until you build. `npm test`, `npm start` and `npm run dev` build first. TypeScript is in strict mode (`tsconfig.json`).

Scripts outside `lib/` aren't compiled: Node.js runs `tools/*.mts` as they are, which needs 22.18 or later. It only removes the types, so they can't use enums or parameter properties. `tsconfig.scripts.json` checks them.

### Testing

Tests use Mocha with Should.js assertions, Sinon for mocking, and Rewire for module-level dependency injection. Mocha auto-requires `should`, `./dist/core/log`, and `./dist/core/qutil` (see `.mocharc.json`) — the latter two install the global `logger` and the `.eat()` promise extension that modules under test assume are already present. Tests are `.ts` files in `test/` that Node.js runs directly; `npm run typecheck` checks their types, less strictly than `lib/` (`tsconfig.test.json`).

### Node.js Version

Specified in `.nvmrc`. The build system installs its own Node via `external/node/install-node.sh` into `ext/node`.

### Promises

Legacy code uses the Q promise library (`lib/core/qutil.ts` provides helpers). The `_p` suffix convention on method names indicates a function returns a promise (e.g., `getAppSpec_p`). Newer code uses native `async`/`await` internally but still returns `Q.Promise` at seams that older callers touch.
