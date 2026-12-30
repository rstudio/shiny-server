/*
 * squash-run-as-router.ts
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

/**
 * Squash the runas array down to a single, non-special username, or undefined 
 * if it doesn't find any acceptable users.
 *
 * Any username that matches /^:.*:$/ will be treated as a special username.
 * Internal routers may replace such special usernames as they see fit. This
 * router will be the outer-most and will condense the array of runAs users 
 * down to a single user. Any username that is not a string will not be
 * considered as a candidate.
 **/

import _ = require('underscore');
import permissions = require('../core/permissions');
import type { Request, Response, Router } from '../types';
import type { AppSpec } from '../worker/app-spec';

class SquashRouter {
  $router: Router;

  constructor(router: Router) {
    this.$router = router;
  }

  getAppSpec_p(req: Request, res?: Response) {
    return this.$router.getAppSpec_p(req, res)
    .then(function(appSpec: AppSpec) {
      if (appSpec && typeof(appSpec) === 'object' && 
          appSpec.runAs && _.isArray(appSpec.runAs)) {
        appSpec.runAs = permissions.pickRunAs(appSpec.runAs);
      }

      return appSpec;      
    });
  }
}

export = SquashRouter;
