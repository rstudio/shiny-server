/*
 * test/read-as-user-root.js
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

// The kernel check in lib/core/read-as-user.ts and user-file-helper.ts, which
// only works as root on Linux. Skipped anywhere else. CI runs this file as root.
//
// Acts for the `nobody` user, which every Linux system has.

var assert = require('assert');
var child_process = require('child_process');
var fs = require('fs');
var path = require('path');
var support = require('./support/read-as-user');

var SUPPLEMENTARY_GID = 4242;  // A group nobody is not in.

var readAsUser = require('../lib/core/read-as-user');
var { userFiles } = require('../lib/core/user-files');

function assertRejectsWithCode_p(promise, code) {
  return promise.then(function(opened) {
    if (opened && opened.fs)
      readAsUser.closeQuietly(opened);
    assert.fail('Expected rejection with ' + code);
  }, function(err) {
    assert.strictEqual(err.code, code, err.message);
  });
}

function hasCommand(name) {
  try {
    child_process.execFileSync('sh', ['-c', 'command -v ' + name]);
    return true;
  } catch (err) {
    return false;
  }
}

// The credentials of every thread in this process, from /proc.
function allThreadCredentials() {
  return fs.readdirSync('/proc/self/task').map(function(tid) {
    var status = fs.readFileSync('/proc/self/task/' + tid + '/status', 'utf8');
    return status.split('\n').filter(function(line) {
      return /^(Uid|Gid|Groups|CapEff):/.test(line);
    }).join('\n');
  });
}

describe('read-as-user, kernel check (Linux, as root)', function() {
  var nobody;
  var dir;
  // Every thread's credentials before the first file is opened. Taken here,
  // not in the test that checks them: if that changed the whole
  // process's credentials, a snapshot taken after the earlier tests would
  // already include the damage.
  var credentialsAtStart;
  var groupsAtStart;

  before(async function() {
    if (process.platform !== 'linux' || process.getuid() !== 0)
      this.skip();

    credentialsAtStart = allThreadCredentials();
    groupsAtStart = process.getgroups();

    nobody = await readAsUser.lookupFileUser('nobody');
    assert.ok(nobody, 'no "nobody" user');

    dir = support.makeFixture(function(d) {
      fs.chmodSync(d, 0o755);
      function file(name, content, owner, group, mode) {
        var p = path.join(d, name);
        fs.writeFileSync(p, content);
        fs.chownSync(p, owner, group);
        fs.chmodSync(p, mode);
      }
      file('nobody-file.txt', 'nobody\n', nobody.uid, nobody.gid, 0o600);
      file('root-file.txt', 'root only\n', 0, 0, 0o600);
      file('group-file.txt', 'group\n', 0, nobody.gid, 0o640);
      file('supplementary-file.txt', 'supplementary\n', 0, SUPPLEMENTARY_GID, 0o640);

      fs.mkdirSync(path.join(d, 'private'), 0o700);
      file('private/world-readable.txt', 'hidden by its directory\n', 0, 0, 0o644);

      fs.symlinkSync('/etc/shadow', path.join(d, 'link-to-shadow'));
      fs.symlinkSync('nobody-file.txt', path.join(d, 'link-to-nobody-file'));
      fs.lchownSync(path.join(d, 'link-to-shadow'), nobody.uid, nobody.gid);
      fs.lchownSync(path.join(d, 'link-to-nobody-file'), nobody.uid, nobody.gid);
      fs.linkSync(path.join(d, 'root-file.txt'), path.join(d, 'hardlink-to-root-file'));

      support.mkfifo(path.join(d, 'fifo'));
      fs.chownSync(path.join(d, 'fifo'), nobody.uid, nobody.gid);
    });
  });

  after(function() {
    if (dir)
      support.releaseFifo(path.join(dir, 'fifo'));
    support.removeFixture(dir);
  });

  it('is the check in use', function() {
    assert.ok(readAsUser.kernelCheckAvailable());
  });

  it('opens a file the user owns', function() {
    return readAsUser.readFileAsUser(nobody, path.join(dir, 'nobody-file.txt'))
    .then(function(data) { assert.strictEqual(data.toString(), 'nobody\n'); });
  });

  it('refuses a file only root can read', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(nobody, path.join(dir, 'root-file.txt')),
      'EACCES');
  });

  it('refuses /etc/shadow', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(nobody, '/etc/shadow'), 'EACCES');
  });

  it('refuses a symlink to /etc/shadow', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(nobody, path.join(dir, 'link-to-shadow')),
      'EACCES');
  });

  it('follows a symlink to a file the user can read', function() {
    return readAsUser.readFileAsUser(nobody, path.join(dir, 'link-to-nobody-file'))
    .then(function(data) { assert.strictEqual(data.toString(), 'nobody\n'); });
  });

  it('refuses a hard link to a file only root can read', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(nobody, path.join(dir, 'hardlink-to-root-file')),
      'EACCES');
  });

  it('refuses a world-readable file inside a directory the user cannot search', function() {
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(nobody,
        path.join(dir, 'private', 'world-readable.txt')),
      'EACCES');
  });

  it('applies the primary group', function() {
    return readAsUser.readFileAsUser(nobody, path.join(dir, 'group-file.txt'))
    .then(function(data) { assert.strictEqual(data.toString(), 'group\n'); });
  });

  it('applies supplementary groups, and only those given', function() {
    var withGroup = Object.assign({}, nobody, {
      groups: nobody.groups.concat([SUPPLEMENTARY_GID])
    });
    var p = path.join(dir, 'supplementary-file.txt');
    return readAsUser.readFileAsUser(withGroup, p)
    .then(function(data) {
      assert.strictEqual(data.toString(), 'supplementary\n');
      return assertRejectsWithCode_p(readAsUser.openFileAsUser(nobody, p), 'EACCES');
    });
  });

  it('applies ACLs', function() {
    if (!hasCommand('setfacl'))
      this.skip();
    var p = path.join(dir, 'acl-file.txt');
    fs.writeFileSync(p, 'acl\n');
    fs.chmodSync(p, 0o600);
    child_process.execFileSync('setfacl', ['-m', 'u:nobody:r', p]);
    return readAsUser.readFileAsUser(nobody, p)
    .then(function(data) { assert.strictEqual(data.toString(), 'acl\n'); });
  });

  // Links there lead straight to files the server has open. The helper's own
  // are in test/user-files-root.js.
  describe('through symlinks to the server\'s folder in /proc', function() {
    var secretFd;

    function link(name, target) {
      var p = path.join(dir, name);
      fs.symlinkSync(target, p);
      return p;
    }

    before(function() {
      secretFd = fs.openSync(path.join(dir, 'private', 'world-readable.txt'), 'r');
    });

    after(function() {
      if (secretFd !== undefined)
        fs.closeSync(secretFd);
    });

    it('refuses an open file in a directory the user cannot search', function() {
      return assertRejectsWithCode_p(readAsUser.openFileAsUser(nobody,
        link('proc-fd', `/proc/${process.pid}/fd/${secretFd}`)), 'EACCES');
    });

    it('refuses an open file that has been deleted', function() {
      var p = path.join(dir, 'private', 'deleted.txt');
      fs.writeFileSync(p, 'deleted\n', {mode: 0o644});
      var fd = fs.openSync(p, 'r');
      fs.unlinkSync(p);
      return assertRejectsWithCode_p(readAsUser.openFileAsUser(nobody,
        link('proc-deleted', `/proc/${process.pid}/fd/${fd}`)), 'EACCES')
      .finally(function() { fs.closeSync(fd); });
    });

    it('refuses an open directory in a directory the user cannot search', function() {
      fs.mkdirSync(path.join(dir, 'private', 'sub'), 0o755);
      var fd = fs.openSync(path.join(dir, 'private', 'sub'), 'r');
      return assertRejectsWithCode_p(readAsUser.listDirectoryAsUser(nobody,
        link('proc-dir', `/proc/${process.pid}/fd/${fd}`)), 'EACCES')
      .finally(function() { fs.closeSync(fd); });
    });

    it('refuses the server\'s memory map and descriptor list', function() {
      return assertRejectsWithCode_p(readAsUser.openFileAsUser(nobody,
        link('proc-maps', `/proc/${process.pid}/maps`)), 'EACCES')
      .then(function() {
        return assertRejectsWithCode_p(readAsUser.listDirectoryAsUser(nobody,
          link('proc-fds', `/proc/${process.pid}/fd`)), 'EACCES');
      });
    });
  });

  // The user swaps a private folder for one with a symlink into the helper's
  // /proc/self, back and forth, hoping that the check of the file's real path
  // goes through the symlink. Before OpenWithoutSymlinks, about 1 in 30 tries
  // got in.
  it('refuses a private file while its folder is being swapped', async function() {
    this.timeout(30000);
    var shared = path.join(dir, 'shared');
    var target = path.join(shared, 'private', 'sub');
    fs.mkdirSync(path.join(shared), {recursive: true});
    fs.mkdirSync(path.join(shared, 'private'), 0o700);
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'file'), 'private\n', {mode: 0o644});
    fs.chownSync(shared, nobody.uid, nobody.gid);
    // The helper has the folder open. Find out under which descriptor. One
    // request at a time, so that there is only one helper.
    userFiles.stop();
    var root = {uid: 0, gid: 0, groups: [0]};
    var held = await userFiles.open(root, target);
    var link;
    for (var fd = 0; fd < 64 && !link; fd++) {
      var entries = await userFiles.list(root, '/proc/self/fd/' + fd).catch(() => []);
      if (entries.length === 1 && entries[0].name === 'file')
        link = '/proc/self/fd/' + fd;
    }
    assert.ok(link, 'the helper has the folder open');

    var attacker = child_process.spawn(process.execPath, ['-e', `
      const [shared, link] = process.argv.slice(1);
      process.chdir(shared);
      fs.mkdirSync('mine');
      fs.symlinkSync(link, 'mine/sub');
      console.log('ready');
      for (;;) {
        fs.renameSync('private', 'aside'); fs.renameSync('mine', 'private');
        fs.renameSync('private', 'mine'); fs.renameSync('aside', 'private');
      }`, shared, link],
      {uid: nobody.uid, gid: nobody.gid, stdio: ['ignore', 'pipe', 'inherit']});
    var got = 0;
    try {
      await new Promise(function(resolve) { attacker.stdout.once('data', resolve); });
      for (var i = 0; i < 5000; i++) {
        await readAsUser.openFileAsUser(nobody, link + '/file').then(function(opened) {
          got++;
          readAsUser.closeQuietly(opened);
        }, function() {});
      }
      assert.strictEqual(attacker.exitCode, null, 'the attacker stopped');
    } finally {
      attacker.kill('SIGKILL');
      await userFiles.close(held.file);
    }
    assert.strictEqual(got, 0);
  });

  // Runs `script` in a new server-like process, started through `command`,
  // with `open_p(path)` to open a file as nobody. Returns what it printed.
  function inNewProcess(command, script, file) {
    return child_process.execFileSync(command[0], command.slice(1).concat([
      process.execPath, '-e', `
        const readAsUser = require(process.argv[1]);
        let nobody;
        const open_p = p => readAsUser.openFileAsUser(nobody, p).then(
          () => 'opened', err => err.code);
        (async () => {
          nobody = await readAsUser.lookupFileUser('nobody');
          ${script}
        })();`,
      require.resolve('../lib/core/read-as-user'), file
    ]), {encoding: 'utf8'}).trim();
  }

  it('refuses everything if the kernel is told to keep root\'s capabilities', function() {
    var printed = inNewProcess(['setpriv', '--securebits', '+no_setuid_fixup'],
      'console.log(await open_p(process.argv[2]));', path.join(dir, 'root-file.txt'));
    assert.strictEqual(printed, 'EPERM');
  });

  it('says so when the helper is out of descriptors, rather than refusing', function() {
    // open_p leaves the file open.
    var printed = inNewProcess(['bash', '-c', 'ulimit -n 100; exec "$@"', 'bash'], `
      const codes = new Set();
      for (let i = 0; i < 100; i++) codes.add(await open_p(process.argv[2]));
      console.log([...codes].join());`, path.join(dir, 'nobody-file.txt'));
    assert.strictEqual(printed, 'opened,EMFILE');
  });

  it('refuses a FIFO the user owns, without waiting for a writer', function() {
    this.timeout(2000);
    return assertRejectsWithCode_p(
      readAsUser.openFileAsUser(nobody, path.join(dir, 'fifo')), 'EACCES');
  });

  it('lists a directory the user can read, and refuses one they cannot', function() {
    return readAsUser.listDirectoryAsUser(nobody, dir)
    .then(function(entries) {
      assert.ok(entries.some(function(e) { return e.name === 'nobody-file.txt'; }));
      return assertRejectsWithCode_p(
        readAsUser.listDirectoryAsUser(nobody, path.join(dir, 'private')),
        'EACCES');
    });
  });

  it('serves a large file, and part of one', async function() {
    var content = require('crypto').randomBytes(3 * 1024 * 1024 + 7);
    var file = path.join(dir, 'large.bin');
    fs.writeFileSync(file, content);
    fs.chownSync(file, nobody.uid, nobody.gid);
    fs.chmodSync(file, 0o600);
    var DirectoryRouter = require('../lib/router/directory-router');
    var server = await support.startRouterServer_p(
      new DirectoryRouter(dir, 'nobody', true, '/u', null, {}, null, 'nobody'));
    var url = `http://127.0.0.1:${server.address().port}/u/large.bin`;
    try {
      var get_p = async function(headers) {
        var response = await fetch(url, {headers: headers});
        return [response.status, Buffer.from(await response.arrayBuffer())];
      };
      var [status, body] = await get_p({});
      assert.strictEqual(status, 200);
      assert.ok(body.equals(content));
      [status, body] = await get_p({Range: 'bytes=100000-300000'});
      assert.strictEqual(status, 206);
      assert.ok(body.equals(content.subarray(100000, 300001)));
    } finally {
      server.closeAllConnections();
      server.close();
      fs.unlinkSync(file);
    }
  });

  it('never changes the credentials of any other thread', function() {
    // Many at once, allowed and refused, so that libuv's thread pool is busy
    // with them alongside root's own file I/O.
    var attempts = [];
    for (var i = 0; i < 100; i++) {
      attempts.push(readAsUser.readFileAsUser(nobody, path.join(dir, 'nobody-file.txt')));
      attempts.push(readAsUser.readFileAsUser(nobody, '/etc/shadow').catch(function() {}));
      attempts.push(fs.promises.readFile('/etc/shadow'));
    }
    return Promise.all(attempts).then(function() {
      // New thread-pool threads may have started since; each must match the
      // threads that were there at the start.
      allThreadCredentials().forEach(function(creds) {
        assert.strictEqual(creds, credentialsAtStart[0]);
      });
      credentialsAtStart.forEach(function(creds) {
        assert.strictEqual(creds, credentialsAtStart[0]);
      });
      assert.deepStrictEqual(process.getgroups(), groupsAtStart);
      // Root can still read what only root can read, on the main thread and
      // on the thread pool.
      fs.readFileSync('/etc/shadow');
      return fs.promises.readFile(path.join(dir, 'root-file.txt'));
    });
  });

  it('refuses symlinked files through DirectoryRouter end to end', function() {
    var DirectoryRouter = require('../lib/router/directory-router');
    var router = new DirectoryRouter(dir, 'nobody', true, '/u', null, {},
      null, 'nobody');
    var server;
    return support.startRouterServer_p(router)
    .then(function(s) {
      server = s;
      var port = server.address().port;
      return Promise.all([
        support.request_p(port, 'GET', '/u/link-to-nobody-file'),
        support.request_p(port, 'GET', '/u/link-to-shadow'),
        support.request_p(port, 'GET', '/u/hardlink-to-root-file')
      ]);
    })
    .then(function(results) {
      assert.strictEqual(results[0].status, 200);
      assert.strictEqual(results[0].body, 'nobody\n');
      assert.strictEqual(results[1].status, 404);
      assert.strictEqual(results[2].status, 404);
    })
    .finally(function() {
      if (server) {
        server.closeAllConnections();
        server.close();
      }
    });
  });

  // The reported vulnerability over the whole user_dirs path: a URL, through
  // UserDirsRouter resolving ~user/ShinyApps, down to the kernel check. Proves
  // the router hands the username to DirectoryRouter so files are opened as the
  // home user and not as root. nobody's home is redirected to a fixture we own,
  // keeping nobody's real uid/gid so the kernel acts as the real nobody.
  it('serves a user_dirs home only what the user can read, end to end', function() {
    var rewire = require('rewire');
    var realUserDb = require('../lib/core/user-db');
    var home = support.makeFixture(function(d) {
      fs.chmodSync(d, 0o755);
      var apps = path.join(d, 'ShinyApps');
      fs.mkdirSync(apps, 0o755);
      fs.writeFileSync(path.join(apps, 'own.txt'), 'mine\n');
      fs.chownSync(path.join(apps, 'own.txt'), nobody.uid, nobody.gid);
      fs.symlinkSync('/etc/shadow', path.join(apps, 'link-to-shadow'));
      fs.lchownSync(path.join(apps, 'link-to-shadow'), nobody.uid, nobody.gid);
      // A root-only file in the home, reached through a hard link the way an
      // app could plant one. Same filesystem, so the link is allowed.
      fs.writeFileSync(path.join(apps, 'root-secret.txt'), 'root only\n');
      fs.chmodSync(path.join(apps, 'root-secret.txt'), 0o600);
      fs.linkSync(path.join(apps, 'root-secret.txt'),
        path.join(apps, 'hardlink-to-root'));
    });

    var UserDirsRouter = rewire('../lib/router/user-dirs-router');
    UserDirsRouter.__set__('userDb', Object.assign({}, realUserDb, {
      lookupUser_p: function(name) {
        return realUserDb.lookupUser_p(name).then(function(pw) {
          if (name === 'nobody' && pw)
            return Object.assign({}, pw, {home: home});
          return pw;
        });
      }
    }));

    var router = new UserDirsRouter('/u', [], {}, undefined, false);
    var server;
    return support.startRouterServer_p(router)
    .then(function(s) {
      server = s;
      var port = server.address().port;
      return Promise.all([
        support.request_p(port, 'GET', '/u/nobody/own.txt'),
        support.request_p(port, 'GET', '/u/nobody/link-to-shadow'),
        support.request_p(port, 'GET', '/u/nobody/hardlink-to-root'),
        support.request_p(port, 'GET', '/u/nobody/root-secret.txt')
      ]);
    })
    .then(function(results) {
      assert.strictEqual(results[0].status, 200, 'own.txt');
      assert.strictEqual(results[0].body, 'mine\n');
      assert.strictEqual(results[1].status, 404, 'link-to-shadow');
      assert.strictEqual(results[2].status, 404, 'hardlink-to-root');
      assert.strictEqual(results[3].status, 404, 'root-secret.txt');
    })
    .finally(function() {
      if (server) {
        server.closeAllConnections();
        server.close();
      }
      support.removeFixture(home);
    });
  });
});
