---
name: release
description: |
  Release Shiny Server. The steps live in a skill in the private
  rstudio/shiny-server-pro repo; this skill fetches them so you can follow them.

  Use when asked to release, ship, cut, tag or publish a Shiny Server version,
  or when asked how releases work. Not for bumping Node or dependencies before a
  release (use `upgrade-node` or `update-deps` first).
---

# Release Shiny Server

The release steps are in the private `rstudio/shiny-server-pro` repo, because
they name internal systems:
[`.claude/skills/release/SKILL.md`](https://github.com/rstudio/shiny-server-pro/blob/master/.claude/skills/release/SKILL.md).

1. Read the current version from GitHub. Don't use a local checkout of that
   repo, which may be old:

   ```bash
   gh api repos/rstudio/shiny-server-pro/contents/.claude/skills/release/SKILL.md \
     -H 'Accept: application/vnd.github.raw'
   ```

2. Follow that skill from the start, including every point where it says to stop
   and ask the user.

**If the command returns 404,** the user's GitHub account can't read that repo,
or the file has moved. Stop and tell the user. Don't work out the release steps
from this repo: they aren't all here.

Don't copy the steps into this repo, which is public. Changes to them go in a PR
to `rstudio/shiny-server-pro`.
