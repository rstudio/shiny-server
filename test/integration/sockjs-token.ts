/*
 * test/integration/sockjs-token.ts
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

// SockJS connection tokens, end to end: a connection that can't show a token
// from __token__ must never reach an app, on any transport. See
// lib/proxy/sockjs-token.ts.

var assert = require('assert');
var crypto = require('crypto');
var sinon = require('sinon');
var WebSocket = require('faye-websocket');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');
var sockjsClient = require('../support/sockjs-client.ts');
var errorcode = require('../../dist/proxy/errorcode');
var DirectoryRouter = require('../../dist/router/directory-router');
var Q = require('q');

var APP_FILES = {
  'site/myapp/server.R': '# not actually run\n',
  'site/myapp/ui.R': '# not actually run\n'
};

// Echoes every message, so a test can tell a working session from one that
// was refused.
var WORKER = {
  onUpgrade: function(req, socket, head) {
    var ws = new WebSocket(req, socket, head);
    ws.on('message', function(event) { ws.send('echo:' + event.data); });
  }
};

// A token from another server process: well formed, but not this server's.
var FOREIGN_TOKEN = new (require('../../dist/proxy/sockjs-token').TokenIssuer)()
  .issue();

// The sockjs package keeps its session table in a module-level variable, so
// it outlives each test's server. A fixed session id would collide with the
// closed session an earlier test left behind.
function sessionId() {
  return crypto.randomBytes(8).toString('hex');
}

function delay_p(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

describe('SockJS connection tokens', function() {
  var server;
  var clients;

  function upgrades() {
    return server.worker.requests().filter(function(r) {
      return r.headers.upgrade === 'websocket';
    });
  }

  function track(client) {
    clients.push(client);
    return client;
  }

  function post_p(path, body?, origin = 'https://evil.example') {
    return server.get_p(path, {
      method: 'POST',
      headers: {'Content-Type': 'text/plain', Origin: origin},
      body: body
    });
  }

  beforeEach(function() {
    clients = [];
    return testServer.start_p(testConfig.siteDirConfig({}), {
      files: APP_FILES,
      worker: WORKER
    })
    .then(function(s) { server = s; });
  });

  afterEach(function() {
    clients.forEach(function(c) { c.close(); });
    var s = server;
    server = null;
    return s ? s.stop_p() : null;
  });

  describe('the __token__ endpoint', function() {
    it('serves a token that is not readable cross-origin', async function() {
      var r = await server.get_p('/myapp/__token__', {
        headers: {Origin: 'https://evil.example'}
      });
      assert.strictEqual(r.status, 200);
      assert.match(r.body, /^[0-9a-f]+_[0-9a-f]{64}$/);
      assert.strictEqual(r.headers.get('access-control-allow-origin'), null);
      assert.strictEqual(r.headers.get('access-control-allow-credentials'), null);
      assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
      assert.strictEqual(r.headers.get('cache-control'), 'no-store');
    });

    it('issues a new token every time', async function() {
      // Expiry has millisecond resolution, so space the requests out.
      var a = (await server.get_p('/myapp/__token__')).body;
      await delay_p(5);
      var b = (await server.get_p('/myapp/__token__')).body;
      assert.notStrictEqual(a, b);
    });
  });

  describe('over a native WebSocket', function() {
    [
      ['no token', '/myapp/__sockjs__'],
      ['a token from another server', '/myapp/__sockjs__/t=' + FOREIGN_TOKEN],
      ['a malformed token', '/myapp/__sockjs__/t=abc']
    ].forEach(function(testCase) {
      it('refuses a connection with ' + testCase[0], async function() {
        var t = track(new sockjsClient.SockJSTransport(server.port, testCase[1]));
        await t.opened_p;
        t.send('0|o|');
        var closed = await t.closed_p;
        assert.strictEqual(closed.code, errorcode.ACCESS_DENIED);
        assert.strictEqual(upgrades().length, 0);
      });
    });

    it('refuses a connection with a token fetched for another path', async function() {
      // Say a fronting proxy guards /myapp/ but not /public/: anyone can
      // fetch /public/__token__ and hand it to a visitor's browser.
      var token = (await server.get_p('/public/__token__')).body;
      var t = track(new sockjsClient.SockJSTransport(server.port,
        '/myapp/__sockjs__/t=' + token));
      await t.opened_p;
      t.send('0|o|');
      var closed = await t.closed_p;
      assert.strictEqual(closed.code, errorcode.ACCESS_DENIED);
      assert.strictEqual(upgrades().length, 0);
    });

    it('accepts a connection with a fresh token', async function() {
      var conn = track(await sockjsClient.connect_p(server.port, '/myapp/'));
      conn.send('0|o|');
      conn.send('0|m|hello');
      assert.strictEqual(await conn.next_p(), '0|m|echo:hello');
    });
  });

  describe('over the HTTP transports', function() {
    // Unlike a WebSocket, these are requests a cross-origin page can make
    // without the server's cooperation (a CORS simple request, or a
    // <script> tag), so the token is all that stands in the way.

    // Every way a SockJS session can deliver data to the page. Polling
    // transports answer the first request with just the open frame, so the
    // close frame may take a second request; streaming ones end the response
    // once the session closes.
    [
      ['XHR polling', 'POST', '/xhr'],
      ['XHR streaming', 'POST', '/xhr_streaming'],
      ['EventSource', 'GET', '/eventsource'],
      ['htmlfile', 'GET', '/htmlfile?c=cb'],
      ['JSONP', 'GET', '/jsonp?c=cb']
    ].forEach(function(testCase) {
      it('refuses a session without a token over ' + testCase[0], async function() {
        var base = '/myapp/__sockjs__/000/' + sessionId();
        var closeFrame = new RegExp('c\\[' + errorcode.ACCESS_DENIED + ',');
        var body = '';
        for (var i = 0; i < 2 && !closeFrame.test(body); i++) {
          body = (await server.get_p(base + testCase[2], {
            method: testCase[1],
            headers: {'Content-Type': 'text/plain', Origin: 'https://evil.example'}
          })).body;
        }
        assert.match(body, closeFrame);

        // SockJS still takes input for the closed session (until its
        // disconnect delay passes), but nothing is listening, so it goes
        // nowhere.
        await post_p(base + '/xhr_send', JSON.stringify(['0|o|', '0|m|hi']));
        await delay_p(100);
        assert.strictEqual(upgrades().length, 0);
      });
    });

    it('accepts an XHR session with a token', async function() {
      var token = await sockjsClient.fetchToken_p(server.port, '/myapp/');
      var base = '/myapp/__sockjs__/t=' + token + '/000/' + sessionId();
      assert.strictEqual((await post_p(base + '/xhr')).body, 'o\n');
      await post_p(base + '/xhr_send', JSON.stringify(['0|o|', '0|m|hi']));
      assert.strictEqual((await post_p(base + '/xhr')).body,
        'a' + JSON.stringify(['0|m|echo:hi']) + '\n');
    });
  });

  describe('in the server log', function() {
    var spies;

    beforeEach(function() {
      spies = ['trace', 'debug', 'info', 'warn', 'error'].map(function(level) {
        return sinon.spy(logger, level);
      });
    });

    afterEach(function() {
      spies.forEach(function(spy) { spy.restore(); });
    });

    function logged() {
      return spies.flatMap(function(spy) {
        return spy.args.map(function(args) { return args.join(' '); });
      });
    }

    it('points to the fix for load balancers when refusing a token', async function() {
      // An admin whose instances sign with different secrets sees nothing
      // but these refusals, so the line itself has to name the fix.
      var t = track(new sockjsClient.SockJSTransport(server.port,
        '/myapp/__sockjs__/t=' + FOREIGN_TOKEN));
      await t.opened_p;
      await t.closed_p;
      assert.ok(logged().some(function(line) {
        return /Refusing SockJS connection/.test(line) &&
          /sticky sessions/.test(line) && /sockjs_token_secret_file/.test(line);
      }), logged().join('\n'));
    });

    it('leaves out the token of an accepted connection', async function() {
      // /nope/ is not an app, so its connection gets past the token check
      // and is then logged once on acceptance and again as a 404.
      var token = await sockjsClient.fetchToken_p(server.port, '/nope/');
      var t = track(new sockjsClient.SockJSTransport(server.port,
        '/nope/__sockjs__/t=' + token));
      await t.opened_p;
      t.send('0|o|');
      while (!logged().some(function(line) { return /404.*\/nope\//.test(line); }))
        await delay_p(10);
      assert.deepStrictEqual(logged().filter(function(line) {
        return line.includes(token);
      }), []);
    });

    it('redacts the token when an app opens another channel after an XHR poll',
      async function() {
        var token = await sockjsClient.fetchToken_p(server.port, '/myapp/');
        var base = '/myapp/__sockjs__/t=' + token + '/000/' + sessionId();
        var origin = server.baseUrl;

        assert.strictEqual((await post_p(base + '/xhr', undefined, origin)).body, 'o\n');
        await post_p(base + '/xhr_send', JSON.stringify(['0|o|', '0|m|hi']), origin);
        // SockJS refreshes the connection URL when the next poll arrives.
        assert.strictEqual((await post_p(base + '/xhr', undefined, origin)).body,
          'a' + JSON.stringify(['0|m|echo:hi']) + '\n');
        await post_p(base + '/xhr_send', JSON.stringify(['1|o|']), origin);

        var connections = logged().filter(function(line) {
          return line.startsWith('Accepted SockJS connection for /myapp/');
        });
        assert.strictEqual(connections.length, 2);
        assert.ok(connections.every(function(line) { return !line.includes(token); }),
          'connection diagnostics must omit the token');
      });

    it('redacts the token when routing a channel fails after an XHR poll',
      async function() {
        var token = await sockjsClient.fetchToken_p(server.port, '/myapp/');
        var base = '/myapp/__sockjs__/t=' + token + '/000/' + sessionId();
        var origin = server.baseUrl;

        assert.strictEqual((await post_p(base + '/xhr', undefined, origin)).body, 'o\n');
        await post_p(base + '/xhr_send', JSON.stringify(['0|o|', '0|m|hi']), origin);
        // SockJS puts the token back in the connection URL when this arrives.
        await post_p(base + '/xhr', undefined, origin);

        var stub = sinon.stub(DirectoryRouter.prototype, 'getAppSpec_p')
          .callsFake(function() { return Q.reject(new Error('lookup timed out')); });
        try {
          await post_p(base + '/xhr_send', JSON.stringify(['1|o|']), origin);
          while (!logged().some(function(line) { return /lookup timed out/.test(line); }))
            await delay_p(10);
        } finally {
          stub.restore();
        }
        assert.deepStrictEqual(logged().filter(function(line) {
          return line.includes(token);
        }), []);
      });
  });

  describe('with robust reconnection', function() {
    it('requires a token to resume a session, too', async function() {
      var session = track(new sockjsClient.RobustSession(server.port, '/myapp/'));
      await session.connect_p();
      session.send('0|o|');
      session.send('0|m|one');
      assert.strictEqual(await session.next_p(), '0|m|echo:one');

      // Knowing the robust id is not enough to take the session over.
      var hijack = track(new sockjsClient.SockJSTransport(server.port,
        '/myapp/__sockjs__/o=' + session.id));
      await hijack.opened_p;
      assert.strictEqual((await hijack.closed_p).code, errorcode.ACCESS_DENIED);

      // The real client still reconnects, with a fresh token.
      session.transport.close();
      await delay_p(50);
      await session.connect_p();
      session.send('0|m|two');
      assert.strictEqual(await session.next_p(), '0|m|echo:two');
    });
  });
});
