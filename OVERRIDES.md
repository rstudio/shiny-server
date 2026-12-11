# npm overrides

`package.json` can't hold comments, so this file explains each entry in its
`overrides` block: why it exists and when it can go. Keep it in sync whenever
the block changes.

The policy is **`npm audit` at zero, runtime and dev dependencies alike.**
Most advisories clear by updating to the latest releases or with a plain
`npm audit fix`. An override is for what's left: the parent is already at its
latest release but pins a vulnerable transitive dependency, so there is nothing
to upgrade *to*. Forking the parent is the last resort.

## Current overrides

| Override | Why | Remove when |
| --- | --- | --- |
| `sockjs` → `uuid` | sockjs is abandoned and pins a `uuid` range with an advisory. The advisory doesn't actually apply (sockjs only calls zero-argument `uuid.v4()`), but the override keeps `npm audit` at zero. Upgrading sockjs isn't an option; see `memory-bank/techContext.md`. | Effectively permanent, unless sockjs is replaced. |
| `websocket-driver`, plus `faye-websocket` as `$faye-websocket` (both top level) | **Runtime.** websocket-driver carries all inbound WebSocket traffic, and sockjs pins an old, vulnerable `websocket-driver` and `faye-websocket` directly. The `sockjs-client` fork nests its own old `faye-websocket` too, so a `sockjs`-scoped override would miss a copy. Nothing else wants either package, so top level is unambiguous. `faye-websocket` is also a direct dependency, so its override must use the `$faye-websocket` reference form. | Effectively permanent, like `uuid`. Also delete it if the `sockjs-client` fork is rebuilt on a current `faye-websocket`. |
| `mocha` → `glob`, `minimatch` | mocha pins `glob` and `minimatch` majors with no fixed release. mocha uses `minimatch` directly as well as through `glob`, so both need overriding. mocha uses `glob` to find spec files on every run, so a passing suite covers it. | mocha's own ranges admit the fixed versions. |
| `nodemon` → `minimatch` | nodemon pins a `minimatch` major with no fixed release. Verify after changing it: nodemon starts, restarts on a file change, and honors `--ignore`. | nodemon's range admits a fixed `minimatch`. |
| `picomatch` (top level) | nodemon → chokidar 3 → `anymatch`/`readdirp`, which pin a vulnerable `picomatch` major. **This one must be top level:** scoped under `nodemon`, it reaches readdirp's edge but not anymatch's, and the hoisted copy stays vulnerable. Nothing else in the tree wants `picomatch`. | nodemon moves off chokidar 3, or anymatch/readdirp admit a fixed `picomatch`. |

## Removing stale overrides

npm never removes an override or warns that one is no longer needed. **On every
dependency update, check each row's "Remove when" condition:**

```bash
npm view <parent>@latest dependencies.<child>
```

If the parent's own range now excludes the vulnerable versions (or it no longer
depends on the package), delete the override and its row here, run
`npm install`, and confirm that `npm audit` is unchanged and `npm ls <child>`
shows a fixed version.

## Adding an override

- **Scope it under the parent** (`"mocha": {"glob": "^15.0.0"}`) unless that
  can't reach every copy. A copy hoisted to the top level, or a package pulled
  in by several parents, needs a top-level override. `npm ls <child>` shows
  every copy and where it sits.
- **If the package is also a direct dependency**, the override must be the
  reference form `"<pkg>": "$<pkg>"`. npm rejects anything else.
- **Start the range at a fixed version that is at least 7 days old.** `.npmrc`
  sets `min-release-age=7`, so a newer floor can't be installed; with a range,
  npm picks the newest version that passes. Check dates with
  `npm view <pkg> time --json`.
- **Check that the parent still works** with the new version, especially across
  a major. Prefer a test that exercises it; otherwise do a smoke test by hand.
- **Run `npm ls` afterwards.** A lock entry that the new override makes
  "invalid" is kept, not re-resolved. Delete that one entry (e.g.
  `node_modules/nodemon/node_modules/minimatch`) from `npm-shrinkwrap.json` and
  run `npm install` again, which re-resolves just that node.
- **Add a row to the table above**, with "Why" and "Remove when".
