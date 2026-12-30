/*
 * test/directory-router-user.ts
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

// DirectoryRouter serving a user's directory (`readFilesAs` set), as
// UserDirsRouter does for user_dirs and user_apps. Every file and listing
// must come through lib/core/read-as-user, so a symlink to something the
// user can't read gets the same 404 as a missing file.
//
// Uses the owner-only fallback so it runs anywhere without root; the files
// the user "can't read" are root-owned ones like /etc/hosts. These tests are
// also what notices if a `send` upgrade changes the private methods that
// directory-router.js overrides: the symlinked files would then be served.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var rewire = require('rewire');
var sinon = require('sinon');
var support = require('./support/read-as-user.ts');

describe('DirectoryRouter in a user\'s directory', function() {
  var ownerOnly = support.ownerOnlyReadAsUser();
  var rootFileContent = fs.readFileSync(support.ROOT_OWNED_FILE, 'utf8');
  var dir;
  var server;
  var tracking;
  var port;
  var opened = [];  // Every file read-as-user opened, to check they're closed.

  function get_p(urlPath, headers?) {
    return support.request_p(port, 'GET', urlPath, headers);
  }

  function assertNotFound(r) {
    assert.strictEqual(r.status, 404);
    assert.strictEqual(r.body, 'not found');
  }

  before(function() {
    dir = support.makeFixture(function(d) {
      function write(name, content) {
        fs.mkdirSync(path.dirname(path.join(d, name)), {recursive: true});
        fs.writeFileSync(path.join(d, name), content);
      }
      write('own.txt', 'mine\n');
      write('digits.txt', '0123456789');
      write('sub/a.txt', 'a\n');
      write('sub/.hidden', 'hidden\n');
      fs.symlinkSync('/etc', path.join(d, 'sub', 'etc-link'));
      write('mine-index/index.html', '<h1>mine</h1>');
      write('root-index/placeholder', '');
      fs.symlinkSync(support.ROOT_OWNED_FILE, path.join(d, 'root-index', 'index.html'));
      // A dangling link. Root sees nothing there; the kernel check (faked
      // below) refuses it, as it would a link to /root/no-such-file.
      write('probe-index/placeholder', '');
      fs.symlinkSync(path.join(d, 'no-such-dir', 'no-such-file'),
        path.join(d, 'probe-index', 'index.html'));
      write('rmd/doc.Rmd', '# doc\n');
      write('rmd-own/doc.Rmd', '# doc\n');
      write('rmd-own/index.html', '<h1>rmd</h1>');
      write('rmd-broken/doc.Rmd', '# doc\n');
      write('rmd-broken/index.html', '<h1>unseen</h1>');
      write('throws.txt', 'unseen\n');
      fs.symlinkSync(support.ROOT_OWNED_FILE, path.join(d, 'rmd', 'index.html'));
      fs.symlinkSync(support.ROOT_OWNED_FILE, path.join(d, 'link-to-root-file'));
      fs.symlinkSync('/etc', path.join(d, 'link-to-etc'));
      support.mkfifo(path.join(d, 'fifo'));
      // Opening these as the user fails for a reason that isn't "missing"
      // or "not allowed" (faked below).
      write('broken.txt', 'unseen\n');
      write('broken-dir/a.txt', 'a\n');
      write('broken-list/a.txt', 'a\n');
      write('broken-index/index.html', '<h1>unseen</h1>');
      support.giveToTestUser(d);
    });

    // Paths whose open as the user fails with the given code.
    var failures = {};
    // What the kernel says when the user may not search a directory on the
    // way, whether or not the file exists.
    failures[path.join(dir, 'probe-index', 'index.html')] = 'EACCES';
    // What the native open says when it couldn't switch to the user's
    // credentials, as in a container without CAP_SETGID.
    failures[path.join(dir, 'broken.txt')] = 'EPERM';
    failures[path.join(dir, 'broken-dir')] = 'EPERM';
    failures[path.join(dir, 'broken-index', 'index.html')] = 'EPERM';
    failures[path.join(dir, 'rmd-broken', 'index.html')] = 'EPERM';
    // Out of descriptors, while listing.
    var listFailures = {};
    listFailures[path.join(dir, 'broken-list')] = 'EMFILE';

    function failure(table, p) {
      var code = table[p.replace(/\/$/, '')];
      if (!code)
        return null;
      var err: any = new Error(code + ': fake failure, open ' + p);
      err.code = code;
      return Promise.reject(err);
    }

    // Also records every descriptor handed out, to check later that all
    // were closed.
    tracking = Object.create(ownerOnly);
    tracking.openFileAsUser = function(user, p) {
      return failure(failures, p) ||
        ownerOnly.openFileAsUser(user, p).then(function(o) {
          opened.push(o);
          // A stat with no mtime makes send's setHeader() throw.
          if (path.basename(p) === 'throws.txt')
            return {fd: o.fd, stat: {size: o.stat.size}};
          return o;
        });
    };
    tracking.readFileAsUser = function(user, p) {
      return failure(failures, p) || ownerOnly.readFileAsUser(user, p);
    };
    tracking.checkDirectoryAsUser = function(user, p) {
      return failure(failures, p) || ownerOnly.checkDirectoryAsUser(user, p);
    };
    tracking.listDirectoryAsUser = function(user, p) {
      return failure(listFailures, p) || ownerOnly.listDirectoryAsUser(user, p);
    };

    var DirectoryRouter = rewire('../dist/router/directory-router');
    DirectoryRouter.__set__('readAsUser', tracking);
    var username = support.testUserName();
    var router = new DirectoryRouter(dir, username, true, '/u', null, {},
      null, username);

    return support.startRouterServer_p(router).then(function(s) {
      server = s;
      port = server.address().port;
    });
  });

  after(function() {
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    support.releaseFifo(path.join(dir, 'fifo'));
    support.removeFixture(dir);
  });

  describe('serves what the user can read', function() {
    it('a file', function() {
      return get_p('/u/own.txt').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body, 'mine\n');
        assert.strictEqual(r.headers['content-length'], '5');
        assert.ok(r.headers['etag']);
      });
    });

    it('a HEAD request, with no body', function() {
      return support.request_p(port, 'HEAD', '/u/own.txt').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.headers['content-length'], '5');
        assert.strictEqual(r.body, '');
      });
    });

    it('a byte range, read from the descriptor', function() {
      return get_p('/u/digits.txt', {Range: 'bytes=2-4'}).then(function(r) {
        assert.strictEqual(r.status, 206);
        assert.strictEqual(r.body, '234');
      });
    });

    it('a 304 for a conditional GET of an unchanged file', function() {
      return get_p('/u/own.txt').then(function(r) {
        return get_p('/u/own.txt', {'If-None-Match': r.headers['etag']});
      }).then(function(r) {
        assert.strictEqual(r.status, 304);
      });
    });

    it('a trailing-slash redirect for a directory', function() {
      return get_p('/u/sub').then(function(r) {
        assert.strictEqual(r.status, 301);
        assert.strictEqual(r.headers['location'], '/u/sub/');
      });
    });

    it('a directory listing, with a symlink the user cannot follow listed as a file', function() {
      return get_p('/u/sub/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.ok(r.body.indexOf('>a.txt<') >= 0, r.body);
        // Listed, but as a file ("etc-link", not "etc-link/"): that it
        // is a directory is not for this user to know.
        assert.ok(r.body.indexOf('>etc-link<') >= 0, r.body);
        assert.ok(r.body.indexOf('.hidden') < 0, r.body);
      });
    });

    it('an index.html', function() {
      return get_p('/u/mine-index/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body, '<h1>mine</h1>');
      });
    });
  });

  describe('answers 404, as for a missing file, for what the user cannot read', function() {
    it('a symlinked file', function() {
      return get_p('/u/link-to-root-file').then(assertNotFound);
    });

    it('a HEAD request for it, revealing no size', function() {
      return support.request_p(port, 'HEAD', '/u/link-to-root-file')
      .then(function(r) {
        assert.strictEqual(r.status, 404);
        assert.notStrictEqual(r.headers['content-length'],
          String(Buffer.byteLength(rootFileContent)));
      });
    });

    it('a conditional GET for it, instead of a 304', function() {
      return get_p('/u/link-to-root-file', {
        'If-Modified-Since': new Date(Date.now() + 86400000).toUTCString()
      }).then(assertNotFound);
    });

    it('a symlinked directory, without even a redirect', function() {
      return Promise.all([
        get_p('/u/link-to-etc').then(assertNotFound),
        get_p('/u/link-to-etc/').then(assertNotFound),
        get_p('/u/link-to-etc/hosts').then(assertNotFound),
        get_p('/u/sub/etc-link/').then(assertNotFound)
      ]);
    });

    it('a symlinked index.html', function() {
      return get_p('/u/root-index/').then(assertNotFound);
    });

    it('an index.html the user may not look up, instead of a listing', function() {
      // Root sees no file at the link's target, so asking root would fall
      // back to the listing, and tell the user that the target is missing.
      return get_p('/u/probe-index/').then(assertNotFound);
    });

    it('a FIFO, without hanging', function() {
      return get_p('/u/fifo').then(assertNotFound);
    });
  });

  describe('when opening as the user fails for another reason', function() {
    var logError;

    beforeEach(function() {
      logError = sinon.spy(logger, 'error');
    });

    afterEach(function() {
      logError.restore();
    });

    // The visitor still gets a plain 404, but the admin gets an error in the
    // log that names the path and the code.
    function assertNotFoundAndLogged(code, relPath) {
      return function(r) {
        assertNotFound(r);
        var logged = logError.getCalls().some(function(call) {
          var msg = String(call.args[0]);
          return msg.indexOf(path.join(dir, relPath)) >= 0 &&
            msg.indexOf(code) >= 0;
        });
        assert.ok(logged, 'no error logged for ' + relPath + ': ' +
          JSON.stringify(logError.args));
      };
    }

    it('logs an error for a file', function() {
      return get_p('/u/broken.txt')
        .then(assertNotFoundAndLogged('EPERM', 'broken.txt'));
    });

    it('logs an error for a directory', function() {
      return get_p('/u/broken-dir/')
        .then(assertNotFoundAndLogged('EPERM', 'broken-dir'));
    });

    it('logs an error for a directory listing', function() {
      return get_p('/u/broken-list/')
        .then(assertNotFoundAndLogged('EMFILE', 'broken-list'));
    });

    it('logs an error for an index.html', function() {
      return get_p('/u/broken-index/')
        .then(assertNotFoundAndLogged('EPERM', 'broken-index/index.html'));
    });

    it('answers 404 for a missing file when the user lookup fails', async function() {
      // Nothing needs the user then, so nothing handles the failure either.
      // It must not be reported as an unhandled one.
      var unhandled = [];
      var listeners = process.listeners('unhandledRejection');
      process.removeAllListeners('unhandledRejection');
      process.on('unhandledRejection', err => unhandled.push(err));
      var requireUser = sinon.stub(tracking, 'requireFileUser')
        .rejects(new Error('LDAP is down'));
      try {
        assertNotFound(await get_p('/u/no-such-file'));
        assert.ok(requireUser.called);
        assert.deepStrictEqual(unhandled, []);
      } finally {
        requireUser.restore();
        process.removeAllListeners('unhandledRejection');
        listeners.forEach(l => process.on('unhandledRejection', l));
      }
    });

    it('logs no error for what is only missing or not allowed', function() {
      return Promise.all([
        get_p('/u/no-such-file').then(assertNotFound),
        get_p('/u/link-to-root-file').then(assertNotFound),
        get_p('/u/probe-index/').then(assertNotFound)
      ]).then(function() {
        assert.strictEqual(logError.callCount, 0,
          JSON.stringify(logError.args));
      });
    });
  });

  describe('in an R Markdown directory', function() {
    it('serves an index.html the user can read', function() {
      return get_p('/u/rmd-own/').then(function(r) {
        assert.strictEqual(r.status, 200);
        assert.strictEqual(r.body, '<h1>rmd</h1>');
      });
    });

    it('answers 404 for a symlinked index.html', function() {
      return get_p('/u/rmd/').then(assertNotFound);
    });

    it('logs an error when it fails for another reason', function() {
      var logError = sinon.spy(logger, 'error');
      return get_p('/u/rmd-broken/').then(function(r) {
        assertNotFound(r);
        assert.match(logError.args.join(), /rmd-broken.*EPERM/);
      }).finally(function() { logError.restore(); });
    });
  });

  it('answers 500, instead of hanging, when `send` throws', function() {
    return get_p('/u/throws.txt').then(function(r) {
      assert.strictEqual(r.status, 500);
    });
  });

  // Mocha runs nested blocks in order, so this runs after all of the above.
  describe('afterwards', function() {
    it('has closed every descriptor it opened', function() {
      assert.ok(opened.length > 0);
      return support.waitFor_p(function() {
        return opened.every(support.isClosed);
      }, 2000, 'every descriptor to be closed');
    });
  });
});

describe('DirectoryRouter without a user to read files as', function() {
  var dir;
  var server;

  before(function() {
    dir = support.makeFixture(function(d) {
      fs.symlinkSync(support.ROOT_OWNED_FILE, path.join(d, 'link-to-root-file'));
    });
    var DirectoryRouter = require('../dist/router/directory-router');
    var router = new DirectoryRouter(dir, 'shiny', true, '/s', null, {});
    return support.startRouterServer_p(router).then(function(s) {
      server = s;
    });
  });

  after(function() {
    if (server) {
      server.closeAllConnections();
      server.close();
    }
    support.removeFixture(dir);
  });

  it('reads files as the server itself, wherever symlinks lead', function() {
    return support.request_p(server.address().port, 'GET', '/s/link-to-root-file')
    .then(function(r) {
      assert.strictEqual(r.status, 200);
      assert.strictEqual(r.body, fs.readFileSync(support.ROOT_OWNED_FILE, 'utf8'));
    });
  });
});
