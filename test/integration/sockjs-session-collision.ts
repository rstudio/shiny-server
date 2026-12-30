/*
 * test/integration/sockjs-session-collision.ts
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

// Regression test for the SockJS URL prefix in lib/proxy/sockjs.ts.
//
// SockJS builds its route regexes by appending its own numbered capture
// groups -- "([^/.]+)" for the server number, then "([^/.]+)" for the
// session id -- to the configured `prefix`, and reads the matches back
// positionally. When the prefix's optional robust-session segment was
// written as a CAPTURING group, "(/[no]=\\w+)?", every SockJS group shifted
// by one and the server-number segment was parsed as the session id.
//
// The server number is meant for sticky load balancing; sockjs-client draws
// it at random for each new SockJS object, so in production two concurrent
// HTTP-fallback sessions collided only when their numbers happened to match.
// These tests pin both clients to the same server-number segment ("000") to
// force the collision deterministically: with the capturing group, the two
// clients resolve to one SockJS session and the second client never receives
// an open frame (its poll either hangs or is answered with SockJS close
// 2010, "Another connection still open"); with the group non-capturing,
// each client gets its own session and its own open frame.

var assert = require('assert');
var WebSocket = require('faye-websocket');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');
var sockjsClient = require('../support/sockjs-client.ts');

describe('SockJS session-id parsing', function() {
  var server;

  beforeEach(function() {
    return testServer.start_p(testConfig.siteDirConfig({}), {
      files: {
        'site/myapp/server.R': '# not actually run\n',
        'site/myapp/ui.R': '# not actually run\n'
      }
    })
    .then(function(s) { server = s; });
  });

  afterEach(function() {
    var s = server;
    server = null;
    return s ? s.stop_p() : null;
  });

  it('gives two xhr clients with the same server segment their own sessions',
    async function() {
      var token = await sockjsClient.fetchToken_p(server.port, '/myapp/');
      for (var id of ['first-client', 'second-client']) {
        // The open frame must arrive promptly. With the parsing bug the
        // second client's poll attaches to the first client's (still
        // lingering) session and no open frame is ever sent for it, so the
        // request only ends when this timeout destroys it.
        var response = await server.get_p(
          '/myapp/__sockjs__/t=' + token + '/000/' + id + '/xhr', {
            method: 'POST',
            timeout: 2000
          });
        assert.strictEqual(response.status, 200);
        assert.strictEqual(response.body, 'o\n');
      }
    });

  it('keeps the robust-session segment from shifting the parse', async function() {
    // A robust session ("/n=<id>") and a connection token ("/t=<token>")
    // between the prefix and the server number exercise the optional groups
    // themselves: each must match without consuming a capture slot.
    var response = await server.get_p(
      '/myapp/__sockjs__/n=abc123/t=' +
        await sockjsClient.fetchToken_p(server.port, '/myapp/') +
        '/000/some-session/xhr', {
        method: 'POST',
        timeout: 2000
      });
    assert.strictEqual(response.status, 200);
    assert.strictEqual(response.body, 'o\n');
  });

  // sockjs looks sessions up in a plain object, so without the check in
  // lib/proxy/sockjs.ts these ids find an inherited property. The polling and
  // streaming requests then never got a complete response.
  ['constructor', '__proto__', 'toString'].forEach(function(id) {
    [
      ['POST', 'xhr'],
      ['POST', 'xhr_streaming'],
      ['POST', 'xhr_send'],
      ['GET', 'eventsource']
    ].forEach(function([method, transport]) {
      it('answers 404 to ' + transport + ' for a session named ' + id,
        async function() {
          var token = await sockjsClient.fetchToken_p(server.port, '/myapp/');
          var response = await server.get_p(
            '/myapp/__sockjs__/n=abc123/t=' + token + '/000/' + id + '/' +
              transport + '?x=1', {
              method: method,
              body: method === 'POST' ? '["x"]' : undefined,
              timeout: 2000
            });
          assert.strictEqual(response.status, 404);
        });
    });
  });

  it('still opens a WebSocket whose session is named constructor',
    async function() {
      var token = await sockjsClient.fetchToken_p(server.port, '/myapp/');
      var ws = new WebSocket.Client('ws://127.0.0.1:' + server.port +
        '/myapp/__sockjs__/t=' + token + '/000/constructor/websocket');
      try {
        var frame = await new Promise(function(resolve, reject) {
          ws.on('message', function(event) { resolve(event.data); });
          ws.on('close', function() { reject(new Error('closed')); });
        });
        assert.strictEqual(frame, 'o');
      } finally {
        ws.close();
      }
    });
});
