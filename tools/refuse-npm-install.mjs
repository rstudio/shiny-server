// `npm install` runs this first. It stops an install of Shiny Server into the
// node_modules of another project, such as `npm install <our git url>`. A clone
// of the repository is fine.
//
// Why we don't support that:
// - npm ignores our `overrides` there, and so the fixed versions they ask for.
// - npm doesn't create the `shiny` user, the folders, the config or the service.
//   The installers do.
//
// This is JavaScript because Node.js doesn't run TypeScript inside node_modules.
// Without this file, the install would still fail there, at compile-native.mts,
// but with an error that explains nothing.
//
// npm 12 skips the scripts of dependencies unless they are allowed, this one too.
// It also refuses git dependencies by default. With only git allowed, the install
// succeeds, but there is no dist/, so the server can't start.

import path from 'node:path';

if (import.meta.dirname.split(path.sep).includes('node_modules')) {
  console.error(`
Shiny Server can't be installed as an npm package.

- To host apps, use an installer: https://docs.posit.co/shiny-server/#installation
- To work on Shiny Server, clone https://github.com/rstudio/shiny-server and run
  \`npm install\` there.
`);
  process.exit(1);
}
