---
name: upgrade-node
description: |
  Upgrade Shiny Server's bundled Node.js to the newest release in the same
  major line (e.g. v24.3.0 -> v24.4.0), verify it, and open a PR.

  Use when asked to bump, update, or upgrade Node, to pick up a Node security
  release, or to refresh `.nvmrc`. Not for major-version jumps (e.g. 24 -> 26);
  see "Out of scope" below.
---

# Upgrade Node within the current major

`.nvmrc` is the single source of truth for the Node version. A routine bump
changes exactly two tracked files: `.nvmrc` and `NEWS`. Everything else
(`ext/node/`, `build/`, `node_modules/`) is untracked.

Every step here is agent-doable. There are no human-only steps.

The maintainer runs `nvm use` before any `npm` or `node` command, and so
should you. Each Bash call is a fresh shell, so prefix every npm/node command:

```bash
source ~/.nvm/nvm.sh >/dev/null && nvm use >/dev/null && <command>
```

`nvm use` reads `.nvmrc`, so after step 3 it selects the *new* version. Don't
rely on `bin/npm` alone: scripts it launches (node-gyp, mocha) use whatever
`node` is on `PATH`, which builds `posix.node` for the wrong ABI.

## 0. Preconditions

- Working tree is clean (`git status --short` is empty).
- `git fetch origin`. You will branch from `origin/master`.

## 1. Find the current and target versions

```bash
cat .nvmrc   # e.g. v24.3.0, with the leading "v"
```

```bash
curl -s https://nodejs.org/dist/index.json | python3 -c '
import json, sys
cur = open(".nvmrc").read().strip()
major = cur.split(".")[0] + "."
rels = [r for r in json.load(sys.stdin) if r["version"].startswith(major)]
latest = rels[0]
print("current:", cur)
print("latest: ", latest["version"], latest["date"], "LTS:", latest["lts"])
for r in rels:
    if r["version"] == cur:
        break
    if r["security"]:
        print("security release included:", r["version"], r["date"])
'
```

`index.json` lists releases newest first. If the latest equals the current
version, stop and tell the user there's nothing to do.

Note any **security releases between current and target**. They go into the
commit message and the PR description, not NEWS.

## 2. Branch

```bash
git switch -c node-vX.Y.Z origin/master   # the real target version
```

## 3. Update `.nvmrc`

Write the target version with its leading `v` and a trailing newline:

```bash
printf 'vX.Y.Z\n' > .nvmrc
```

## 4. Install the new Node, twice

```bash
./external/node/install-node.sh
ext/node/bin/node --version   # must print the target version
source ~/.nvm/nvm.sh && nvm install && nvm use
node --version                # must print the target version
```

Both are needed. `install-node.sh` puts the official tarball in `ext/node`
(needs `wget`); that copy is what ships, and what `bin/node`, `bin/npm` and
`tools/preflight.sh` use. `nvm install` (which reads `.nvmrc`) adds the same
version to nvm for console use; it is a no-op if nvm already has it.

## 5. `npm install` under the new Node (required)

```bash
source ~/.nvm/nvm.sh >/dev/null && nvm use >/dev/null && npm install
```

This step is required, not optional. The root `binding.gyp` makes npm
rebuild `build/Release/posix.node`. Without it, tests die with
`MODULE_NOT_FOUND` (fresh worktree) or a `NODE_MODULE_VERSION` mismatch. Don't
call node-gyp directly; `npm install` is the supported route.

- `npm-shrinkwrap.json` should be unchanged. If it changes, stop and show
  the user the diff before going on.
- `npm audit` findings are out of scope for this skill. Report the count in
  the PR, but don't fix them here; that's the `update-deps` skill.

## 6. Run the test suite

```bash
source ~/.nvm/nvm.sh >/dev/null && nvm use >/dev/null && npm test
```

All tests must pass. Record the passing count for the commit and PR.

Not part of the default run: `npm run test:r` (needs R) and
`tools/preflight.sh` (license check). Say in the PR that they weren't run,
unless the user asks you to run them.

## 7. Update NEWS

Format: each section is headed `shiny-server X.Y.Z` with an 80-character
`---` rule under it. Entries are `* ` bullets wrapped at 80 columns with a
2-space hanging indent.

The bullet says only which Node.js version we ended up at. No security
notes or other detail; those belong in the commit message and PR.

1. Target section = the topmost one, **only if that version is unreleased**.
   Tags look like `v1.5.24.1047`, so check with
   `git tag -l 'v<X.Y.Z>.*'`. Empty output means unreleased.
   If the top section *is* released, **stop and ask the user**. A new section
   means a version bump, and that's their decision.
2. If that section already has an `Upgraded the bundled Node.js from ...`
   bullet (an earlier unreleased bump), **edit its "to" version in place**.
   Keep the original "from". If an older run added sentences after it (such
   as security notes), drop them.
3. Otherwise add a bullet as the **first** entry of the section:

   ```
   * Upgraded the bundled Node.js from vOLD to vNEW.
   ```

## 8. Guard: nothing else should name the version

```bash
git grep -nF 'OLD_VERSION_WITHOUT_v' -- . ':!NEWS' ':!npm-shrinkwrap.json'   # e.g. 24.3.0
```

Expect no output. If a doc (CLAUDE.md, `memory-bank/`, etc.) has started
repeating the version, **don't update the number**. Change the text to point
at `.nvmrc`. Historical records of what a past PR did may stay as they are.
If you made such a fix, put it in a separate commit.

## 9. Commit, push, PR

One commit with `.nvmrc` and `NEWS`. Subject:
`Upgrade Node.js from vOLD to vNEW`. The body covers the LTS line name,
security releases picked up, `NODE_MODULE_VERSION` unchanged (it always is
within a major), and what was verified (`N unit + integration tests pass`).
End with the Co-Authored-By trailer.

```bash
git push -u origin node-vX.Y.Z
gh pr create --repo rstudio/shiny-server --base master \
  --title "Upgrade Node.js from vOLD to vNEW" --body-file -
```

- Push to `origin` (rstudio/shiny-server). **Do not use the `internal`
  remote** (shiny-server-internal) for this.
- PR body has three sections: changes (bullets), verification (what ran and
  the results), and an explicit line saying what was *not* run, plus the
  `npm audit` count.

## Out of scope: major-version bumps

A major bump (e.g. 24 -> 26) changes `NODE_MODULE_VERSION`, and usually needs
a `nan` upgrade in lockstep (see the "Node version" section of
`memory-bank/techContext.md`). It may also need `engines` in `package.json` and dependency work.
Tell the user it's out of scope, and don't use this skill for it.

## Keeping this skill current

This skill was recorded from a real run ("robot arm" capture), so it may miss
cases. While running it, keep track of every point where the user corrected
you, or where you had to deviate from these steps. Count improvisations that
the user then accepted, too.

When the task is done, look back at those points. If any would apply to a
future run, not just this one, tell the user. Then offer to draft an update
to this file on its own branch and PR (`skill-upgrade-node-*`), separate from
the Node bump PR. One-off quirks of this run don't belong here.
