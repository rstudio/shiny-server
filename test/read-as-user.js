/*
 * test/read-as-user.js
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

// lib/core/read-as-user.ts without root: the owner-only fallback on every
// platform, and the kernel check's refusal to run without root on Linux.
// The kernel check itself, which needs root, is in test/read-as-user-root.js.

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var support = require('./support/read-as-user');

function assertRejectsWithCode_p(promise, code) {
  return promise.then(function() {
    assert.fail('Expected rejection with ' + code);
  }, function(err) {
    assert.strictEqual(err.code, code, err.message);
  });
}

describe('read-as-user, owner-only fallback', function() {
  var readAsUser = support.ownerOnlyReadAsUser();
  var user;
  var dir;

  before(async function() {
    user = await readAsUser.lookupFileUser(support.testUserName());
    dir = support.makeFixture(function(d) {
      fs.writeFileSync(path.join(d, 'own.txt'), 'mine\n');
      fs.mkdirSync(path.join(d, 'sub'));
      fs.writeFileSync(path.join(d, 'sub', 'a.txt'), 'a\n');
      fs.symlinkSync(support.ROOT_OWNED_FILE, path.join(d, 'link-to-root-file'));
      fs.symlinkSync('/etc', path.join(d, 'link-to-etc'));
      fs.symlinkSync('own.txt', path.join(d, 'link-to-own'));
      fs.symlinkSync('/etc', path.join(d, 'sub', 'etc-link'));
      support.mkfifo(path.join(d, 'fifo'));
      support.giveToTestUser(d);
    });
  });

  after(function() {
    support.releaseFifo(path.join(dir, 'fifo'));
    support.removeFixture(dir);
  });

  it('reads a file the user owns', function() {
    return readAsUser.readFileAsUser(user, path.join(dir, 'own.txt'))
    .then(function(data) {
      assert.strictEqual(data.toString(), 'mine\n');
    });
  });

  it('follows a symlink to a file the user owns', function() {
    return readAsUser.readFileAsUser(user, path.join(dir, 'link-to-own'))
    .then(function(data) {
      assert.strictEqual(data.toString(), 'mine\n');
    });
  });

  it('refuses a symlink to a file the user does not own, even a world-readable one', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(user, path.join(dir, 'link-to-root-file')),
      'EACCES');
  });

  it('lets root open anything', function() {
    var root = {name: 'root', uid: 0, gid: 0, groups: [0]};
    return readAsUser.readFileAsUser(root, support.ROOT_OWNED_FILE)
    .then(function(data) {
      assert.ok(data.length > 0);
    });
  });

  it('refuses a directory when asked for a file, and a file when asked for a directory', function() {
    return Promise.all([
      assertRejectsWithCode_p(
        readAsUser.openFileAsUser(user, path.join(dir, 'sub')), 'EACCES'),
      assertRejectsWithCode_p(
        readAsUser.openDirectoryAsUser(user, path.join(dir, 'own.txt')),
        'ENOTDIR')
    ]);
  });

  it('refuses a FIFO the user owns, without waiting for a writer', function() {
    this.timeout(2000);
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(user, path.join(dir, 'fifo')), 'EACCES');
  });

  it('reports a missing file as ENOENT', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(user, path.join(dir, 'missing')), 'ENOENT');
  });

  it('lists a directory, reporting symlinks as symlinks rather than following them', function() {
    return readAsUser.listDirectoryAsUser(user, path.join(dir, 'sub'))
    .then(function(entries) {
      var byName = {};
      entries.forEach(function(e) { byName[e.name] = e; });
      assert.deepStrictEqual(Object.keys(byName).sort(), ['a.txt', 'etc-link']);
      assert.ok(byName['a.txt'].isFile());
      assert.ok(byName['etc-link'].isSymbolicLink());
      assert.ok(!byName['etc-link'].isDirectory());
    });
  });

  it('refuses to list a symlinked directory the user does not own', function() {
    return assertRejectsWithCode_p(
      readAsUser.listDirectoryAsUser(user, path.join(dir, 'link-to-etc')),
      'EACCES');
  });

  it('closes the descriptor when it refuses a file', function() {
    // No sockets or other activity in this test, so the number of open
    // descriptors should not change.
    function openCount() { return fs.readdirSync('/dev/fd').length; }
    var before = openCount();
    var attempts = [];
    for (var i = 0; i < 50; i++) {
      attempts.push(assertRejectsWithCode_p(
        readAsUser.openFileAsUser(user, path.join(dir, 'link-to-root-file')),
        'EACCES'));
      attempts.push(assertRejectsWithCode_p(
        readAsUser.openFileAsUser(user, path.join(dir, 'fifo')), 'EACCES'));
    }
    return Promise.all(attempts).then(function() {
      assert.strictEqual(openCount(), before);
    });
  });
});

describe('read-as-user, kernel check without root (Linux)', function() {
  var posix = require('../build/Release/posix');
  var readAsUser = require('../lib/core/read-as-user');
  var dir;

  before(function() {
    if (process.platform !== 'linux' || process.getuid() === 0)
      this.skip();
    dir = support.makeFixture(function(d) {
      fs.writeFileSync(path.join(d, 'own.txt'), 'mine\n');
    });
  });

  after(function() {
    support.removeFixture(dir);
  });

  it('is the check in use on Linux', function() {
    assert.ok(readAsUser.kernelCheckAvailable());
  });

  it('refuses everything without root, even the caller\'s own file', async function() {
    // Changing a thread's groups needs root, so the switch fails, and the
    // open must not go ahead with the original credentials.
    var me = await readAsUser.lookupFileUser(os.userInfo().username);
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(me, path.join(dir, 'own.txt')), 'EPERM');
  });

  it('rejects malformed arguments', function() {
    function noop() {}
    var bad = [
      [],
      ['/etc/hosts', 0, 0, [0], false],                    // no callback
      ['/etc/hosts', 0, 0, [0], false, noop, 'extra'],
      [42, 0, 0, [0], false, noop],                        // path not a string
      ['', 0, 0, [0], false, noop],                        // empty path
      ['/etc/hosts\0x', 0, 0, [0], false, noop],          // NUL in path
      ['/etc/hosts', -1, 0, [0], false, noop],             // uid -1
      ['/etc/hosts', 0xFFFFFFFF, 0, [0], false, noop],     // uid "no id"
      ['/etc/hosts', 1.5, 0, [0], false, noop],            // uid not whole
      ['/etc/hosts', '0', 0, [0], false, noop],            // uid a string
      ['/etc/hosts', 0, 0xFFFFFFFF, [0], false, noop],     // gid "no id"
      ['/etc/hosts', 0, 0, [0xFFFFFFFF], false, noop],     // group "no id"
      ['/etc/hosts', 0, 0, ['0'], false, noop],            // group a string
      ['/etc/hosts', 0, 0, 0, false, noop],                // groups not array
      ['/etc/hosts', 0, 0, [0], 'yes', noop]               // directory not bool
    ];
    bad.forEach(function(args) {
      assert.throws(function() {
        posix.openAsUser.apply(null, args);
      }, TypeError, JSON.stringify(args));
    });
  });
});
