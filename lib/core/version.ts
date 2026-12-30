/*
 * version.ts
 *
 * Copyright (C) 2009-13 by RStudio, Inc.
 *
 * This program is licensed to you under the terms of version 3 of the
 * GNU Affero General Public License. This program is distributed WITHOUT
 * ANY EXPRESS OR IMPLIED WARRANTY, INCLUDING THOSE OF NON-INFRINGEMENT,
 * MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. Please refer to the
 * AGPL (http://www.gnu.org/licenses/agpl-3.0.txt) for more details.
 *
 */

// Resolves the Shiny Server version and publishes it as the SHINY_SERVER_VERSION
// global.
//
// This used to live inline in lib/main.ts, which meant the global was only ever
// populated when the server was started from the command line. lib/worker/
// app-worker reads SHINY_SERVER_VERSION when it launches a worker, so anything
// that booted the server in-process (i.e. a test) got `undefined` sent to the
// app. Requiring this module is now what establishes the global, and
// lib/server-init.ts does so on every startup path.

import fs = require('fs');
import paths = require('./paths');

export const serverName = 'Shiny Server';

export function getVersion() {
  if (fs.existsSync(paths.projectFile('VERSION'))) {
    return fs.readFileSync(
      paths.projectFile('VERSION'),
      { encoding: 'ascii' }
    ).trim();
  }
  var packageInfo =
    JSON.parse(fs.readFileSync(paths.projectFile('package.json'), 'utf8'));
  return packageInfo['version'].trim() + '.0';
}

export const version = getVersion();

// Kept as a global because lib/worker/app-worker.ts reads it that way.
global.SHINY_SERVER_VERSION = version;

export const shinyVersionString = `${serverName} v` + version;
export const nodeVersionString = 'Node.js ' + process.version;
export const versionString =
  shinyVersionString + ' (' + nodeVersionString + ')';
