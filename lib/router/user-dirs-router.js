/*
 * user-dirs-router.js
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

var Q = require('q');
var qutil = require('../core/qutil');
var posix = require('../../build/Release/posix');
var AppSpec = require('../worker/app-spec');
var regexp_quote = require('../core/re-quote');
var fs = require('fs');
var path = require('path');
var url_util = require('../core/url-util');
var _ = require('underscore');
var DirectoryRouter = require('./directory-router');

module.exports = UserDirsRouter;
/**
 * @param runas An optional object representing the run_as object in the config 
 *   file at this location. If not provided, apps will respect the runas setting.
 *   If falsey, it will run as the user to whom the application belongs (as 
 *   determined by the URL).
 **/
function UserDirsRouter(prefix, groups, settings, runas, dirIndex) {
  prefix = prefix.replace(/\/$/m, ''); // strip trailing slash, if any
  this.$prefix = prefix;
  this.$groups = groups || [];
  this.$settings = settings || {};
  this.$runas = runas;
  this.$dirIndex = dirIndex || false;
  this.$rePath = new RegExp(
      '^' + regexp_quote(prefix) + '/([^/]+)(?=/|$)');
}

(function() {
  this.getAppSpec_p = function(req, res) {
    var reqUrl = url_util.parseRequestUrl(req.url);
    var m = this.$rePath.exec(reqUrl.pathname);
    if (!m)
      return Q(null);

    var prefix = m[0];
    
    var username = m[1];
    var runas = _.clone(this.$runas);
    if (!runas){
      // In user_apps mode, we don't pass in a run_as. Expected that we'd use
      // the username.
      runas = username;
    } else{
      var homeIndex;
      // Replace any instance of ':HOME_USER:' with the username from the URL.
      while ((homeIndex = _.indexOf(runas, ':HOME_USER:')) >= 0){    
        runas[homeIndex] = username;
      }
    }

    var pw = posix.getpwnam(username);
    if (!pw)
      return Q(null);

    if (this.$groups.length) {
      // Check if user is a member of one of the required groups
      if (!_.intersection(posix.getgrouplist(username), this.$groups).length)
        return Q(null);
    }

    var dir = path.join(pw.home, 'ShinyApps');
    var logDir = path.join(pw.home, 'ShinyApps', 'log');
    var settings = JSON.parse(JSON.stringify(this.$settings));

    // Tells the code that handles this app later whose permissions apply: the
    // local .shiny_app.conf reader, the error pages' log tail, and the code
    // that creates and deletes the app's logs (see lib/core/user-log.ts).
    settings.readFilesAs = username;

    var dirRouter = new DirectoryRouter(dir, runas, this.$dirIndex, prefix, 
      logDir, settings, /^(\/)?log(\/)?/, // Exclude log dir.
      // Everything under ~/ShinyApps is controlled by this user, including
      // symlinks and hard links that can lead anywhere on the system. Root
      // may only read from it what this user could read; see
      // lib/core/read-as-user.ts.
      username);

    return dirRouter.getAppSpec_p(req, res);
  };
}).call(UserDirsRouter.prototype);
