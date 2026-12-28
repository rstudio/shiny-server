/*
 * test/root-path-root.js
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

// What root refuses to open for the access log and in `log_dir`, when the
// path goes through a folder the apps' account can write to. Needs root on
// Linux; skipped anywhere else. `npm run test:root` runs it in Docker.
//
// `daemon` stands for the apps' account (`shiny`).

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const rewire = require('rewire');
const sinon = require('sinon');
const { AppSpec } = require('../lib/worker/app-spec');
const serverInit = require('../lib/server-init');
const support = require('./support/read-as-user');

describe('paths that go through an app-writable folder (Linux, as root)', function() {
  let app, dir, shared, secret, rootPath;

  before(function() {
    if (process.platform !== 'linux' || process.getuid() !== 0)
      this.skip();
    app = support.account('daemon');
  });

  beforeEach(function() {
    rootPath = rewire('../lib/core/root-path');
    dir = support.makeFixture(function(d) {
      fs.chmodSync(d, 0o755);
    });
    // Stands for /var/log/shiny-server, as the packages install it.
    shared = path.join(dir, 'shared');
    fs.mkdirSync(shared);
    fs.chownSync(shared, app.uid, app.gid);
    // Stands for a file of root's, such as /root/.bashrc.
    secret = path.join(dir, 'secret');
    fs.writeFileSync(secret, 'secret\n', {mode: 0o600});
  });

  afterEach(function() {
    support.removeFixture(dir);
  });

  // Runs `script` in Node as the apps' account, as a hostile app could.
  function asApp(script, ...args) {
    child_process.execFileSync(process.execPath, ['-e', script].concat(args),
      {uid: app.uid, gid: app.gid, cwd: '/'});
  }

  function plantSymlink(target, link) {
    asApp('fs.symlinkSync(...process.argv.slice(1))', target, link);
  }

  function errorOf_p(promise) {
    return promise.then(() => undefined, err => err);
  }

  async function append(file, text) {
    const fd = await rootPath.openForAppend(file);
    fs.writeSync(fd, text);
    fs.closeSync(fd);
  }

  function assertSecretUntouched() {
    assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'secret\n');
  }

  describe('access_log', function() {
    let handle;

    afterEach(function() {
      const h = handle;
      handle = null;
      return h && h.shutdown_p();
    });

    // Starts the real server, and sends it one request.
    async function serveOneRequest(accessLog) {
      const config = path.join(dir, 'shiny-server.conf');
      fs.mkdirSync(path.join(dir, 'site'), {recursive: true});
      fs.writeFileSync(config, `run_as daemon;
        access_log ${accessLog} combined;
        server { listen 0 127.0.0.1; log_dir ${shared}; location / { site_dir ${dir}/site; } }`);
      handle = await serverInit.createServer_p(config);
      await new Promise(function(resolve, reject) {
        http.get({
          host: '127.0.0.1',
          port: handle.addresses()[0].port,
          path: '/ping',
          headers: {'User-Agent': '$(id)'},
          agent: false
        }, res => res.resume().on('end', resolve)).on('error', reject);
      });
      await new Promise(resolve => setTimeout(resolve, 200));
    }

    it('works in a folder the app can write to', async function() {
      const log = path.join(shared, 'access.log');
      await serveOneRequest(log);
      assert.match(fs.readFileSync(log, 'utf8'), /GET \/ping.*\$\(id\)/);
      assert.strictEqual(fs.statSync(log).uid, 0);
    });

    it('does not write to a file of root through a planted symlink', async function() {
      const log = path.join(shared, 'access.log');
      plantSymlink(secret, log);
      const err = await errorOf_p(serveOneRequest(log));
      assertSecretUntouched();
      assert.match(err.message, /Could not open the access log.*Refused to follow/);
    });

    it('keeps the old access log when a reload finds a planted symlink', async function() {
      const log = path.join(shared, 'access.log');
      await serveOneRequest(log);
      asApp('fs.renameSync(process.argv[1], process.argv[1] + ".1")', log);
      plantSymlink(secret, log);
      await assert.rejects(handle.reload_p(), /Refused to follow/);
      assertSecretUntouched();
    });
  });

  describe('openForAppend', function() {
    it('does not write to a planted hard link', async function() {
      const log = path.join(shared, 'access.log');
      // As root, because by default (fs.protected_hardlinks) Linux doesn't let
      // the app make this link.
      fs.linkSync(secret, log);
      const err = await errorOf_p(append(log, 'x'));
      assertSecretUntouched();
      assert.match(err.message, /hard link/);
    });

    it('accepts a file with two hard links in a folder only root can change', async function() {
      fs.linkSync(secret, path.join(dir, 'backup'));
      await append(secret, 'more\n');
      assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'secret\nmore\n');
    });

    it('does not create the missing target of a planted symlink', async function() {
      const missing = path.join(dir, 'missing');
      plantSymlink(missing, path.join(shared, 'access.log'));
      const err = await errorOf_p(append(path.join(shared, 'access.log'), 'x'));
      assert.ok(!fs.existsSync(missing));
      assert.strictEqual(err && err.code, 'EACCES');
    });

    it('does not hang on a planted FIFO', async function() {
      const log = path.join(shared, 'access.log');
      asApp('child_process.execFileSync("mkfifo", [process.argv[1]])', log);
      await assert.rejects(append(log, 'x'), /FIFO/);
    });

    it("refuses even root's symlink in the app's folder, and says what to do", async function() {
      const link = path.join(shared, 'access.log');
      fs.symlinkSync(secret, link);
      await assert.rejects(append(link, 'x'), function(err) {
        assert.strictEqual(err.code, 'EACCES');
        assert.ok(err.message.includes(link), err.message);
        assert.match(err.message, /Fix: .*use the path it leads to/);
        // An app may have chosen where it leads.
        assert.ok(!err.message.includes(secret), err.message);
        return true;
      });
      assertSecretUntouched();
    });

    it('refuses a symlink on the way to the file too', async function() {
      fs.symlinkSync(dir, path.join(shared, 'logs'));
      await assert.rejects(append(path.join(shared, 'logs/secret'), 'x'), /Fix: /);
      assertSecretUntouched();
    });

    it("follows another account's symlink in a folder only root can change", async function() {
      const link = path.join(dir, 'link');
      fs.symlinkSync(secret, link);
      fs.lchownSync(link, app.uid, app.gid);
      await append(link, 'more\n');
      assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'secret\nmore\n');
    });

    // In a child process, as `user`, with its output in a pipe.
    function appendAs(user, file) {
      return child_process.spawnSync('bash', ['-c', '"$@" | cat', 'bash',
        'setpriv', '--reuid', String(user.uid), '--regid', String(user.gid),
        '--clear-groups', process.execPath, '-e', `
          require(process.argv[1]).openForAppend(process.argv[2]).then(
            fd => fs.writeSync(fd, 'logged'), err => console.log(err.message));`,
        require.resolve('../lib/core/root-path'), file],
        {encoding: 'utf8', cwd: '/'}).stdout;
    }

    it("follows the app account's symlink to the server's own output, and no other descriptor", function() {
      const root = {uid: 0, gid: 0};
      const link = path.join(shared, 'access.log');
      for (const target of ['/dev/stdout', '/proc/self/fd/1']) {
        plantSymlink(target, link);
        assert.strictEqual(appendAs(root, link), 'logged');
        fs.unlinkSync(link);
      }
      plantSymlink('/proc/self/fd/3', link);
      assert.match(appendAs(root, link), /Refused to follow/);
    });

    it("follows another account's symlink if the server isn't root", function() {
      const link = path.join(shared, 'access.log');
      const target = path.join(dir, 'target');
      const nobody = support.account('nobody');
      fs.writeFileSync(target, '');
      fs.chownSync(target, nobody.uid, nobody.gid);
      plantSymlink(target, link);
      assert.strictEqual(appendAs(nobody, link), '');
      assert.strictEqual(fs.readFileSync(target, 'utf8'), 'logged');
    });

    // Swaps the symlink around the moment it is read.
    async function appendWithSwap(link, before, after) {
      const swap = function(target) {
        asApp('fs.unlinkSync(process.argv[1])', link);
        plantSymlink(target, link);
      };
      let swaps = 0;
      rootPath.__set__('fs', Object.assign({}, fs, {
        readlinkSync: function(p) {
          // /dev/stderr is a symlink too.
          if (path.basename(p) !== path.basename(link)) return fs.readlinkSync(p);
          swaps++;
          swap(before);
          const text = fs.readlinkSync(p);
          swap(after);
          return text;
        }
      }));
      const err = await errorOf_p(append(link, ''));
      assert.strictEqual(swaps, 1);
      return err;
    }

    it('follows only the text it checked, even if the symlink is swapped', async function() {
      const link = path.join(shared, 'access.log');
      plantSymlink('/dev/stderr', link);
      assert.match((await appendWithSwap(link, secret, '/dev/stderr')).message,
        /Refused to follow/);
      // The harmless text was read, so that is where it goes. Following the name
      // again would find a file that doesn't exist, and create it.
      const missing = path.join(dir, 'missing');
      assert.strictEqual(await appendWithSwap(link, '/dev/stderr', missing), undefined);
      assert.ok(!fs.existsSync(missing));
    });
  });

  describe('an app log in a nested log_dir', function() {
    let logDir, logFile;

    beforeEach(function() {
      logDir = path.join(shared, 'app1');
      logFile = path.join(logDir, 'app.log');
    });

    async function createLog() {
      const appWorker = rewire('../lib/worker/app-worker');
      appWorker.__set__('root_path_1', rootPath);
      const spec = new AppSpec('/srv/app', 'daemon', '/', logDir, {
        logAsUser: false,
        appDefaults: {logFileMode: '640'}
      });
      const stream = await appWorker.__get__('createLogFile')(app, spec, logFile);
      await new Promise(resolve => stream.end('output\n', resolve));
    }

    it('is created, folder included', async function() {
      await createLog();
      assert.strictEqual(fs.readFileSync(logFile, 'utf8'), 'output\n');
      assert.strictEqual(fs.statSync(logDir).uid, app.uid);
      assert.strictEqual(fs.statSync(logFile).uid, app.uid);
    });

    it('is not created where a symlink planted for the folder leads', async function() {
      // Stands for /etc/cron.d.
      const target = path.join(dir, 'root-folder');
      fs.mkdirSync(target);
      plantSymlink(target, logDir);
      const err = await errorOf_p(createLog());
      assert.deepStrictEqual(fs.readdirSync(target), []);
      assert.strictEqual(err && err.code, 'EACCES');
    });

    it('stays in the folder that was checked, even if it is then swapped', async function() {
      const target = path.join(dir, 'root-folder');
      fs.mkdirSync(target);
      fs.mkdirSync(logDir);
      const real = rootPath.__get__('fs_promises');
      rootPath.__set__('fs_promises', Object.assign({}, real, {
        open: function(...args) {
          asApp('fs.renameSync(process.argv[1], process.argv[1] + ".moved")', logDir);
          plantSymlink(target, logDir);
          return real.open(...args);
        }
      }));
      await createLog();
      assert.deepStrictEqual(fs.readdirSync(target), []);
      assert.deepStrictEqual(fs.readdirSync(logDir + '.moved'), ['app.log']);
    });

    it("does not give away another folder of root's, swapped in for the new one", async function() {
      const other = path.join(shared, 'roots');
      fs.mkdirSync(other);
      fs.writeFileSync(path.join(other, 'file'), '');
      const realFs = rootPath.__get__('fs');
      rootPath.__set__('fs', Object.assign({}, realFs, {
        mkdirSync: function(p, mode) {
          realFs.mkdirSync(p, mode);
          asApp(`const [a, b] = process.argv.slice(1);
            fs.rmdirSync(a); fs.renameSync(b, a);`, logDir, other);
        }
      }));
      const logError = sinon.stub(logger, 'error');
      try {
        await createLog();
        assert.match(logError.args.join('\n'), /not the folder that was just created/);
      } finally {
        logError.restore();
      }
      assert.strictEqual(fs.statSync(logDir).uid, 0);
    });
  });

  describe('bookmark_state_dir', function() {
    let bookmarks, userFolder;

    beforeEach(function() {
      bookmarks = path.join(shared, 'bookmarks');
      userFolder = path.join(bookmarks, 'daemon');
    });

    function createBookmarks() {
      const appWorker = rewire('../lib/worker/app-worker');
      appWorker.__set__('root_path_1', rootPath);
      return appWorker.__get__('createBookmarkStateDirectory')(bookmarks, 'daemon', app);
    }

    function describeFolder(p) {
      const stat = fs.lstatSync(p);
      return [stat.isDirectory(), stat.uid, stat.gid, stat.mode & 0o777];
    }

    it('is created, with a private folder for the account', async function() {
      await createBookmarks();
      await createBookmarks();  // Already there: nothing to do.
      assert.deepStrictEqual(describeFolder(bookmarks), [true, 0, 0, 0o711]);
      assert.deepStrictEqual(describeFolder(userFolder), [true, app.uid, app.gid, 0o700]);
    });

    it("does not give away a folder of root's, linked in place of the new one", async function() {
      const target = path.join(dir, 'root-folder');
      fs.mkdirSync(target);
      fs.mkdirSync(bookmarks);
      fs.chownSync(bookmarks, app.uid, app.gid);
      // Swap as soon as the new folder is there, whichever call makes it.
      const swap = function() {
        asApp(`const [target, p] = process.argv.slice(1);
          fs.rmdirSync(p); fs.symlinkSync(target, p);`, target, userFolder);
      };
      const realFs = rootPath.__get__('fs');
      rootPath.__set__('fs', Object.assign({}, realFs, {
        mkdirSync: function(p, mode) {
          realFs.mkdirSync(p, mode);
          swap();
        }
      }));
      const realMkdir = fs.promises.mkdir;
      fs.promises.mkdir = async function(p, mode) {
        await realMkdir(p, mode);
        swap();
      };
      let err;
      try {
        err = await errorOf_p(createBookmarks());
      } finally {
        fs.promises.mkdir = realMkdir;
      }
      assert.strictEqual(fs.statSync(target).uid, 0);
      assert.ok(fs.lstatSync(userFolder).isSymbolicLink(), 'the swap happened');
      // The app didn't get a bookmark folder, or was refused.
      if (err) assert.match(err.message, /replaced|Refused/);
    });

    it('is not created where a symlink made by an app leads', async function() {
      const target = path.join(dir, 'root-folder');
      fs.mkdirSync(target);
      plantSymlink(target, bookmarks);
      const err = await errorOf_p(createBookmarks());
      assert.deepStrictEqual(fs.readdirSync(target), []);
      assert.strictEqual(err && err.code, 'EACCES');
    });
  });
});
