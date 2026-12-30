/*
 * test/integration/sockjs-null-connection.ts
 *
 * Copyright (C) 2026 by Posit Software, PBC
 *
 * This program is licensed to you under the terms of version 3 of the
 * GNU Affero General Public License. This program is distributed WITHOUT
 * ANY EXPRESS OR IMPLIED WARRANTY, INCLUDING THOSE OF NON-INFRINGEMENT,
 * MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. Please refer to the
 * AGPL (http://www.gnu.org/licenses/agpl-3.0.txt) for more details.
 *
 */

// The sockjs package announces a new session on the next tick. If the
// WebSocket closes before then, which happens when a close frame arrives in
// the same packet as the handshake, the announced connection is null.

var assert = require('assert');
var net = require('net');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');

// A masked, empty-reason close frame with code 1000.
var CLOSE_FRAME = Buffer.from([0x88, 0x82, 0, 0, 0, 0, 0x03, 0xe8]);

describe('a SockJS WebSocket closed during its handshake', function() {
  var server;

  before(function() {
    return testServer.start_p(testConfig.siteDirConfig(), {
      files: {'site/myapp/app.R': '# not actually run\n'}
    })
    .then(function(s) { server = s; });
  });

  after(function() {
    return server ? server.stop_p() : null;
  });

  it('is ignored, and the server keeps answering', async function() {
    var errors = [];
    var originalListeners = process.listeners('uncaughtException');
    process.removeAllListeners('uncaughtException');
    process.on('uncaughtException', function(err) { errors.push(err); });
    try {
      await new Promise(function(resolve, reject) {
        var socket = net.connect(server.port, '127.0.0.1', function() {
          socket.write(Buffer.concat([Buffer.from([
            'GET /myapp/__sockjs__/000/abc/websocket HTTP/1.1',
            'Host: 127.0.0.1',
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Version: 13',
            'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
            '', ''
          ].join('\r\n')), CLOSE_FRAME]));
        });
        socket.resume();
        socket.on('close', resolve);
        socket.on('error', reject);
      });
      var response = await server.get_p('/no-such-file');
      assert.strictEqual(response.status, 404);
    } finally {
      process.removeAllListeners('uncaughtException');
      originalListeners.forEach(function(listener) {
        process.on('uncaughtException', listener);
      });
    }
    assert.deepStrictEqual(errors.map(String), []);
  });
});
