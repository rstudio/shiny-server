/*
 * sockjs.ts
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
import pause = require('pause');
import Q = require('q');
import sockjs = require('sockjs');
import { OutOfCapacity as OutOfCapacityError } from '../core/errors';
import _ = require('underscore');
import fsutil = require('../core/fsutil');
import shutdown = require('../core/shutdown');
import render = require('../core/render');
import MultiplexSocket = require('./multiplex');
import RobustSockJS = require('./robust-sockjs');
import errorcode = require("./errorcode");
import url_util = require('../core/url-util');
import pathParams = require("shiny-server-client/common/path-params");
import type { Request, Response, Router } from '../types';
import type { AppSpec } from '../worker/app-spec';
import type SchedulerRegistry = require('../scheduler/scheduler-registry');
import type { TokenIssuer } from './sockjs-token';

// The /t=<token> segment of a SockJS URL, with what precedes it in $1. Only
// matched right after __sockjs__ (and the robust-session segment), where
// shiny-server-client puts it, so a directory named "t=..." is left alone.
var TOKEN_SEGMENT = /(\/__sockjs__(?:\/[no]=\w+)?)\/t=\w+/;

// Every SockJS URL starts with this.
//
// The optional /n=... or /o=... robust-session segment and /t=...
// connection-token segment (shiny-server-client puts them in that order)
// must be NON-capturing groups. SockJS appends its own numbered capture
// groups for the server and session ids to this prefix, and assigns them
// positionally; a capturing group here shifts every one of them over,
// so the server-number segment gets parsed as the session id.
var SOCKJS_PREFIX = '.*/__sockjs__(?:/[no]=\\w+)?(?:/t=\\w+)?';

// <prefix>/<server>/<session>/<transport>, with the session id in $1.
var SESSION_PATH = new RegExp('^' + SOCKJS_PREFIX +
  '/[^/.]+/([^/.]+)/[^/]+/?$');

/**
 * @param tokenIssuer A TokenIssuer (lib/proxy/sockjs-token.ts). Every
 *   physical SockJS connection must carry one of its tokens as the `t=` path
 *   param, or it is closed before it reaches any app.
 * @param reconnectTimeout How long a dropped session can be resumed, in
 *   seconds. If undefined, RobustSockJS uses its default.
 */
export function createServer(router: Router, schedulerRegistry: SchedulerRegistry, heartbeatDelay: number, disconnectDelay: number,
    tokenIssuer: TokenIssuer, reconnectTimeout?: number) {
  if (!heartbeatDelay || heartbeatDelay < 0) {
    logger.warn("Ignoring invalid SockJS heartbeat delay: " + heartbeatDelay);
    heartbeatDelay = 25 * 1000;
  }
  if (!disconnectDelay || disconnectDelay < 0) {
    logger.warn("Ignoring invalid SockJS disconnect delay: " + disconnectDelay);
    disconnectDelay = 5 * 1000;
  }

  // Create a single SockJS server that will serve all applications. We'll use
  // the connection.url to dispatch among the different worker processes'
  // websocket ports. Once a connection is established, we simply pipe IO
  // between the SockJS server connection and the worker websocket connection.
  var sockjsServer = sockjs.createServer({
    // TODO: make URL configurable
    sockjs_url: '../../__assets__/sockjs.min.js',
    prefix: SOCKJS_PREFIX,
    log: function() {},
    heartbeat_delay: heartbeatDelay,
    disconnect_delay: disconnectDelay
  });
  refuseReservedSessionIds(sockjsServer);

  var robust = new RobustSockJS(reconnectTimeout);
  sockjsServer.on('connection', function(conn: any) {
    if (!conn) {
      logger.debug('Falsy SockJS connection detected');
      return;
    }
    // Checked on every physical connection, before robust reconnection can
    // resume an existing session; multiplex channels inherit the result.
    // See lib/proxy/sockjs-token.ts for why this stops cross-site hijacking.
    var dir = conn.url.replace(/\/__sockjs__\/.*$/, '/');
    if (!tokenIssuer.verify(pathParams.extractParams(conn.url).t, dir)) {
      logger.warn('Refusing SockJS connection with a missing, invalid, or ' +
        'expired token, or one fetched for another path: ' +
        redactToken(conn.url) + '. If several Shiny ' +
        'Server instances share a load balancer without sticky sessions, ' +
        'give them all the same sockjs_token_secret_file.');
      conn.close(errorcode.ACCESS_DENIED, "Access denied");
      return;
    }
    // SockJS can replace this URL on later polls, so diagnostics redact it separately.
    conn.url = conn.url.replace(TOKEN_SEGMENT, '$1');
    var robustConn = robust.robustify(conn);
    if (!robustConn){
      return;
    }
    onMultiplexConnect(robustConn);
  });

  function onMultiplexConnect(conn: any){
    var msSocket = new MultiplexSocket(conn);
    msSocket.on('connection', function(mconn) {
      handleMultiplexChannel(mconn, conn.robust, conn.url);
    });
  }

  /**
   * @param conn A MultiplexChannel. Its `url` comes from the client.
   * @param robust Whether the physical connection is robust.
   * @param physicalUrl The URL of the physical SockJS connection the channel
   *   was opened on.
   */
  function handleMultiplexChannel(conn: any, robust: boolean, physicalUrl: string) {
    if (!conn) {
      // We saw conn===null in the wild one time
      logger.debug('Falsy SockJS connection detected');
      return;
    }
    logger.trace('Accepted SockJS connection for ' + redactToken(conn.url));

    // Since getAppSpec_p is asynchronous, we need to pause the connection's
    // data and close events in order to not let data get lost while we wait
    var paused = pause(conn);
    // What app is the client trying to reach?
    router.getAppSpec_p(conn)
    .then(function(appSpec: AppSpec | true | null): any {
      if (!appSpec) {
        logger.error('Websocket 404: ' + redactToken(conn.url));
        return;
      }
      if (appSpec === true) {
        return;  // Request was fully handled
      }
      return routesToSameApp_p(conn, physicalUrl, appSpec)
      .then(function(sameApp: boolean) {
        if (!sameApp) {
          logger.warn('Refusing multiplex channel to ' + redactToken(conn.url) +
            ', which is not the app its connection was opened for');
          conn.close(errorcode.ACCESS_DENIED, "Access denied");
          return;
        }
        if (!appSpec.settings.appDefaults.reconnect && robust) {
          logger.info("Shutting down robust connection for non-reconnect app");
          conn.close(errorcode.ACCESS_DENIED, "Access denied");
          return;
        }
        connectToApp(conn, appSpec);
      });
    })
    .fail(function(err: any) {
      // A router can reject for operational reasons, e.g. a user_dirs account
      // lookup that times out. Without this, .done() rethrows, and lib/main.ts
      // turns the uncaught exception into a shutdown of the whole server.
      logger.error('Error routing SockJS connection for ' +
        redactToken(conn.url) + ': ' + err);
      try {
        conn.close();
      } catch (closeErr: any) {
        logger.error('Failed to close SockJS conn: ' + closeErr.message);
      }
    })
    .fin(function() {
      // Now that event handlers are hooked up to the connection, it's safe
      // to unpause
      paused.resume();
    })
    .done();
  };

  // Whether `channel` reaches the same app as the URL of the physical
  // connection it was opened on. The client chooses each channel's URL, but a
  // fronting proxy only sees the physical one, so without this check a client
  // let through to one path could reach any app on the server. Apps embedded
  // in a page (shiny's subapps, as in R Markdown) are served by the page's own
  // worker, so they pass.
  function routesToSameApp_p(channel: any, physicalUrl: string, appSpec: AppSpec): Q.Promise<boolean> {
    if (channel.url === physicalUrl)
      return Q(true);
    return router.getAppSpec_p(_.extend({}, channel, {url: physicalUrl}))
    .then(function(physicalAppSpec: AppSpec | true | null) {
      return !!physicalAppSpec && physicalAppSpec !== true &&
        physicalAppSpec.getKey() === appSpec.getKey();
    });
  }

  function connectToApp(conn: any, appSpec: AppSpec) {

    // The connection to the worker process.
    var wsClient: any = null;

    // Buffer queue for any events that arrive on the SockJS connection before
    // the worker websocket connection has been established.
    var connEventQueue: {event: string, data: any[]}[] = [];

    // Giving this event listener a name so we can remove it later
    var connDataHandler = function(message: string) {
      connEventQueue.push({event: 'data', data: [message]});
    };

    conn.on('data', connDataHandler);
    conn.on('close', function() {
      if (wsClient) {
        wsClient.close();
      }
    });


    //TODO: clean this up. This should be a part of the promise chain, but
    // when returning an error, it would just crash as an unhandled excptn
    // and never make it into the .fail().
    var wrk: ReturnType<SchedulerRegistry['getWorker']>;
    try{
      // Can't specify the URL that we're requesting, so provide 'ws' to
      // represent that this request is for a web socket.
      wrk = schedulerRegistry.getWorker(appSpec, 'ws');
    }
    catch (err: any){
      if (err instanceof OutOfCapacityError){
        conn.close(errorcode.OUT_OF_CAPACITY, "Out of capacity");
        return;
      }
      throw err;
    }

    // In the common case, a SockJS connection is requested because of an HTTP
    // request to a top-level app page, and that HTTP request incremented the
    // pending connection count (wrk.acquire("pending")) in anticipation of
    // this connection. A pending conn is essentially a reservation for a sock
    // conn; now that the sock conn has arrived, we can/must release the
    // reservation.
    wrk.shiftPendingReleaseTimer();
    wrk.release("pending");

    wrk.acquire("sock");
    conn.on("close", _.once(() => {
      // Must, must, must match up acquire() and release() calls.
      wrk.release('sock');
    }));

    wrk.getAppWorkerHandle_p().then(function(appWorkerHandle) {
      if (conn.readyState >= 2) // closing or closed
        return;

      var wsUrl = 'ws://127.0.0.1/';
      var pathInfo = conn.url.substring(appSpec.prefix.length);

      // Prepend a slash.
      if (!pathInfo.match(/^\//)){
        pathInfo = '/' + pathInfo;
      }

      pathInfo = pathInfo.replace(/\/__sockjs__\/.*/, "/websocket/");
      wsClient = appWorkerHandle.endpoint.createWebSocketClient(pathInfo);

      wsClient.onopen = function(event: any) {
        conn.removeListener('data', connDataHandler);
        conn.on('data', _.bind(wsClient.send, wsClient));

        // If any conn events queued up while we were waiting for the
        // websocket client to connect, emit them now.
        var queuedEvent;
        while ((queuedEvent = connEventQueue.shift())) {
          conn.emit.apply(conn, [queuedEvent.event].concat(queuedEvent.data));
        }
      };

      wsClient.onerror = function(event: any) {
        // TODO: Send error message and stderr to client via websocket; this
        // means we couldn't connect to the websocket
        conn.close();
      };

      wsClient.onmessage = function(event: any) {
        conn.write(event.data);
      };

      wsClient.onclose = function(event: any) {
        // Did the client side already close? If so, then this is a normal
        // close, no need to log anything.
        if (conn.readyState > 1) // closing or closed
          return;

        // Send error message and stderr to client via websocket; this
        // is an unexpected close (i.e. the R process terminated).
        fsutil.safeTail_p(appWorkerHandle.logFilePath, 8192,
          appSpec.settings.readFilesAs, appSpec.runAs as string)
        .fail(function() {
          return '';
        })
        .then(function(consoleLog) {
          if (appSpec.settings.appDefaults.sanitizeErrors) {
            var moreInfo = consoleLog
              ? "\r\n\r\nDiagnostic information is private. Please ask your system admin for " +
              "permission if you need to check the R logs."
              : "";
          } else {
            render.sendClientConsoleMessage(conn, consoleLog);
            var moreInfo = consoleLog
              ? "\r\n\r\nDiagnostic information has been dumped to the JavaScript error console."
              : "";
          }
          var exitMessage = shutdown.shuttingDown ?
              'The server is restarting.\r\n\r\nPlease wait a few moments, then refresh the page.' :
              'The application unexpectedly exited.' + moreInfo;
          render.sendClientAlertMessage(conn, exitMessage);
        })
        .fail(function(err) {
          logger.error('Failed to send client close message: ' + err.message);
        })
        .fin(function() {
          try {
            if (shutdown.shuttingDown) {
              // Tell client not to try to reconnect to old session; but if
              // Shiny wants to automatically start a new session, that's OK.
              conn.close(errorcode.SHUTTING_DOWN, "The server is shutting down");
            } else {
              conn.close(errorcode.APP_EXIT, "The application unexpectedly exited");
            }
          } catch (err: any) {
            logger.error('Failed to close SockJS conn: ' + err.message);
          }
        })
        .done();
      };

    })
    .fail(function(err: any) {
      // TODO: Write error to websocket, or something
      logger.error('Error getting worker: ' + err);
      try {
        conn.close();
      } catch (err: any) {
        logger.error('Failed to close SockJS conn: ' + err.message);
      }
    })
    .done();

  }

  return sockjsServer;
}

/**
 * Makes the server's middleware answer 404 when the SockJS session id is the
 * name of a property every object has, such as "constructor". The sockjs
 * package looks sessions up in a plain object, so it would take that property
 * for a session. sockjs-client never picks such an id.
 *
 * WebSocket upgrades don't need this: sockjs doesn't look those up by id.
 */
function refuseReservedSessionIds(sockjsServer: any) {
  var createMiddleware = sockjsServer.middleware;
  sockjsServer.middleware = function(this: any) {
    var handler = createMiddleware.apply(this, arguments);
    var guarded: any = function(req: Request, res: Response, next: () => void) {
      var m = /\/__sockjs__\//.test(req.url) &&
        SESSION_PATH.exec(url_util.parseRequestUrl(req.url).pathname!);
      if (m && m[1] in Object.prototype) {
        res.writeHead(404, {'Content-Type': 'text/plain; charset=UTF-8'});
        res.end('404 Error: Page not found\n');
        return true;
      }
      return handler(req, res, next);
    };
    guarded.upgrade = handler.upgrade;
    return guarded;
  };
}

/** @param {string} url */
function redactToken(url: string) {
  return url.replace(TOKEN_SEGMENT, '$1/t=...');
}
