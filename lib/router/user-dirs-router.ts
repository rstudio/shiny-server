/*
 * user-dirs-router.ts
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

import Q = require('q');
import '../core/qutil';
import userDb = require('../core/user-db');
import regexp_quote = require('../core/re-quote');
import path = require('path');
import url_util = require('../core/url-util');
import _ = require('underscore');
import DirectoryRouter = require('./directory-router');
import type { Request, Response } from '../types';

/**
 * @param runas An optional object representing the run_as object in the config 
 *   file at this location. If not provided, apps will respect the runas setting.
 *   If falsey, it will run as the user to whom the application belongs (as 
 *   determined by the URL).
 **/
class UserDirsRouter {
  $prefix: string;
  $groups: number[];
  $settings: any;
  $runas: any;
  $dirIndex: boolean;
  $rePath: RegExp;

  constructor(prefix: string, groups: number[], settings: any, runas: any, dirIndex: boolean) {
    prefix = prefix.replace(/\/$/m, ''); // strip trailing slash, if any
    this.$prefix = prefix;
    this.$groups = groups || [];
    this.$settings = settings || {};
    this.$runas = runas;
    this.$dirIndex = dirIndex || false;
    this.$rePath = new RegExp(
        '^' + regexp_quote(prefix) + '/([^/]+)(?=/|$)');
  }

  getAppSpec_p(req: Request, res?: Response): Q.Promise<any> {
    var self = this;
    var reqUrl = url_util.parseRequestUrl(req.url);
    var m = this.$rePath.exec(reqUrl.pathname!);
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

    // A missing user or nonmember falls through (null -> 404), exactly as
    // before; operational lookup errors reject.
    return Q(userDb.lookupUser_p(username))
    .then(function(pw) {
      if (!pw)
        return null;

      var membership_p;
      if (self.$groups.length) {
        // Check if user is a member of one of the required groups
        membership_p = Q(userDb.getGroupIds_p(username))
        .then(function(gids) {
          return !!gids && _.intersection(gids, self.$groups).length > 0;
        });
      } else {
        membership_p = Q(true);
      }

      return membership_p.then(function(isMember) {
        if (!isMember)
          return null;

        var dir = path.join(pw.home, 'ShinyApps');
        var logDir = path.join(pw.home, 'ShinyApps', 'log');
        var settings = JSON.parse(JSON.stringify(self.$settings));

        // Tells the code that handles this app later whose permissions apply:
        // the local .shiny_app.conf reader, the error pages' log tail, and the
        // code that creates and deletes the app's logs (see
        // lib/core/user-log.ts).
        settings.readFilesAs = username;

        var dirRouter = new DirectoryRouter(dir, runas, self.$dirIndex, prefix,
          logDir, settings, /^(\/)?log(\/)?/, // Exclude log dir.
          // Everything under ~/ShinyApps is controlled by this user, including
          // symlinks and hard links that can lead anywhere on the system. Root
          // may only read from it what this user could read; see
          // lib/core/read-as-user.ts.
          username);

        return dirRouter.getAppSpec_p(req, res);
      });
    });
  }
}

export = UserDirsRouter;
