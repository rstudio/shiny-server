/*
 * permissions.js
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
var userDb = require('./user-db');
var readAsUser = require('./read-as-user');

exports.isSuperuser = isSuperuser;
/**
 * Return true if the user is root
 */
function isSuperuser() {
  return process.getuid() == 0;
}

var processUser = {};
exports.getProcessUser = getProcessUser;
/**
 * The name of the account this process runs as. Undefined if it has none.
 */
function getProcessUser() {
  var uid = process.getuid();
  if (!processUser.name || processUser.uid !== uid) {
    var name;
    try {
      name = userDb.getCurrentUser().name;
    } catch (err) {
      // This user ID has no account, as with `docker run --user 12345`.
      logger.debug('No account for user ID ' + uid + ': ' + err.message);
    }
    processUser = {uid: uid, name: name};
  }
  return processUser.name;
}

exports.canRunAs = canRunAs;
function canRunAs(user) {
  if (user === ':PROCESS_USER:') user = getProcessUser();
  return isSuperuser() || user === getProcessUser();
}

exports.pickRunAs = pickRunAs;
/**
 * The account that apps run as, given a `run_as` value: a username, or an
 * array of them. Skips special names, such as ':HOME_USER:', that no router
 * has replaced. Undefined if there is no other.
 */
function pickRunAs(runAs) {
  return [].concat(runAs).find(function(user) {
    return typeof user === 'string' && !/^:.*:$/.test(user);
  });
}

exports.readFilesAs = readFilesAs;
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
function readFilesAs(runAs) {
  if (!isSuperuser() || !readAsUser.kernelCheckAvailable())
    return undefined;
  // Without a usable name, keep the special one. There is no such user, so
  // nothing is served.
  return pickRunAs(runAs) || String(runAs);
}
