/*
 * router.ts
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
import assert = require('assert');
import fs = require('fs');
import path = require('path');
import url_util = require('../core/url-util');
import Q = require('q');
import _ = require('underscore');
import fsutil = require('../core/fsutil');
import readAsUser = require('../core/read-as-user');
import qutil = require('../core/qutil');
import { AppSpec } from '../worker/app-spec';
import regexp_quote = require('../core/re-quote');
import render = require('../core/render');
import type { Request, Response, Router } from '../types';

export class NullRouter {
  getAppSpec_p(req: Request, res?: Response) {
    return Q.resolve(null);
  }
}

export class DummyRouter {
  appSpec: AppSpec;

  constructor(appDir: string, runAs: string) {
    this.appSpec = new AppSpec(appDir, runAs, '', null as any, {} as any);
  }

  /**
   * Possible input values:
   * - In the case of normal HTTP request, req is a ServerRequest and res is a
   *   ServerResponse
   * - In the case of a SockJS request, req is a SockJS connection object and
   *   res is undefined
   *
   * Possible return values:
   * - An AppSpec object means to launch/reuse the specified app and proxy the
   *   request to it
   * - true means we already fully responded to the request, no other action is
   *   necessary (such as performing a redirect, for example)
   * - Falsy values means this router doesn't know how to handle this
   *   particular request
   */
  getAppSpec_p(req: Request, res?: Response) {
    return Q.resolve(this.appSpec);
  }
}


/**
 * A router that wraps another router, where the latter can be replaced at any
 * time.
 */
export class IndirectRouter {
  $router: Router;

  constructor(router: Router) {
    this.$router = router;
  }

  getAppSpec_p(req: Request, res?: Response) {
    return this.$router.getAppSpec_p(req, res);
  }
  setRouter(router: Router) {
    this.$router = router;
  }
}


// Router that annotates the AppSpec with $APPDIR/restart.txt timestamp,
// if the file exists. This makes it possible for app developers and
// admins to use "touch restart.txt" to force an app to start a fresh
// instance on subsequent loads.
export class RestartRouter {
  $router: Router;

  constructor(router: Router) {
    this.$router = router;
  }

  getAppSpec_p(req: Request, res?: Response) {
    return this.$router.getAppSpec_p(req, res)
    .then(function(appSpec: AppSpec) {
      if (appSpec && typeof(appSpec) === 'object') {
        var restartPath = path.join(appSpec.appDir, 'restart.txt');
        return fsutil.safeStat_p(restartPath)
        .then(
          function(stat) {
            if (stat)
              appSpec.settings.restart = stat.mtime.getTime();
            return appSpec;
          },
          function(err) {
            logger.error('Error checking restart.txt: ' + err.message);
            return appSpec;
          }
        );
      } else {
        return appSpec;
      }
    });
  }
}


export function getFirstAppSpec_p(routers: Router[], req: Request, res?: Response) {
  return qutil.forEachPromise_p(
    routers,
    function(router: Router) {
      return router.getAppSpec_p(req, res);
    },
    function(appSpec: AppSpec) {
      return !!appSpec;
    },
    null
  );
}


/**
 * A router that takes a router and a prefix. For each request, if the
 * request matches the prefix, then the request is delegated to the
 * underlying router; otherwise, null is returned.
 */
export class PrefixFilterRouter {
  $router: Router;
  $rePath: RegExp;
  $_prefix: string;

  constructor(router: Router, prefix: string) {
    this.$router = router;

    prefix = prefix.replace(/\/$/m, ''); // strip trailing slash, if any
    this.$rePath = new RegExp('^' + regexp_quote(prefix) + '(?=/|$)');
    this.$_prefix = prefix;
  }

  getAppSpec_p(req: Request, res?: Response): Q.Promise<any> {
    var reqUrl = url_util.parseRequestUrl(req.url);
    var pathname = reqUrl.pathname;
    var m = this.$rePath.exec(pathname!);
    if (!m)
      return Q.resolve(null);
    else
      return this.$router.getAppSpec_p(req, res) as Q.Promise<any>;
  }
}


/**
 * A router that takes a list of routers, and for each request, tries each
 * router in order until one of them returns a truthy value.
 *
 * @param {Router[]} routers - Array of routers or getAppSpec functions.
 *   You can also include falsy values, which will be ignored.
 */
export class CompositeRouter {
  $routers: Router[];

  constructor(routers: any[]) {
    this.$routers = _.compact(_.map(routers, function(router) {
      if (typeof router === 'function')
        return {
          getAppSpec_p: function(req: Request, res?: Response) {
            assert(req);
            return Q.resolve(router(req, res));
          }
        };
      else
        return router;
    }));
  }

  getAppSpec_p(req: Request, res?: Response) {
    return getFirstAppSpec_p(this.$routers, req, res);
  }
}

/**
 * Combines any number of routers into a single router that will try them all
 * in order until one of them returns a truthy value.
 *
 * @param {...Router} routers - Any number of routers or getAppSpec functions.
 *   You can also pass falsy values, which will be ignored.
 */
export function join(...routers: any[]) {
  return new CompositeRouter(routers);
}

/**
 * @param {String} [readFilesAs] If given, serve only files that this user can
 *   read. See permissions.readFilesAs.
 */
export class SingleAppRouter {
  $rePath: RegExp;
  $appdir: string;
  $runas: any;
  $prefix: string;
  $logDir: string;
  $settings: any;
  $readFilesAs?: string;

  constructor(appdir: string, runas: any, prefix: string, logDir: string, settings?: any, readFilesAs?: string) {
    prefix = prefix.replace(/\/$/m, ''); // strip trailing slash, if any
    settings = settings || {};
    this.$rePath = new RegExp('^' + regexp_quote(prefix) + '(?:(/)|$)');
    
    this.$appdir = appdir;
    this.$runas = runas;
    this.$prefix = prefix + '/';
    this.$logDir = logDir;
    this.$settings = settings;
    this.$readFilesAs = readFilesAs;
  }

  getAppSpec_p(req: Request, res?: Response): Q.Promise<any> {
    var self = this;

    var reqUrl = url_util.parseRequestUrl(req.url);
    var m = self.$rePath.exec(reqUrl.pathname!);
    if (!m)
      return Q.resolve(null);

    if (!m[1]) {
      if (res) {
        res.writeHead(301, {
          'Location': reqUrl.pathname + '/' + (reqUrl.search || '')
        });
        res.end();
        return Q.resolve(true);
      } else {
        // SockJS case, this is not expected
        return Q.resolve(null);
      }
    }

    // Creates a /shallow/ copy of the settings object. So we can independently
    // mutate top-level properties (but not nested objects) without affecting 
    // the class variable.
    var settings = _.clone(self.$settings);

    // Create a local appSpec that we can modify.
    var appSpec = new AppSpec(self.$appdir, self.$runas, self.$prefix, 
      self.$logDir, settings);

    return Q.nfcall<string[]>(fs.readdir, appSpec.appDir)
    .then(function(files){ 
      var app = _.find(files, function(entry) {
        return /^server\.r$/i.test(entry);
      });

      var singleApp = _.find(files, function(entry) {
        return /^app\.r$/i.test(entry);
      });
      var rmd = _.find(files, function(entry) {
        return /\.[rq]md$/i.test(entry);
      });
      var pyApp = _.find(files, function(entry) {
        return /^app\.py$/.test(entry);
      });
      var indexRmd = _.find(files, function(entry) {
        if (/^index\.[rq]md$/i.test(entry)){
          return true;
        }
        return false;
      });
      var indexHtm = _.find(files, function(entry) {
        if (/index\.htm(l)?$/i.test(entry)){
          return true;
        }
        return false;
      });

      var indexType  = indexRmd ? 'rmd' : indexHtm ? 'html' : null;
      var indexPath = indexRmd || indexHtm;

      if (app || singleApp){
        appSpec.settings.mode = 'shiny';
      // Before documents: Quarto makes an app.py from a .qmd with Python code.
      // Keep the order in sync with DirectoryRouter's $findShinyDir_p.
      } else if (pyApp){
        appSpec.settings.mode = 'shiny-python';
      } else if(rmd){
        appSpec.settings.mode = 'rmd';
        if (indexType === 'html' && self.$prefix === req.url){
          logger.debug("Serving index.html in lieu of index.Rmd.");
          // This implies that we did not have an index.Rmd (in which case
          // we would just run the app normally), but that we DO have an 
          // index.html file. We want to make an exception to our general flow
          // and, if the base URL is requested, serve this index.html file as
          // rmarkdown would just return a 404.
          var indexFile = path.join(appSpec.appDir, indexPath!);
          (self.$readFilesAs ?
            readAsUser.readFileAsUsername(self.$readFilesAs, indexFile) :
            fs.promises.readFile(indexFile))
          .then(function(content){
            res!.writeHead(200, { 'Content-Type': 'text/html' });
            res!.end(content, 'utf-8');
          }, function(err){
            logger.warn("Attempting to serve an index.html file for an Rmd directory, but unable to read file: " + 
              err.message);
            render.sendPage(res!, 500, 'Error Reading Index', {
              template: 'error-500',
              templateDir: appSpec.settings.templateDir
            });
          })
          .catch(function(err) {
            logger.error('Error serving ' + indexFile + ': ' + err.message);
          });
          return true;
        }
      } else{
        // No app found.
      }

      return appSpec;
    });
  }
}


export class RedirectRouter {
  $rePath: RegExp;
  $url: string;
  $statusCode: number;

  constructor(prefix: string, url: string, statusCode: number, exact?: boolean) {
    prefix = prefix.replace(/\/$/m, '');
    if (exact)
      this.$rePath = new RegExp('^' + regexp_quote(prefix) + '/?$');
    else
      this.$rePath = new RegExp('^' + regexp_quote(prefix) + '(?:/|$)');
    this.$url = url;
    this.$statusCode = statusCode;
  }

  getAppSpec_p(req: Request, res?: Response) {
    return qutil.wrap(() => this.$redirect(req, res))();
  }

  $redirect(req: Request, res?: Response) {
    if (!res)
      return null;

    var reqUrl = url_util.parseRequestUrl(req.url);
    if (!this.$rePath.test(reqUrl.pathname!))
      return null;

    res.writeHead(this.$statusCode, {
      Location: this.$url
    });
    res.end();
    return true;
  }
}
