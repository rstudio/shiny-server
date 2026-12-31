/*
 * test/integration/reconnect-timeout.ts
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

// reconnect_timeout in a running server: how long it keeps the session of a
// browser that lost its connection, and what it does with a bad value.

var assert = require('assert');
var WebSocket = require('faye-websocket');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');
var sockjsClient = require('../support/sockjs-client.ts');
var errorcode = require('../../dist/proxy/errorcode');

describe('reconnect_timeout', function() {
  this.timeout(10000);

  var server, session, workerSocketClosed_p;

  afterEach(function() {
    if (session) session.close();
    var s = server;
    server = session = null;
    return s && s.stop_p();
  });

  /** Starts a server with an app whose worker echoes every message. */
  function start_p(configOpts) {
    return Promise.resolve(testServer.start_p(testConfig.siteDirConfig(configOpts), {
      files: {
        'site/myapp/server.R': '# not actually run\n',
        'site/myapp/ui.R': '# not actually run\n'
      },
      worker: {
        onUpgrade: function(req, socket, head) {
          var ws = new WebSocket(req, socket, head);
          workerSocketClosed_p = new Promise(function(resolve) {
            ws.on('close', resolve);
          });
          ws.on('message', function(event) { ws.send('echo:' + event.data); });
        }
      }
    })).then(function(s) { server = s; });
  }

  /** Resolves to how long the app's session outlives now, in ms. */
  function sessionEnds_p() {
    var droppedAt = Date.now();
    return Promise.race([workerSocketClosed_p, new Promise(function(_, reject) {
      setTimeout(function() {
        reject(new Error('the session was still open after 5 seconds'));
      }, 5000).unref();
    })]).then(function() { return Date.now() - droppedAt; });
  }

  function sockConn() {
    return server.workerEntries()[0].data.sockConn;
  }

  it('ends a dropped session when the window is over, and frees its place', function() {
    return start_p({preamble: 'reconnect_timeout 1;'}).then(function() {
      session = new sockjsClient.RobustSession(server.port, '/myapp/');
      return session.connect_p();
    }).then(function() {
      session.send('0|o|');
      session.send('0|m|one');
      return session.next_p();
    }).then(function() {
      session.transport.close();
      return session.transport.closed_p;
    }).then(function() {
      assert.strictEqual(sockConn(), 1,
        'the session should count toward the limit while it can be resumed');
      return sessionEnds_p();
    }).then(function(ms) {
      assert.ok(ms >= 800, 'the session ended after only ' + ms + ' ms');
      assert.strictEqual(sockConn(), 0);
    });
  });

  // Not wanted, but documented: each config load makes a new, empty table of
  // dropped connections. If a reload ever keeps them, update the directive's
  // description too.
  it('does not let a session be resumed after a reload', function() {
    return start_p({preamble: 'reconnect_timeout 2;'}).then(function() {
      session = new sockjsClient.RobustSession(server.port, '/myapp/');
      return session.connect_p();
    }).then(function() {
      session.send('0|o|');
      session.send('0|m|one');
      return session.next_p();
    }).then(function() {
      return server.handle.reload_p();
    }).then(function() {
      session.transport.close();
      return session.transport.closed_p;
    }).then(function() {
      return session.connect_p();
    }).then(function() {
      return session.transport.closed_p;
    }).then(function(close) {
      assert.strictEqual(close.code, errorcode.BAD_IDENTIFIER);
    });
  });

  it('has no effect on an app with reconnect off', function() {
    return start_p({
      preamble: 'reconnect_timeout 60;',
      locationBody: '    reconnect false;'
    }).then(function() {
      return sockjsClient.connect_p(server.port, '/myapp/');
    }).then(function(conn) {
      session = conn;
      conn.send('0|o|');
      conn.send('0|m|one');
      return conn.next_p();
    }).then(function() {
      session.close();
      return sessionEnds_p();
    });
  });

  it('stops the server from starting with a value it can\'t use', function() {
    return assert.rejects(start_p({preamble: 'reconnect_timeout 0;'}),
      /reconnect_timeout must be .*from 1 to 2147483.*reconnect false/);
  });
});
