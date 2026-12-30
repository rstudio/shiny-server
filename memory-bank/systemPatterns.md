---
title: System Patterns and Code Conventions
description: The recurring code idioms in this codebase — classes and their `$private` members, how modules import and export, the global `logger`, promises and the `_p` suffix, the null-prototype `map` object, the license header, and how TypeScript in `lib/` is compiled to `dist/`. Read before writing or reviewing code in `lib/`.
---

# System Patterns and Code Conventions

Shiny Server's `lib/` tree is roughly 8,000 lines of TypeScript. Most of it was
written as JavaScript between 2012 and 2014 and converted in 2026-12, so the
types are strict but the code inside the functions is often older in style.

This document is about *how the code is written*. For what it does, see
`projectbrief.md` and the per-subsystem docs.

## Classes

Everything with methods is an ES `class`, and inherits with `extends`:

```ts
export class NullRouter implements Router {
  async getAppSpec_p(req: Request, res?: Response) {
    return null;
  }
}
```

- **`$name` marks a private member** (`$schedulers`, `$listDirectory_p`). It is
  only a convention: the tests do reach in.
- **Fields are declared without a value, and set in the constructor.**
  `useDefineForClassFields` is off, so a declared field isn't on the object until
  something assigns it.
- **The exception is `lib/proxy/robust-sockjs.ts`**, which still uses constructor
  functions: `RobustConn` is built by changing an object that SockJS made.

Until 2026-12 `lib/` was JavaScript, and used `(function() { this.foo = ... })
.call(Foo.prototype)` instead. `git log` and older pull requests show that form.

## EventEmitter as the default extension seam

Almost everything long-lived is an `EventEmitter`: `Server`, `Scheduler`,
`SchedulerRegistry`, `AppWorkerHandle`, `MultiplexSocket`, `MultiplexChannel`,
the `RobustConn`, and `SimpleEventBus`. Cross-layer communication tends to
happen by event rather than by callback or promise, which is why tracing a
value through the system often means grepping for an event *name* string rather
than a function.

## Promises, and the `_p` suffix

New code uses `async`/`await`. A few places build a promise by hand, with
`Promise.withResolvers()`, because an event or a timer settles it.

**The `_p` suffix on a name means "returns a promise."** This is the single most
important naming convention in the codebase: `getAppSpec_p`, `connectEndpoint_p`,
`forEachPromise_p`. A function without `_p` is usually synchronous or
callback-based. Preserve the convention on any new function.

**Don't leave a promise that nobody waits for on its own.** Wrap it in
`ignoreFailure` or `crashOnFailure` from `lib/core/promises.ts`; see
`coreUtilities.md`.

Until 2026-12 the server used the Q library. In `git log` and older pull
requests, `.fail` is `.catch`, `.fin` is `.finally`, `.done()` is
`crashOnFailure`, and `.eat()` is `ignoreFailure`.

### Error codes over error classes

Errors are usually distinguished by a string `code` property (`'ETIMEOUT'`,
`'ENOTFOUND'`, Node's own `errno` codes) rather than by `instanceof`.
`lib/core/errors.ts` defines only a small hierarchy (`AbstractError`,
`OutOfCapacityError`). See `loggingAndErrors.md`.

## The global `logger`

`lib/core/log.ts:23` assigns `global.logger = log4js.getLogger('shiny-server')`.
**Every module uses a bare `logger.info(...)` with no import.** Seventeen files
call `logger.*` without requiring anything.

Two consequences worth knowing:

- Any module that touches `logger` at load time depends on `lib/core/log` having
  been required first. `main.ts` requires it early, and `.mocharc.json`
  auto-requires it for tests — that's *why* the test config requires it.
- `SHINY_SERVER_VERSION` is a second global, set in `lib/core/version.ts`. Both are
  declared in `lib/globals.d.ts` for TypeScript's benefit.

Log level comes from `SHINY_LOG_LEVEL` (`lib/core/log.ts:29`), defaulting to
`INFO`.

## `map` — the null-prototype object

`lib/core/map.ts` provides the codebase's dictionary type, and it is used
wherever keys come from user input or the filesystem: the config schema, the
scheduler registry, `app-config.ts`, `render.ts`, `server.ts`,
`app-worker.ts`. Reach for it instead of `{}` when the keys are not
hardcoded — that is the whole point of it. `coreUtilities.md` covers the
details.

## `underscore`, not lodash

`_` is `underscore` throughout. It is still a real dependency and still used
heavily (`_.each`, `_.extend`, `_.map`, `_.without`). Don't introduce lodash
alongside it, and don't rip out underscore usage in passing — many of the call
sites are load-bearing for the `arguments`-object and array-like handling that
plain ES methods don't do.

## The license header

Every source file in `lib/` opens with a block comment: the filename, a
`Copyright (C) 2009-13 by RStudio, Inc.` line, and the AGPL notice. 45 files
carry it verbatim; only `lib/core/errors.ts`, `lib/core/python.ts` /
`python.ts`, and the `.d.ts` files lack it.

**New files in `lib/` should carry the header**, copied from a neighbor with the
filename line updated. Note that the header on `lib/worker/app-worker.ts` still
says `app-worker.ts` — the convention is copy-paste, and nobody has been strict
about it. The copyright year is left at `2009-13`; don't "helpfully" update it,
since the year range is a legal statement, not a modification timestamp.

## TypeScript: `lib/` is compiled to `dist/`

`npm run build` compiles `lib/` to `dist/` with the same folders below it.
`dist/` is what runs, what the tests load, and what the package installs. It is
not committed.

- **After editing `lib/`, run `npm run build`** before `bin/shiny-server` or a
  bare `npx mocha`. `npm test`, `npm start` and `npm run dev` do it for you.
- **The output is CommonJS**, not ES modules, because the tests replace what a
  module requires (with `rewire`).
- Paths from `__dirname` start in `dist/`. Use `paths.projectFile()`.
- The ready-built C++ stays in `lib/native`, and is loaded from there.

Types that several folders share (`Request`, `Router`, `Transport`) are in
`lib/types.ts`. Packages without types are listed in `lib/modules.d.ts`, and the
globals are in `lib/globals.d.ts`.

### Imports and exports

- **`import x = require('./x')`** is the usual form. It keeps the name `x` in the
  compiled file, which is how `rewire` finds it: the tests call
  `Scheduler.__set__('userDb', ...)`. `import x from './x'` or
  `import { a } from './x'` would compile to another name.
- **`export =`** where the module is one class or function, and `export` on each
  declaration otherwise.
- **`import type`** for what is only used as a type. It is gone after compiling,
  so it can't cause a circular require.
- **`any` is where the outside world is untyped**: parsed configs, SockJS
  connections, http-proxy events, caught errors.

## Things that are *not* conventions here

- **No linter or formatter is configured.** Formatting is by hand and by
  imitation. Some files are Prettier-shaped (double quotes, trailing commas);
  most are not (single quotes, 2-space indent, no trailing commas).
- **`var`, not `let`/`const`**, in the older code. The newer files use `const`.
  Match the file.
