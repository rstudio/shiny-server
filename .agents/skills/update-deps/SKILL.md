---
name: update-deps
description: |
  Refresh Shiny Server's npm dependencies: move every registry dependency to
  its latest release (subject to the 7-day minimum release age), take
  `npm audit` to zero, review the `overrides`, verify, and open a PR.

  Use when asked to update, upgrade, bump or refresh dependencies or packages,
  to clear `npm audit` findings or a Dependabot alert, or to do routine
  dependency maintenance. Not for Node.js itself (use the `upgrade-node` skill)
  or for the three GitHub-pinned forks.
---

# Update npm dependencies

Before starting, read `memory-bank/techContext.md`. It explains the forks, the
shrinkwrap, the license gate, the `.npmrc` release age, and the overrides table
with each override's removal condition. This skill is the procedure; that doc
is the background.

The maintainer's policy: **every registry dependency on its latest release,
majors included, and `npm audit` at zero, dev dependencies included.**

Most steps are agent work. Stop and ask the user at the points marked
**[human]**.

## 0. Environment (every command, every time)

The maintainer runs `nvm use` before any `npm` or `node` command, and so should
you. The shell here is zsh.

```bash
source ~/.nvm/nvm.sh && nvm use   # if the .nvmrc version is missing: nvm install
node --version; npm --version     # Node must match .nvmrc
```

Each Bash call is a fresh shell, so prefix every npm/node command with
`source ~/.nvm/nvm.sh >/dev/null && nvm use >/dev/null && ...`.

Why it matters: the `.npmrc` setting `min-release-age` needs npm 11.10+, which
an older npm silently ignores. And `bin/npm` alone runs scripts (node-gyp,
mocha) under whatever `node` is on `PATH`, which builds `posix.node` for the
wrong ABI.

## 1. Branch and baseline

- Working tree clean, then `git fetch origin`.
- `git switch -c update-deps-YYYY-MM-DD origin/master` (today's date).
- `npm ci`, so `node_modules` exactly matches the shrinkwrap. Otherwise
  `npm outdated`'s "Current" column can't be trusted.

## 2. Survey

Run `npm audit` and `npm outdated`, and summarize them for the user before
changing anything:

- **Audit findings, grouped by root cause.** For each one, say whether it's
  runtime or dev-only (`npm ls <pkg>` shows the paths) and whether the fix is
  in range, needs a major, or needs an override.
- **npm's suggested fixes are often bogus downgrades** (of mocha, nodemon,
  sockjs, and so on). Ignore anything `npm audit fix --force` proposes.
- **Outdated rows.** Two are always there and not actionable: `q` (a 2015
  release under a `future` tag) and `@types/node` at a newer major than
  `.nvmrc`'s Node.
- Mention the three GitHub forks only if the user asks; neither command can
  see them.

## 3. Update everything to latest

Build the list of specs from `package.json`. Skip `github:` (and other
non-registry) specs, and install `@types/node` at the `.nvmrc` major:

```bash
node -e '
const p = require("./package.json");
const major = require("fs").readFileSync(".nvmrc", "utf8").trim().replace(/^v/, "").split(".")[0];
for (const sec of ["dependencies", "devDependencies"])
  for (const [n, v] of Object.entries(p[sec] || {})) {
    if (/^(github:|git\+|https?:|file:)/.test(v)) continue;
    console.log(n === "@types/node" ? `${n}@${major}` : `${n}@latest`);
  }' > "$TMPDIR/specs.txt"
xargs npm install < "$TMPDIR/specs.txt"
```

- **Use `@latest`, never `@*`.** For an installed package, `@*` stays inside
  the existing `^` range and never crosses a major.
- **Use `xargs` (or an array).** In zsh an unquoted `$SPECS` is passed as one
  argument, and npm writes garbage into `package.json`. If that happens:
  `git checkout -- package.json npm-shrinkwrap.json && npm ci`, then retry.
- The 7-day `min-release-age` applies automatically. Don't work around it.
- If `npm install` creates a `package-lock.json`, delete it.
- Pick up in-range fixes for transitive dependencies with plain
  `npm audit fix` (never `--force`).

Then `npm outdated` should show only the two permanent rows. Note which
packages crossed a major; the PR and NEWS call those out.

## 4. Build and test

```bash
npm run build   # tsc; a TypeScript bump may change the committed lib/*.js
npm test
```

- If `npm run build` changes any `lib/*.js`, review and commit the result.
- **If tests fail after a major update, find out whether the server or the
  test harness changed behavior** before touching anything. Capture what is
  actually sent or received rather than guessing from the changelog. For
  example, newer `websocket-driver` clients normalize `..` out of URLs, which
  broke the test client, not the server (`rawConnect_p` in
  `test/support/sockjs-client.js` exists because of that).
- **[human]** Never delete or weaken a test without asking. Explain what it
  guards and propose a fix first; the maintainer prefers fixing tests.
- If several majors moved and the cause isn't clear, install them one at a
  time to isolate it.

## 5. Get `npm audit` to zero

Whatever `npm audit` still reports is a transitive dependency that its parent
(already at latest) pins below the fix. That needs an override. Forking the
parent is a last resort.

**Review the existing overrides first.** For each row of the overrides table
in `techContext.md`, check its "Remove when" condition:

```bash
npm view <parent>@latest dependencies.<child>
```

If the parent's own range now excludes the vulnerable versions, delete the
override. Confirm afterwards that `npm audit` is unchanged and `npm ls <child>`
shows a fixed version.

**Adding an override:**

- Scope it under the parent (`"mocha": {"glob": "^15.0.0"}`) unless a scoped
  override can't reach every copy. A hoisted copy, or a package pulled in by
  several parents, needs a top-level override. Check with `npm ls <child>`.
- If the package is also a direct dependency, the override must be the
  reference form `"<pkg>": "$<pkg>"`. npm rejects anything else.
- Start the range at a fixed version **at least 7 days old**, so the release
  age allows it; npm then picks the newest version that passes. Check dates
  with `npm view <pkg> time --json`.
- Before adding one, confirm the parent still works with the new major. Ideally
  a test covers it. For nodemon-side overrides, run a quick smoke test: it
  starts, restarts when a watched file changes, and honors `--ignore`.
- Edit `package.json` with a short `node` script
  (`JSON.stringify(p, null, 2) + "\n"`) so only the intended lines change.
- Then `npm install`, then `npm ls`. **An entry the override makes "invalid"
  is kept, not re-resolved.** Delete that one entry (for example
  `node_modules/nodemon/node_modules/minimatch`) from `npm-shrinkwrap.json`
  and run `npm install` again. This is the only allowed hand edit of the
  shrinkwrap. The same trick fixes an in-range fix that `npm audit fix` won't
  apply.

**[human]** Ask before adding overrides. Show the table of findings, the
proposed override for each, and why updating the parent isn't enough.

## 6. Final gate (before committing anything)

All of these must hold:

- `npm outdated` shows only the two permanent rows.
- `npm audit` reports 0 vulnerabilities.
- `tools/preflight.sh` passes (license check, then upstream check).
- A clean `npm ci` works, `npm ls --all` reports no problems, and there is no
  `package-lock.json`.
- `npm test` passes and `npm run build` leaves no diff.

**[human] A license not on the allowlist** fails preflight. Don't change
`tools/check-licenses.js` on your own: each `OVERRIDE_LICENSES` entry is the
maintainer's legal determination. Show the user the package and version, its
declared license, the path that pulls it in (`npm ls <pkg>`), whether it ships
(runtime) or is dev-only, and any existing entry for the same case. If they
approve, add the entry with a comment saying what was checked and when, then
rerun preflight.

## 7. NEWS

Add one bullet to the topmost section, **only if that version is
unreleased**: tags look like `v1.5.24.1047`, so `git tag -l 'v<X.Y.Z>.*'`
must print nothing. If it's released, stop and ask the user; a new section
means a version bump.

Follow the existing format (`* ` bullets wrapped at 80 columns, 2-space hanging
indent). Mention the majors that moved and the advisories cleared, especially
runtime ones. Example from a past run:

```
* Upgraded the npm dependencies to their latest releases, including
  faye-websocket 0.11 -> 0.12 and mocha 11 -> 12. This clears every known
  advisory, runtime and development alike, among them critical ones in
  websocket-driver, which handles all WebSocket traffic, and cross-spawn.
```

## 8. Memory bank

Update `memory-bank/techContext.md` only where this run changed something
lasting:

- the overrides table: rows added or removed, each with "Why" and "Remove
  when";
- new npm traps or deliberately-not-upgraded packages;
- the frontmatter `description`, if the topics changed.

**Don't record versions, dates, test counts or a diary of this run.** Write
what stays true and why. Versions live in `package.json` and the shrinkwrap,
history in NEWS and git.

## 9. Commit, push, PR

- If tests needed fixing, commit the test change first, on its own. It should
  pass both before and after the dependency changes.
- Then one commit with `package.json`, `npm-shrinkwrap.json`, any regenerated
  `lib/*.js`, NEWS and the memory bank. Subject like
  `Upgrade npm dependencies and clear all advisories`. The body lists the
  majors that moved, the advisories cleared by severity (runtime vs dev), and
  the overrides added and removed. End with the Co-Authored-By trailer.
- Push to `origin` (rstudio/shiny-server), never the `internal` remote, and
  `gh pr create --repo rstudio/shiny-server --base master`.
- The PR body covers: what changed, the audit before and after, overrides
  added and removed and why, what was verified (each item of the final gate),
  and what was not run (usually `npm run test:r`; CI runs it).

## Out of scope

- **Node.js:** the `upgrade-node` skill.
- **The GitHub forks** (`optimist`, `shiny-server-client`, `sockjs-client`):
  upgrading them is a separate, human-judgment change. See `techContext.md`.
- **Replacing a dependency** (sockjs, q, optimist): if the only fix is a
  replacement, report it and stop.

## Keeping this skill current

This skill was recorded from a real run ("robot arm" capture), so it may miss
cases. While running it, keep track of every point where the user corrected
you, or where you had to deviate from these steps. Count improvisations that
the user then accepted, too.

When the task is done, look back at those points. If any would apply to a
future run, not just this one, tell the user. Then offer to draft an update
to this file on its own branch and PR (`skill-update-deps-*`), separate from
the dependency PR. One-off quirks of this run don't belong here.
