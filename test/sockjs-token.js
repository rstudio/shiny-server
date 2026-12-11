/*
 * test/sockjs-token.js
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

var assert = require('assert');
var sockjsToken = require('../lib/proxy/sockjs-token');
var pathParams = require('shiny-server-client/common/path-params');

// The directory a token is issued for, as the middleware derives it from
// "/app/__token__" and sockjs.js from "/app/__sockjs__/...".
var APP = '/app/';
var HOST = 'apps.example.test';

describe('TokenIssuer', function() {
  var now;
  var issuer;

  beforeEach(function() {
    now = 1700000000000;
    issuer = new sockjsToken.TokenIssuer({
      lifetimeMs: 30000,
      now: function() { return now; }
    });
  });

  it('verifies the tokens it issues', function() {
    assert.strictEqual(issuer.verify(issuer.issue(APP), APP), true);
  });

  it('issues tokens shiny-server-client can put in a path param', function() {
    var token = issuer.issue(APP);
    // addPathParams throws unless the value is all word characters.
    var url = pathParams.addPathParams('/app/__sockjs__/', {t: token});
    assert.strictEqual(pathParams.extractParams(url + '/000/abc/websocket').t,
      token);
  });

  it('accepts a token until it expires, then refuses it', function() {
    var token = issuer.issue(APP);
    now += 29999;
    assert.strictEqual(issuer.verify(token, APP), true);
    now += 1;
    assert.strictEqual(issuer.verify(token, APP), false);
  });

  it('refuses a token from another issuer (another process)', function() {
    var other = new sockjsToken.TokenIssuer({now: function() { return now; }});
    assert.strictEqual(issuer.verify(other.issue(APP), APP), false);
  });

  describe('setSecret', function() {
    var SHARED = Buffer.from('a secret several instances share, 32+ bytes');

    it('accepts tokens from another issuer given the same secret', function() {
      var other = new sockjsToken.TokenIssuer({now: function() { return now; }});
      issuer.setSecret(SHARED);
      other.setSecret(SHARED);
      assert.strictEqual(issuer.verify(other.issue(APP), APP), true);
    });

    it('goes back to the issuer\'s own secret when given null', function() {
      var own = issuer.issue(APP);
      issuer.setSecret(SHARED);
      var shared = issuer.issue(APP);
      assert.strictEqual(issuer.verify(own, APP), false);

      issuer.setSecret(null);
      assert.strictEqual(issuer.verify(own, APP), true);
      assert.strictEqual(issuer.verify(shared, APP), false);
    });
  });

  it('refuses a token whose expiry was pushed out', function() {
    var parts = issuer.issue(APP).split('_');
    var later = (parseInt(parts[0], 16) + 3600000).toString(16);
    assert.strictEqual(issuer.verify(later + '_' + parts[1], APP), false);
  });

  it('refuses a token with an altered MAC', function() {
    var token = issuer.issue(APP);
    var last = token.slice(-1) === '0' ? '1' : '0';
    assert.strictEqual(issuer.verify(token.slice(0, -1) + last, APP), false);
  });

  it('refuses a token issued for another path', function() {
    // A token from a path a fronting proxy lets everyone reach must not open
    // a connection on a path it guards.
    var token = issuer.issue('/public/');
    ['/private/', '/public/private/', '/', '/public', undefined]
    .forEach(function(path) {
      assert.strictEqual(issuer.verify(token, path), false, String(path));
    });
  });

  it('binds a token to its host even when the app path is the same', function() {
    var token = issuer.issue(APP, HOST);
    assert.strictEqual(issuer.verify(token, APP, HOST), true);
    assert.strictEqual(issuer.verify(token, APP, 'other.example.test'), false);
    assert.strictEqual(issuer.verify(token, APP), false);
  });

  it('keeps explicit ports in the host scope', function() {
    var token = issuer.issue(APP, HOST + ':8080');
    assert.strictEqual(issuer.verify(token, APP, HOST + ':8080'), true);
    assert.strictEqual(issuer.verify(token, APP, HOST + ':8081'), false);
  });

  it('ignores host capitalization', function() {
    var token = issuer.issue(APP, HOST.toUpperCase());
    assert.strictEqual(issuer.verify(token, APP, HOST), true);
  });

  it('refuses anything that is not a well-formed token', function() {
    var good = issuer.issue(APP);
    [undefined, null, 42, '', 'none', 'abc_def', good + '0', '0' + good,
      good.toUpperCase(), good.replace('_', '-')
    ].forEach(function(value) {
      assert.strictEqual(issuer.verify(value, APP), false, String(value));
    });
  });

  describe('middleware', function() {
    function call(method, url, headers) {
      var result = {nextCalled: false, status: null, headers: null, body: null};
      var res = {
        writeHead: function(status, headers) {
          result.status = status;
          result.headers = headers;
        },
        end: function(body) { result.body = body; }
      };
      issuer.middleware()({method: method, url: url, headers: headers || {}},
        res, function() { result.nextCalled = true; });
      return result;
    }

    it('serves a token at any path ending in /__token__', function() {
      [['/__token__', '/'], ['/myapp/__token__', '/myapp/'],
        ['/a/b/__token__?_=12345', '/a/b/']]
      .forEach(function(testCase) {
        var r = call('GET', testCase[0]);
        assert.strictEqual(r.status, 200, testCase[0]);
        assert.strictEqual(issuer.verify(r.body, testCase[1]), true, testCase[0]);
      });
    });

    it('issues a token only for the directory the request names', function() {
      var token = call('GET', '/a/b/__token__').body;
      assert.strictEqual(issuer.verify(token, '/a/'), false);
      assert.strictEqual(issuer.verify(token, '/a/b/c/'), false);
    });

    it('issues a token for the request Host', function() {
      var token = call('GET', '/app/__token__', {
        host: HOST,
        'x-forwarded-host': 'forwarded.example.test'
      }).body;
      assert.strictEqual(issuer.verify(token, APP, HOST), true);
      assert.strictEqual(issuer.verify(token, APP, 'forwarded.example.test'), false);
    });

    it('sends no CORS headers, and forbids sniffing and caching', function() {
      var r = call('GET', '/myapp/__token__');
      assert.deepStrictEqual(r.headers, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
    });

    it('passes other URLs along', function() {
      ['/myapp/', '/myapp/__token__/x', '/myapp/x__token__', '/?__token__']
      .forEach(function(url) {
        assert.strictEqual(call('GET', url).nextCalled, true, url);
      });
    });

    it('answers other methods with 405', function() {
      var r = call('POST', '/myapp/__token__');
      assert.strictEqual(r.status, 405);
      assert.strictEqual(r.nextCalled, false);
    });
  });
});
