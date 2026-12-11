---
title: Tech Context
description: The npm dependency set and the non-obvious rules around it — why three dependencies are pinned GitHub forks (optimist, shiny-server-client, sockjs-client), the npm-shrinkwrap policy, the license-compliance gate (tools/check-licenses.js, tools/preflight.sh, the hand-maintained NOTICE.md), Node version pinning via .nvmrc and the vendored ext/node (and why `nan` moves with it), the `.npmrc` min-release-age, the `overrides` that hold `npm audit` at zero and when each can be removed, the npm traps hit while updating (`@latest` vs `@*`, stale lock entries, `$name` overrides, bogus `audit fix --force` downgrades), dependencies deliberately not upgraded (q, sockjs, @types/node), the two permanent `npm outdated` rows, and upstream tracking. Read before adding, upgrading or auditing a dependency.
---

# Tech Context

This doc covers the dependency set and the rules around it. Code conventions
(Q and the `_p` suffix, TypeScript and the committed `.js`) are in
`systemPatterns.md`; commands are in `CLAUDE.md`; packaging is in
`buildAndPackaging.md`.

It deliberately records *why* and *when*, not current version numbers.
`package.json`, `npm-shrinkwrap.json` and `.nvmrc` are the source of truth for
versions; `NEWS` and git history record what changed when.

## Dependency set, grouped by role

| Role | Packages |
| --- | --- |
| HTTP framework / middleware | `express`, `compression`, `morgan`, `send`, `mime-types`, `qs`, `pause` |
| Proxying | `http-proxy-3` |
| WebSocket / SockJS | `faye-websocket`, `sockjs` (server), `sockjs-client` (served to browsers), `shiny-server-client` |
| CLI / config | `optimist` (argv parsing), `ip-address` (config validation) |
| Templating | `handlebars` |
| Promises | `q` |
| Logging | `log4js`, `split` |
| Utility | `underscore`, `moment`, `graceful-fs`, `bash` |
| Native build | `nan` |

Dev: `mocha`, `should`, `sinon`, `rewire`, `nodemon`, `typescript`, `@types/*`.

The non-obvious entries:

- **`http-proxy-3`** is a maintained fork of the abandoned `node-http-proxy`.
  It is API-compatible for everything `ShinyProxy` uses, except that it no
  longer emits `proxySocket`.
- **`mime-types` is a direct dependency on purpose.** `send` delegates MIME
  lookup to it, and `lib/router/directory-router.js` registers `.R` as
  `text/R` by mutating `require('mime-types').types`. That only works if our
  copy and send's copy are the same hoisted instance; declaring it guarantees
  that instead of leaving it to hoisting luck.
- **`bash`** is a tiny shell-quoting helper with no license field, which is
  why it is listed in `KNOWN_LICENSES` in `tools/check-licenses.js`.
- **`sockjs`** (the server) is the unforked registry package and is
  abandoned. Don't confuse it with `sockjs-client`. Do not "just upgrade" it to
  the unreleased 0.4 line: that removes `Server.prototype.middleware()`, which
  `lib/server-init.js` calls, and changes `prefix` semantics so that all
  `__sockjs__` traffic would be silently dropped. Its vulnerable transitive
  dependencies are handled with overrides instead (below).

### The three GitHub-pinned forks

All three are installed from a git ref, not the registry, so **`npm outdated`
and `npm audit` say nothing useful about them**, and `npm install <pkg>@latest`
would swap them for the registry package. Upgrading them is a human decision.

1. **`optimist` → `rstudio/node-optimist`.** Upstream is deprecated and
   depends on a `minimist` with prototype-pollution advisories. The fork keeps
   the version string but bumps `minimist`. The real fix is replacing
   `optimist` with a maintained argv parser; `lib/main.js` uses only a thin
   slice of its API.
2. **`shiny-server-client` → `rstudio/shiny-server-client`.** First-party,
   AGPL-licensed, never published to npm. It is dual-purpose:
   `lib/server-init.js` serves its `dist/` bundle to browsers, and
   `lib/proxy/robust-sockjs.js` `require`s modules from its `common/`
   directory so both ends of the reconnect protocol share one implementation.
   Bump its tag in lockstep with a release of that repo; the wire protocol is
   shared. `tools/check-licenses.js` exempts it from the license check by name.
3. **`sockjs-client` → `jcheng5/sockjs-client`.** A personal fork carrying a
   workaround for upstream issue sockjs/sockjs-client#563. Check whether that
   is fixed upstream before moving back to the registry version. The fork
   nests its own `faye-websocket`, which matters for the overrides below.

## `npm-shrinkwrap.json`, not `package-lock.json`

Shiny Server ships `node_modules/` verbatim inside the installed package
(`CMakeLists.txt` installs the whole directory), so the exact resolved tree is
part of the release artifact. A shrinkwrap is used because it is the lockfile
npm honors when the package is itself installed as a dependency.

- Edit `package.json`, run `npm install`, and commit the regenerated
  `npm-shrinkwrap.json` in the same commit.
- Don't hand-edit it, with one exception: deleting a single stale entry to make
  npm re-resolve it (see "npm traps" below).
- If npm ever creates a `package-lock.json`, delete it.
- Because the tree ships, a transitive dependency's license is a release
  problem. Run the license check.

## License compliance

Shiny Server is AGPLv3, and Posit also ships a commercial derivative (Shiny
Server Pro), so every bundled dependency must be GPL-compatible *and*
commercially redistributable.

**`tools/check-licenses.js`** walks every `package.json` under `node_modules/`
and checks its declared license against the allowlist regex in
`isApprovedLicense`. Anything else is printed and the script exits 1. The
escape hatches:

- `KNOWN_LICENSES` — packages that omit the license field but whose license is
  known from other files in the package.
- `OVERRIDE_LICENSES` — packages whose declared license is not on the
  allowlist but has been reviewed and judged acceptable (so far, Python-style
  licenses on `argparse`). **Each entry is a manual legal determination by the
  maintainer.** An agent must not add one without explicit approval, and each
  entry needs a comment saying what was checked. Entries are keyed by exact
  version, so a version bump fails the check again and needs a fresh approval.
- `shiny-server-client` is exempted by name (first-party AGPL).

**`tools/preflight.sh`** runs the license check and then the upstream check.
It must pass after any dependency change and before a release, and CI runs the
license check on every PR. It uses `bin/node`, the vendored Node.

**`NOTICE.md`** is the hand-curated attribution file that ships as `NOTICE` in
the installed package. Nothing generates it or checks it against the real tree,
so it drifts: it has listed packages long gone from the tree (e.g.
`node-http-proxy`, `connect`, `browserify`) and omitted newer ones. Review it
before a release.

## Node version

- **`.nvmrc` is the single source of truth.** Docs should point at it rather
  than repeat the version. `external/node/install-node.sh` reads it and
  extracts the official Node tarball into `ext/node/` (gitignored); `bin/node`
  and `bin/npm` exec out of there. The vendored Node ships in the package, so
  Shiny Server has no system Node prerequisite.
- **`engines` in `package.json` is a floor, not a target.** It tracks the
  highest minimum among the dependencies.
- **`nan` moves with Node.** An old `nan` doesn't compile against a newer V8,
  and then `npm ci` fails in node-gyp, which breaks everything that loads
  `build/Release/posix.node`. Check it on any Node major bump. The same-major
  bump procedure is the `upgrade-node` skill.
- **Use the `.nvmrc` Node for every `npm` and `node` command** (`nvm use`, or
  `ext/node/bin` first on `PATH`). `bin/npm` alone is not enough: scripts it
  launches, such as node-gyp and mocha, use whatever `node` is on `PATH`, so
  the addon gets built for the wrong ABI. An older npm also ignores `.npmrc`
  settings it doesn't know.

## `.npmrc`: minimum release age

`.npmrc` sets `min-release-age=7`: npm resolves only versions that have been on
the registry for at least 7 days, so a compromised or broken release has time
to be pulled before it lands here. It needs a recent npm (11.10+); the npm
bundled with the `.nvmrc` Node has it, and so do `bin/npm` and CI.

- `npm install <pkg>@latest` and the Wanted column of `npm outdated` respect
  the window. The Latest column does not.
- When the window blocks the fix for an advisory, `npm audit fix` warns and
  exits non-zero. To take an urgent fix sooner, add the package to
  `min-release-age-exclude[]` temporarily.
- Override ranges should start at a version old enough to pass; npm then picks
  the newest version that does.

## Keeping `npm audit` at zero

The policy is zero findings, runtime and dev alike. Most advisories clear with
a plain `npm audit fix` or by updating to the latest releases. The rest need
`overrides`: the parent is already at its latest release but pins a
vulnerable transitive dependency, so there is nothing to upgrade *to*.

npm never removes an override or warns that one has gone stale. **On every
dependency update, check each row's "Remove when" condition** (`npm view
<parent>@latest dependencies.<child>`). If it holds, delete the override, run
`npm install`, and confirm that `npm audit` is unchanged and `npm ls <child>`
shows a fixed version.

| Override | Why | Remove when |
| --- | --- | --- |
| `sockjs` → `uuid` | sockjs is abandoned and pins a `uuid` range with an advisory. The advisory doesn't actually apply (sockjs only calls zero-argument `uuid.v4()`), but the override keeps `npm audit` at zero. | Effectively permanent, unless sockjs is replaced. |
| `websocket-driver`, plus `faye-websocket` as `$faye-websocket` (both top level) | **Runtime.** websocket-driver carries all inbound WebSocket traffic, and sockjs pins an old, vulnerable `websocket-driver` and `faye-websocket` directly. The `sockjs-client` fork nests its own old `faye-websocket` too, so a `sockjs`-scoped override would miss a copy. Nothing else wants either package, so top level is unambiguous. `faye-websocket` is also a direct dependency, so its override must use the `$faye-websocket` reference form. | Effectively permanent, like `uuid`. Also delete it if the `sockjs-client` fork is rebuilt on a current `faye-websocket`. |
| `mocha` → `glob`, `minimatch` | mocha pins `glob` and `minimatch` majors with no fixed release. mocha uses `minimatch` directly as well as through `glob`, so both need overriding. mocha uses `glob` to find spec files on every run, so a passing suite covers it. | mocha's own ranges admit the fixed versions. |
| `nodemon` → `minimatch` | nodemon pins a `minimatch` major with no fixed release. Verify after changing it: nodemon starts, restarts on a file change, and honors `--ignore`. | nodemon's range admits a fixed `minimatch`. |
| `picomatch` (top level) | nodemon → chokidar 3 → `anymatch`/`readdirp`, which pin a vulnerable `picomatch` major. **This one must be top level:** scoped under `nodemon`, it reaches readdirp's edge but not anymatch's, and the hoisted copy stays vulnerable. Nothing else in the tree wants `picomatch`. | nodemon moves off chokidar 3, or anymatch/readdirp admit a fixed `picomatch`. |

Advisories keep appearing between updates, so re-run `npm audit` right before
tagging a release.

### npm traps

- **Use `npm install <pkg>@latest`, not `<pkg>@*`.** For an installed package,
  `@*` means "newest within the existing `^` range", so it never crosses a
  major. Leave out the three GitHub forks, and install `@types/node` at the
  `.nvmrc` Node major (see below). Both forms rewrite exact pins to `^`.
- **A stale lock entry won't move.** `npm audit fix` and `npm update` sometimes
  leave a locked version in place even when a fixed version is in range, and
  after an override changes, existing entries it makes "invalid" are kept
  rather than re-resolved. Run `npm ls` after changing overrides. The fix is to
  delete that one entry from `npm-shrinkwrap.json` and run `npm install`, which
  re-resolves just that node.
- **Scope matters for hoisted packages.** An override scoped under a parent
  doesn't reach a copy that has been hoisted to the top level (the `picomatch`
  case above).
- **`npm audit fix --force` proposes bogus downgrades** here (of mocha,
  nodemon and sockjs) that fix nothing. Don't accept them.
- **Run the tests after any major-version update**, and when one breaks, check
  whether the test harness or the server changed behavior before touching the
  tests. For example, newer `faye-websocket`/`websocket-driver` clients
  normalize `..` out of URLs, which broke the test client, not the server (see
  `rawConnect_p` in `testingGuide.md`).

### Deliberately not upgraded

- **`q`** stays on 1.x. Q 2.x is an abandoned rewrite with a different API; the
  plan is to remove Q from the codebase instead.
- **`@types/node`** tracks the `.nvmrc` Node major, not npm's `latest`, which
  would type against APIs the runtime doesn't have.
- **`sockjs`**: see above.

So `npm outdated` is never empty. Two rows are expected and not actionable:

- **`q`**, whose "Latest" is a 2.x release from 2015 under a `future`
  dist-tag. npm's `outdated` reports the highest published version, not the
  `latest` tag, so this is a false positive.
- **`@types/node`**, until `.nvmrc` moves to that Node major.

`npm ci` also prints deprecation warnings for `q` and for an old `eslint`
pulled in by `rewire`. These are deprecation notices, not advisories. The
`fsevents` install-scripts warning is a false positive.

## Upstream tracking

`upstream.txt` lists `repo branch` pairs that must already be merged into the
current branch. **In this repo it is intentionally empty**, so the upstream
half of `preflight.sh` passes trivially. The mechanism exists for Shiny Server
Pro, the downstream repo, which must stay merged with open-source
`shiny-server`. `tools/check-upstream.sh` fetches each pair and uses
`tools/is-merged.sh` to fail if HEAD is behind it.
