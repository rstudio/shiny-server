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
    assert.strictEqual(issuer.verify(issuer.issue()), true);
  });

  it('issues tokens shiny-server-client can put in a path param', function() {
    var token = issuer.issue();
    // addPathParams throws unless the value is all word characters.
    var url = pathParams.addPathParams('/app/__sockjs__/', {t: token});
    assert.strictEqual(pathParams.extractParams(url + '/000/abc/websocket').t,
      token);
  });

  it('accepts a token until it expires, then refuses it', function() {
    var token = issuer.issue();
    now += 29999;
    assert.strictEqual(issuer.verify(token), true);
    now += 1;
    assert.strictEqual(issuer.verify(token), false);
  });

  it('refuses a token from another issuer (another process)', function() {
    var other = new sockjsToken.TokenIssuer({now: function() { return now; }});
    assert.strictEqual(issuer.verify(other.issue()), false);
  });

  it('refuses a token whose expiry was pushed out', function() {
    var parts = issuer.issue().split('_');
    var later = (parseInt(parts[0], 16) + 3600000).toString(16);
    assert.strictEqual(issuer.verify(later + '_' + parts[1]), false);
  });

  it('refuses a token with an altered MAC', function() {
    var token = issuer.issue();
    var last = token.slice(-1) === '0' ? '1' : '0';
    assert.strictEqual(issuer.verify(token.slice(0, -1) + last), false);
  });

  it('refuses anything that is not a well-formed token', function() {
    var good = issuer.issue();
    [undefined, null, 42, '', 'none', 'abc_def', good + '0', '0' + good,
      good.toUpperCase(), good.replace('_', '-')
    ].forEach(function(value) {
      assert.strictEqual(issuer.verify(value), false, String(value));
    });
  });

  describe('middleware', function() {
    function call(method, url) {
      var result = {nextCalled: false, status: null, headers: null, body: null};
      var res = {
        writeHead: function(status, headers) {
          result.status = status;
          result.headers = headers;
        },
        end: function(body) { result.body = body; }
      };
      issuer.middleware()({method: method, url: url}, res, function() {
        result.nextCalled = true;
      });
      return result;
    }

    it('serves a token at any path ending in /__token__', function() {
      ['/__token__', '/myapp/__token__', '/a/b/__token__?_=12345']
      .forEach(function(url) {
        var r = call('GET', url);
        assert.strictEqual(r.status, 200, url);
        assert.strictEqual(issuer.verify(r.body), true, url);
      });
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
