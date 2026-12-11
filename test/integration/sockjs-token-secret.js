/*
 * test/integration/sockjs-token-secret.js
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

// sockjs_token_secret_file: several instances behind a load balancer without
// sticky sessions, where a page's __token__ request and its SockJS connection
// can reach different instances.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var WebSocket = require('faye-websocket');
var testServer = require('../support/server');
var testConfig = require('../support/config');
var sockjsClient = require('../support/sockjs-client');
var errorcode = require('../../lib/proxy/errorcode');

var SECRET = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
var OTHER_SECRET = '2c26b46b68ffc68ff99b453c1d30413413422d706483bfa0f98a5e886266e7ae';

var APP_FILES = {
  'site/myapp/server.R': '# not actually run\n',
  'site/myapp/ui.R': '# not actually run\n'
};

var WORKER = {
  onUpgrade: function(req, socket, head) {
    var ws = new WebSocket(req, socket, head);
    ws.on('message', function(event) { ws.send('echo:' + event.data); });
  }
};

function configWithSecret() {
  return testConfig.siteDirConfig({
    preamble: 'sockjs_token_secret_file $DIR/token-secret;'
  });
}

function files(secret) {
  return Object.assign({'token-secret': secret}, APP_FILES);
}

async function fetchTokenFor_p(issuing, serving) {
  // Both requests arrive with the site's Host even when they reach different
  // backends. Use the WebSocket client's default Host as that shared value.
  var response = await issuing.get_p('/myapp/__token__', {
    headers: {Host: '127.0.0.1:' + serving.port}
  });
  assert.strictEqual(response.status, 200);
  return response.body;
}

describe('sockjs_token_secret_file', function() {
  var servers;
  var clients;

  // `worker: false` for an instance that only issues tokens: the stand-in
  // worker patches a module-level launcher, so only one server at a time
  // can have one.
  async function start_p(configText, fileMap, worker) {
    var s = await testServer.start_p(configText,
      {files: fileMap, worker: worker === false ? false : WORKER});
    servers.push(s);
    return s;
  }

  // Resolves to the close code if the connection was refused, or to null if
  // the app answered.
  async function tryToken_p(server, token) {
    var t = new sockjsClient.SockJSTransport(server.port,
      '/myapp/__sockjs__/t=' + token);
    clients.push(t);
    await t.opened_p;
    t.send('0|o|');
    t.send('0|m|hello');
    var result = await Promise.race([
      t.next_p().then(function(msg) {
        assert.strictEqual(msg, '0|m|echo:hello');
        return null;
      }),
      t.closed_p.then(function(closed) { return closed.code; })
    ]);
    return result;
  }

  beforeEach(function() {
    servers = [];
    clients = [];
  });

  afterEach(function() {
    clients.forEach(function(c) { c.close(); });
    // Stop in reverse, so a stand-in worker's uninstall restores the real
    // launcher last.
    return servers.reverse().reduce(function(p, s) {
      return p.then(function() { return s.stop_p(); });
    }, Promise.resolve());
  });

  it('lets an instance accept a token another instance issued', async function() {
    var issuing = await start_p(configWithSecret(), files(SECRET), false);
    var serving = await start_p(configWithSecret(), files(SECRET));
    var token = await fetchTokenFor_p(issuing, serving);
    assert.strictEqual(await tryToken_p(serving, token), null);
  });

  it('still refuses a token from an instance with another secret', async function() {
    var issuing = await start_p(configWithSecret(), files(OTHER_SECRET), false);
    var serving = await start_p(configWithSecret(), files(SECRET));
    var token = await fetchTokenFor_p(issuing, serving);
    assert.strictEqual(await tryToken_p(serving, token), errorcode.ACCESS_DENIED);
  });

  it('ignores whitespace around the secret, such as a trailing newline', async function() {
    var issuing = await start_p(configWithSecret(), files(SECRET + '\n'), false);
    var serving = await start_p(configWithSecret(), files('  ' + SECRET));
    var token = await fetchTokenFor_p(issuing, serving);
    assert.strictEqual(await tryToken_p(serving, token), null);
  });

  it('refuses to start if the file is missing', async function() {
    await assert.rejects(start_p(configWithSecret(), APP_FILES),
      function(err) {
        assert.match(err.message, /sockjs_token_secret_file/);
        assert.match(err.message, /token-secret/);
        // Not the code server-init reads as "the config file doesn't exist".
        assert.strictEqual(err.code, undefined);
        return true;
      });
  });

  it('refuses to start if the secret is shorter than 32 bytes', async function() {
    await assert.rejects(start_p(configWithSecret(), files('too short\n')),
      /sockjs_token_secret_file.*at least 32/);
  });

  describe('on reload', function() {
    it('picks up a changed secret', async function() {
      var serving = await start_p(configWithSecret(), files(SECRET));
      var issuing = await start_p(configWithSecret(), files(OTHER_SECRET), false);
      fs.writeFileSync(path.join(serving.config.dir, 'token-secret'), OTHER_SECRET);
      await serving.handle.reload_p();
      var token = await fetchTokenFor_p(issuing, serving);
      assert.strictEqual(await tryToken_p(serving, token), null);
    });

    it('keeps the current secret if the file can no longer be read', async function() {
      var serving = await start_p(configWithSecret(), files(SECRET));
      var issuing = await start_p(configWithSecret(), files(SECRET), false);
      fs.unlinkSync(path.join(serving.config.dir, 'token-secret'));
      await assert.rejects(serving.handle.reload_p());
      var token = await fetchTokenFor_p(issuing, serving);
      assert.strictEqual(await tryToken_p(serving, token), null);
    });

    it('goes back to a per-process secret when the directive is removed', async function() {
      var serving = await start_p(configWithSecret(), files(SECRET));
      var issuing = await start_p(configWithSecret(), files(SECRET), false);
      fs.writeFileSync(serving.config.path,
        fs.readFileSync(serving.config.path, 'utf8')
          .replace(/sockjs_token_secret_file [^;]*;/, ''));
      await serving.handle.reload_p();
      var token = await fetchTokenFor_p(issuing, serving);
      assert.strictEqual(await tryToken_p(serving, token), errorcode.ACCESS_DENIED);
    });
  });
});
