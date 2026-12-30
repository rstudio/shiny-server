/*
 * tcp.ts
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

import net = require('net');
import websocket = require('faye-websocket');
import _ = require('underscore');
import { BaseEndpoint } from './shared';

export class Transport {
  setSocketDir(path?: string) {
    // TCP transport doesn't use socket dir
  }

  /**
   * Return a port number that we believe to be unused. When finished, call
   * freePort to make the port available again.
   *
   * (Actually this implementation lets the OS pick a random port, and then
   * checks if the port is in use. If so, it retries. It's not actually
   * necessary to use freePort with this implementation but it seems like
   * a good idea to keep that discipline in case we later need to switch
   * to a preallocated list of ports for some reason.)
   */
  alloc_p(tries = 0): Promise<BaseEndpoint> {
    var self = this;
    var deferred = Promise.withResolvers<BaseEndpoint>();

    try {
      var server = net.createServer(function(conn) {conn.destroy();});
      server.on('error', function(e: NodeJS.ErrnoException) {
        
        try {
          server.close();
        } catch (closeErr) {
        }

        try {
          if (e.code == 'EADDRINUSE') {
            logger.info('Could not bind port: ' + e.message);
            if (tries == 5) {
              logger.error('Giving up on binding port after 5 tries');
              deferred.reject(new Error("Couldn't find a free port"));
            } else {
              deferred.resolve(self.alloc_p(tries+1));
            }
          } else {
            deferred.reject(e);
          }
        } catch (err) {
          deferred.reject(err);
        }
      });
      server.listen(0, '127.0.0.1', function() {
        var port = (server.address() as net.AddressInfo).port;
        server.close();
        deferred.resolve(new Endpoint(port));
      });
    } catch (ex) {
      deferred.reject(ex);
    }


    return deferred.promise;
  }
}


class Endpoint extends BaseEndpoint {
  $port: number;

  constructor(port: number) {
    super();
    this.$port = port;
  }

  // Return true if there is an active listener on the port
  connect_p() {
    var deferred = Promise.withResolvers<boolean>();
    var client = net.connect({
      host: '127.0.0.1',
      port: this.$port
    });
    client.on('connect', function() {
      deferred.resolve(true);
      client.destroy();
    });
    client.on('error', function() {
      deferred.resolve(false);
      client.destroy();
    });
    return deferred.promise;
  }

  // Get the object that can be used as the "target" option for an http-proxy
  getHttpProxyTarget() {
    return {
      host: '127.0.0.1',
      port: this.$port
    };
  }

  // Return a new websocket.Client instance that's pointed at the target
  createWebSocketClient(path: string, headers: any) {
    return new websocket.Client('ws://127.0.0.1:' + this.$port + path, undefined,
      {
        headers: _.extend(
          {'shiny-shared-secret': this.getSharedSecret()},
          headers || {}
        ),
        // This controls the maximum frame length we will accept from the
        // R process (to be relayed to the client). 0x1fffffe8 is the
        // longest we can make it without crashing the Node process by
        // exceeding the maximum length for a string. It's possible large
        // messages could be used to starve the server of memory, but in
        // this case the malicious party would have to be the app author,
        // who would have easier ways of causing out-of-memory situations.
        //
        // Note that the maximum length of object we will accept from the
        // client remains the default of ~64MB; increasing (or making a
        // configurable option of) that limit would have to happen in the
        // sockjs.createServer() call in this file, by passing an option
        // faye_server_options: { maxLength: xxxx }.
        maxLength: 0x1fffffe8
      }
    );
  }

  getAppWorkerPort() {
    return this.$port + '';
  }

  getLogFileSuffix() {
    return this.getAppWorkerPort();
  }

  override toString() {
    return "port " + this.$port;
  }

  // differs from toString by capitalization ;)
  ToString() {
    return "Port " + this.$port;
  }

  free() {
  }
}
