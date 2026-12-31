/*
 * http.ts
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
import http_proxy = require('http-proxy-3');
import qs = require('qs');
import _ = require('underscore');
import { OutOfCapacity as OutOfCapacityError } from '../core/errors';
import fsutil = require('../core/fsutil');
import render = require('../core/render');
import { crashOnFailure, ignoreFailure } from '../core/promises';
import url_util = require('../core/url-util');
import type { AppSpec } from '../worker/app-spec';
import type AppWorkerHandle = require('../worker/app-worker-handle');
import type SchedulerRegistry = require('../scheduler/scheduler-registry');
import type { Request, Response, Router } from '../types';

var error404 = render.error404;
var errorAppOverloaded = render.errorAppOverloaded;

// Send a 500 error response
function error500(req: Request, res: Response, errorText: string, detail: any, templateDir: string | undefined,
    consoleLogFile?: string, appSpec?: AppSpec) {
  crashOnFailure(sendError500_p(res, errorText, detail, templateDir, consoleLogFile, appSpec));
}

async function sendError500_p(res: Response, errorText: string, detail: any, templateDir: string | undefined,
    consoleLogFile?: string, appSpec?: AppSpec) {
  try {
    // Never rejects; resolves to '' if there is nothing to show.
    const consoleLog = await fsutil.safeTail_p(consoleLogFile, 8192,
      appSpec ? appSpec.settings.readFilesAs : undefined,
      appSpec ? appSpec.runAs as string : undefined);
    render.sendPage(res, 500, 'An error has occurred', {
      template: 'error-500',
      templateDir: templateDir,
      vars: {
        message: errorText,
        detail: detail,
        console: (appSpec && appSpec.settings.appDefaults.sanitizeErrors) ? null : consoleLog
      }
    });
  } catch (err: any) {
    logger.error('Failed to render error 500 page: ' + err.message);
    if (!res.headersSent)
      res.statusCode = 500;
  } finally {
    try {
      res.end();
    } catch(err) {
      logger.error('Error while cleaning up response: ' + err);
    }
  }
}

// All the http_proxy events we know about. They have a frustrating habit of
// changing these around.
export const knownEvents = ['open', 'close', 'proxyReq', 'proxyRes',
  'start', 'end', 'error',
  // Known, but undocumented
  'econnreset',
  // Undocumented and unknown
  'proxyReqWs'
];

/** A handle that has the HTTP proxy to its worker, once there was a request. */
type ProxiedHandle = AppWorkerHandle & {
  proxy?: any;
};

/**
 * ShinyProxy combines HTTP and websocket proxying duties, and manages these
 * for not one but many back-end HTTP/websocket servers (one for each running
 * application worker process).
 *
 * @param {SchedulerRegistry} schedulerRegistry - Implementation of a scheduler
 *   registry, which launches and manages scheduler processes in response to
 *   AppSpec requests.
 * @param {Router} router - Implementation of a router, which is capable
 *   of mapping a URL to an AppSpec.
 */
export class ShinyProxy {
  httpListener: (req: Request, res: Response) => void;

  constructor(router: Router, schedulerRegistry: SchedulerRegistry) {
    // The HTTP server for our proxy. For each request that comes in:
    // - Is it a SockJS request? If so, SockJS handlers deal with it before we
    //   ever get to our server function.
    // - Ask the router to figure out what application the request should be
    //   directed to. (If no application matches, respond with error 404.)
    // - Ask the worker registry for an AppWorkerHandle for the given AppSpec.
    //   An AppWorkerHandle represents a handle to a specific R process. (If
    //   error, respond with error 500.)
    // - If the AppWorkerHandle has no proxy field, create it.
    // - Proxy the request.
    this.httpListener = function(req: Request, res: Response) {

      // Pause the request so we don't miss any events before we
      // asynchronously hook things up.
      req.pause();
      
      crashOnFailure(handleRequest_p(req, res));
    };

    async function handleRequest_p(req: Request, res: Response) {
      try {
        // Figure out what application this URL belongs to, who it should run as,
        // where the log file goes, etc.
        const appSpec: AppSpec | true | null = await router.getAppSpec_p(req, res);

        if (!req.socket.writable) {
          logger.debug("Socket closed, httpListener aborting");
          return;
        }
        if (appSpec === true) {
          // Router fully handled the request
          return;
        }
        if (!appSpec) {
          error404(req, res, req.templateDir);
          return;
        }

        var worker = qs.parse(req._parsedUrl.query).w as string | undefined;

        if (worker){
          logger.trace("Using worker #" + JSON.stringify(worker));
        }

        if (req.url.indexOf(appSpec.prefix) != 0) {
          logger.error('Bad router returned invalid prefix: "' + appSpec.prefix + '" for URL "' + req.url + '"');
          error404(req, res, appSpec.settings.templateDir);
          return;
        }

        req.url = req.url.substring(appSpec.prefix.length);
        if (req.url.indexOf('/') != 0)
          req.url = '/' + req.url;
        // TODO: Also strip path members

        // Extract the non-param portion of the URL
        const pathname = req.url.match(/([^\?]+)(\?.*)?/)![1];
        const isAppPage = !worker && url_util.isAppPagePath(pathname);

        var wrk: ReturnType<SchedulerRegistry['getWorker']>;
        try{
          // Launch a new, or reuse an existing, R process for this app.
          wrk = schedulerRegistry.getWorker(appSpec, pathname, worker);
        }
        catch(err){
          if (err instanceof OutOfCapacityError){
            logger.trace("Out of capacity, serving 503 for request '" + req.url + "'");
            errorAppOverloaded(req, res, appSpec.settings.templateDir);
            return;
          }
          throw err;
        }

        // Ensures that the worker process will not be reaped while we use it.
        wrk.acquire("http");
        if (isAppPage) {
          wrk.acquire("pending");
        }

        const cleanup = _.once(function() {
          wrk.release("http");
          if (isAppPage) {
            if (!res.proxySuccess) {
              // The app page request didn't succeed. There won't be a session
              // starting soon as a result of this HTTP request/response.
              wrk.release("pending");
            } else {
              // We should reasonably expect a session to be starting soon.
              // Start a timer in case the session doesn't arrive.
              wrk.pushPendingReleaseTimer(45 * 1000);
            }
          }
        });
        res.on("finish", cleanup);
        res.on("close", cleanup);

        crashOnFailure(sendToWorker_p(req, res, appSpec, wrk));
      } catch (err: any) {
        logger.error(err);
        error500(req, res, 'Invalid application configuration.', err.message,
          req.templateDir);
      }
    }

    async function sendToWorker_p(req: Request, res: Response, appSpec: AppSpec,
        wrk: ReturnType<SchedulerRegistry['getWorker']>) {
      try {
        const appWorkerHandle: ProxiedHandle = await wrk.getAppWorkerHandle_p();
        if (!req.socket.writable) {
          logger.debug("Socket closed, ignoring appWorkerHandle and returning");
          return;
        }

        if (!appWorkerHandle.proxy) {
          // Cache an HTTP proxy right on the appWorkerHandle.
          appWorkerHandle.proxy = createHttpProxy(appWorkerHandle);
          ignoreFailure(appWorkerHandle.exitPromise.finally(function() {
            appWorkerHandle.proxy.close();
            logger.trace(appWorkerHandle.endpoint.ToString() + ' proxy closed');
          }));
        }
        
        // We add this listener before trying to proxy, so it will be handled 
        // first, meaning we won't yet have nulled out the req object.
        req.on('error', function(err: any) {
          logger.error('Error during proxy: ' + err.message);
          error500(req, res, 'An error occurred while transferring data from the application.',
              err.message, appSpec.settings.templateDir, appWorkerHandle.logFilePath, appSpec);
        });

        logger.trace('Proxying request: ' + req.url);
        req.headers['shiny-shared-secret'] = appWorkerHandle.endpoint.getSharedSecret();
        // Remember that we will null out req and res in the proxy, so be careful
        // trying to subscribe to events on them after we've started this proxy.
        appWorkerHandle.proxy.web(req, res);
        req.resume();
      } catch (err: any) {
        logger.info('Error getting worker: ' + err);
        if (err.code === 'ENOTFOUND') {
          try {
            error404(req, res, appSpec.settings.templateDir);
          } catch (err: any) {
            // A mistake in a custom template, for example.
            logger.error('Failed to render error 404 page: ' + err.message);
            if (!res.headersSent)
              res.statusCode = 404;
            res.end();
          }
        } else {
          error500(req, res, 'The application failed to start.', err.message,
              appSpec.settings.templateDir, err.consoleLogFile, appSpec);
        }
      }
    }

    // Create an HTTP proxy object for the given socket; we need one of these per
    // active socket. node-http-proxy has a RoutingProxy that provides a more
    // suitable interface (you can specify a different target for each call to
    // proxyRequest) but the implementation caches every proxy it creates
    // forever, so that's much worse than just doing it ourselves.
    function createHttpProxy(appWorkerHandle: AppWorkerHandle) {

      // `any`: the types don't know the events, or a target with a socketPath.
      var proxy: any = http_proxy.createProxyServer({
        target: appWorkerHandle.endpoint.getHttpProxyTarget() as any
      });

      // Intercept http_proxy events, for debugging/warning purposes.
      var origEmit = proxy.emit;
      proxy.emit = function(this: any, type: any) {
        logger.trace("http_proxy event: " + type);
        if (!knownEvents.includes(type)) {
          logger.warn("Unexpected http_proxy event: " + type);
        }
        origEmit.apply(this, arguments);
      };

      // proxy.on('proxyReq', function(proxyReq, req, res, options) {
      // });
      proxy.on('proxyRes', function(proxyRes: any, req: Request, res: Response) {
        res.proxySuccess = proxyRes.statusCode && proxyRes.statusCode >= 200 && proxyRes.statusCode < 300;
        // Protect against clickjacking
        var frameOptions = appWorkerHandle.appSpec.settings.appDefaults.frameOptions;
        if (frameOptions) {
          res.setHeader("x-frame-options", frameOptions);
        }
      });

      proxy.on('error', function(err: any, req: Request, res: Response) {
        // This happens when an error occurs during request proxying, for example
        // if the upstream server drops the connection.
        error500(req, res, 'The application exited unexpectedly.', err.message,
            req.templateDir, appWorkerHandle.logFilePath, appWorkerHandle.appSpec);
      });
      // econnreset happens if the browser-to-proxy request is disconnected.
      // One easy way to trigger this, as of this writing, is to have an app.R
      // that has a Sys.sleep(120) in ui.R. This will cause the socket timeout
      // of 45sec (by default) to be exceeded.
      //
      // proxy.on('econnreset', function(err, req, res) {
      // });

      // proxy.on('end', function(req, res) {
      // });
      return proxy;
    }
  }
}
