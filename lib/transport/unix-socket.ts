/*
 * unix-socket.ts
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

import crypto = require('crypto');
import fs = require('fs');
import net = require('net');
import path = require('path');
import websocket = require('faye-websocket');
import Q = require('q');
import _ = require('underscore');
import fsutil = require('../core/fsutil');
import { BaseEndpoint } from './shared';

export class Transport {
  $socketDir: string | null;

  constructor() {
    this.$socketDir = null;
  }

  setSocketDir(socketDir?: string) {
    if (!socketDir) {
      socketDir = '/var/shiny-server/sockets'
    }

    this.$socketDir = socketDir;
    logger.info('Socket dir: ' + socketDir);
    if (!fsutil.directoryExistsSync(socketDir)) {
      logger.info('Socket dir does not exist, will create it');
      fs.mkdirSync(socketDir, 0o733);
      // Not sure why but mkdirSync's mode parameter doesn't have the desired
      // effect. Do a chmodSync to ensure the perms get set correctly.
      fs.chmodSync(socketDir, 0o733);
    }
  }

  /**
   * Return a random filename to go in $socketDir.
   */
  alloc_p(): Q.Promise<BaseEndpoint> {
    var self = this;

    return Q.nfcall<Buffer>(crypto.randomBytes, 16)
    .then(function(buf) {
      return new Endpoint(self.$socketDir!, buf.toString('hex'));
    }); 
  }
}


class Endpoint extends BaseEndpoint {
  $socketPath: string;
  $sockName: string;

  constructor(socketDir: string, name: string) {
    super();
    this.$socketPath = path.join(socketDir, name + '.sock');
    this.$sockName = name.substring(0, 12);
  }

  // Return true if there is an active listener on the port
  connect_p() {
    var deferred = Q.defer<boolean>();
    var client = net.connect({
      path: this.$socketPath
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
      socketPath: this.$socketPath
    };
  }

  // Return a new websocket.Client instance that's pointed at the target
  createWebSocketClient(path: string, headers: any) {
    return new websocket.Client('ws://127.0.0.1:' + (this as any).$port + path, undefined,
      {
        socketPath: this.$socketPath,
        headers: _.extend(
          {'shiny-shared-secret': this.getSharedSecret()},
          headers || {}
        )
      });
  }

  getAppWorkerPort() {
    return this.$socketPath;
  }

  getLogFileSuffix() {
    return this.$sockName;
  }

  override toString() {
    return "socket " + this.$sockName;
  }

  // differs from toString by capitalization ;)
  ToString() {
    return "Socket " + this.$sockName;
  }

  free() {
  }
}
