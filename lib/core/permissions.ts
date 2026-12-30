/*
 * permissions.ts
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
import userDb = require('./user-db');
import readAsUser = require('./read-as-user');
import type { AppSpec } from '../worker/app-spec';

/**
 * Return true if the user is root
 */
export function isSuperuser() {
  return process.getuid!() == 0;
}

var processUser: {uid?: number; name?: string} = {};
/**
 * The name of the account this process runs as. Undefined if it has none.
 */
export function getProcessUser() {
  var uid = process.getuid!();
  if (!processUser.name || processUser.uid !== uid) {
    var name: string | undefined;
    try {
      name = userDb.getCurrentUser().name;
    } catch (err: any) {
      // This user ID has no account, as with `docker run --user 12345`.
      logger.debug('No account for user ID ' + uid + ': ' + err.message);
    }
    processUser = {uid: uid, name: name};
  }
  return processUser.name;
}

export function canRunAs(user: string | undefined) {
  if (user === ':PROCESS_USER:') user = getProcessUser();
  return isSuperuser() || user === getProcessUser();
}

/**
 * The account that apps run as, given a `run_as` value: a username, or an
 * array of them. Skips special names, such as ':HOME_USER:', that no router
 * has replaced. Undefined if there is no other.
 */
export function pickRunAs(runAs: AppSpec['runAs']) {
  return ([] as any[]).concat(runAs).find(function(user) {
    return typeof user === 'string' && !/^:.*:$/.test(user);
  });
}

/**
 * The user whose permissions decide which files are served from a site_dir or
 * app_dir with this `run_as` value (see lib/core/read-as-user.ts).
 *
 * Whoever can put files there may not be root: a publisher, or an app itself.
 * They can already run code as `run_as`, so letting them serve what that
 * account can read gives them nothing new. What only root can read would.
 *
 * Undefined if the server should just read them itself: it isn't root, so it
 * is `run_as` already; or this isn't Linux, where only development happens.
 */
export function readFilesAs(runAs: AppSpec['runAs']) {
  if (!isSuperuser() || !readAsUser.kernelCheckAvailable())
    return undefined;
  // Without a usable name, keep the special one. There is no such user, so
  // nothing is served.
  return pickRunAs(runAs) || String(runAs);
}
