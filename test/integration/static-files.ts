/*
 * test/integration/static-files.ts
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

// Characterization of static file serving through DirectoryRouter, which is
// where `send` is used directly. This is the code most exposed to the
// send 0.19 -> 1.x upgrade that rides along with Express 5.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');

describe('static files', function() {

  describe('with directory_index on', function() {
    var server;

    before(function() {
      return testServer.start_p(testConfig.siteDirConfig(), {
        files: {
          'site/plain.txt': 'hello\n',
          'site/script.R': 'cat("hi")\n',
          'site/withindex/index.html': '<h1>the index</h1>',
          'site/withindex/other.txt': 'other\n',
          'site/noindex/a.txt': 'a\n'
        }
      })
      .then(function(s) { server = s; });
    });

    after(function() {
      return server ? server.stop_p() : null;
    });

    it('serves a plain file', function() {
      return server.get_p('/plain.txt').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body, 'hello\n');
      });
    });

    it('serves .R as text/R', function() {
      // This is the one line changed for send 1.x: directory-router.js does
      // `send.mime.define({'text/R': ['r']})` on send 0.19 and
      // `require('mime-types').types['r'] = 'text/R'` on send 1.x. Both are
      // process-global mutations; this asserts the observable result.
      return server.get_p('/script.R').then(function(r) {
        assert.strictEqual(r.status, 200);
        // The charset spelling moved from "UTF-8" to "utf-8" when send 1.x
        // handed mime lookups to mime-types 3. Charset names are
        // case-insensitive (RFC 7231 3.1.1.2), so this is cosmetic -- but it
        // is a real difference on the wire, and pinning it is how we notice
        // the next one.
        assert.strictEqual(r.headers.get('content-type'), 'text/R; charset=utf-8');
        assert.strictEqual(r.body, 'cat("hi")\n');
      });
    });

    it('serves index.html for a directory that has one', function() {
      return server.get_p('/withindex/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body, '<h1>the index</h1>');
      });
    });

    it('redirects a directory without a trailing slash', function() {
      return server.get_p('/withindex').then(function(r) {
        assert.strictEqual(r.status, 301);
        assert.strictEqual(r.headers.get('location'), '/withindex/');
      });
    });

    it('preserves the query string in the trailing-slash redirect', function() {
      return server.get_p('/withindex?a=b').then(function(r) {
        assert.strictEqual(r.status, 301);
        assert.strictEqual(r.headers.get('location'), '/withindex/?a=b');
      });
    });

    it('auto-indexes a directory with no index.html', function() {
      return server.get_p('/noindex/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.ok(/a\.txt/.test(r.body),
          'expected an index listing containing a.txt, got: ' + r.body.slice(0, 300));
      });
    });

    it('leaves a broken symlink out of the listing', function() {
      var dir = path.join(server.config.dir, 'site/noindex');
      fs.symlinkSync(path.join(dir, 'gone'), path.join(dir, 'broken-link'));
      return server.get_p('/noindex/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.includes('href="a.txt"'), 'expected a.txt to be listed');
        assert.ok(!r.body.includes('broken-link'), 'expected no broken link');
      });
    });

    it('404s a missing file', function() {
      return server.get_p('/no-such-file.txt').then(function(r) {
        assert.strictEqual(r.status, 404);
      });
    });
  });

  describe('with names outside ASCII', function() {
    var server;

    before(function() {
      return testServer.start_p(testConfig.siteDirConfig(), {
        files: {
          'site/数据/a file.txt': 'data\n',
          'site/应用/app.R': '# not actually run\n',
          'site/caf\u00e9/app.R': '# not actually run\n',
          'site/.hidden/a.txt': 'hidden\n'
        }
      })
      .then(function(s) { server = s; });
    });

    after(function() {
      return server ? server.stop_p() : null;
    });

    it('lists a directory whose link was followed from a listing', async function() {
      var root = await server.get_p('/');
      var href = '/' + encodeURIComponent('数据') + '/';
      assert.ok(root.body.includes('href="' + href.slice(1) + '"'),
        'expected a UTF-8 link, got: ' + root.body.match(/href="[^"]*"/g));

      var listing = await server.get_p(href);
      assert.strictEqual(listing.status, 200);
      assert.ok(listing.body.includes('Index of /数据/'));
      assert.ok(listing.body.includes('href="a%20file.txt"'));

      var file = await server.get_p(href + 'a%20file.txt');
      assert.strictEqual(file.body, 'data\n');
    });

    it('runs an app', async function() {
      var r = await server.get_p('/' + encodeURIComponent('应用') + '/');
      assert.strictEqual(r.status, 200);
      assert.ok(server.worker.last().appSpec.appDir.endsWith('/应用'));
    });

    // Links from listings made by older versions looked like this.
    it('still runs an app from a Latin-1 link', async function() {
      var r = await server.get_p('/caf%E9/');
      assert.strictEqual(r.status, 200);
      assert.ok(server.worker.last().appSpec.appDir.endsWith('/caf\u00e9'));
    });

    it('survives a malformed escape', async function() {
      assert.ok((await server.get_p('/%')).status >= 400);
      assert.strictEqual((await server.get_p('/')).status, 200);
    });

    it('still forbids hidden paths, however they are escaped', async function() {
      for (var url of ['/.hidden/', '/%2ehidden/', '/%2Ehidden/%E9',
          '/%u002ehidden/', '/%2e%2e%2flogs/']) {
        assert.strictEqual((await server.get_p(url)).status, 403, url);
      }
    });
  });

  describe('with directory_index off', function() {
    var server;

    before(function() {
      return testServer.start_p(
        testConfig.siteDirConfig({directoryIndex: 'off'}), {
          files: {
            'site/noindex/a.txt': 'a\n',
            'site/withindex/index.html': '<h1>the index</h1>'
          }
        })
      .then(function(s) { server = s; });
    });

    after(function() {
      return server ? server.stop_p() : null;
    });

    it('404s a directory with no index.html', function() {
      // $staticServe_p resolves null here, which the router chain treats as
      // "not mine"; the request falls out the bottom of the chain as a 404.
      return server.get_p('/noindex/').then(function(r) {
        assert.strictEqual(r.status, 404);
      });
    });

    it('still serves index.html when there is one', function() {
      return server.get_p('/withindex/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body, '<h1>the index</h1>');
      });
    });
  });
});
