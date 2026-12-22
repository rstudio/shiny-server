/*
 * test/app-log-root.js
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

// App logs in `log_dir`, such as /var/log/shiny-server, which root creates in
// a folder the run_as account can write to. Needs root on Linux; skipped
// anywhere else. `npm run test:root` runs it in Docker.
//
// `daemon` stands for the run_as account (`shiny`), and `nobody` for another.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const rewire = require('rewire');
const sinon = require('sinon');
const { AppSpec } = require('../lib/worker/app-spec');
const { Transport } = require('../lib/transport/tcp');
const SimpleEventBus = require('../lib/events/simple-event-bus');
const fsutil = require('../lib/core/fsutil');
const posix = require('../build/Release/posix');
const support = require('./support/read-as-user');

// The real version, not a made-up one: this file loads before
// test/app-worker.js, whose rewired app-worker keeps whatever it finds.
require('../lib/core/version');

describe('app logs in log_dir (Linux, as root)', function() {
  let runAs, dir, logDir, logFile, secret, appWorker;

  before(function() {
    if (process.platform !== 'linux' || process.getuid() !== 0)
      this.skip();
    runAs = posix.getpwnam('daemon');
  });

  beforeEach(function() {
    appWorker = rewire('../lib/worker/app-worker');
    dir = support.makeFixture(function(d) {
      fs.chmodSync(d, 0o755);
    });
    logDir = path.join(dir, 'log');
    logFile = path.join(logDir, 'app.log');
    // Stands for /etc/shadow.
    secret = path.join(dir, 'secret');
    fs.writeFileSync(secret, 'secret\n', {mode: 0o600});
  });

  afterEach(function() {
    support.removeFixture(dir);
  });

  // As the packages install it.
  function makeLogDir() {
    fs.mkdirSync(logDir);
    fs.chownSync(logDir, runAs.uid, runAs.gid);
  }

  async function create(file) {
    const spec = new AppSpec('/srv/app', 'daemon', '/', logDir, {
      logAsUser: false,
      appDefaults: {logFileMode: '640'}
    });
    const stream = await appWorker.__get__('createLogFile')(runAs, spec, file || logFile);
    await new Promise(resolve => stream.end('app output\n', resolve));
  }

  function assertOwnedBy(p, user, mode) {
    const stat = fs.lstatSync(p);
    assert.deepStrictEqual(
      [stat.uid, stat.gid, stat.mode & 0o777], [user.uid, user.gid, mode]);
  }

  function assertSecretUntouched() {
    assertOwnedBy(secret, {uid: 0, gid: 0}, 0o600);
    assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'secret\n');
  }

  // Runs `script` in Node as the run_as account, as a hostile app could, with
  // `args` in process.argv.slice(1). Resolves to what it printed.
  function asRunAs_p(script, args) {
    return new Promise(function(resolve, reject) {
      child_process.execFile(process.execPath, ['-e', script].concat(args),
        {uid: runAs.uid, gid: runAs.gid, cwd: '/'},
        (err, stdout) => err ? reject(err) : resolve(stdout));
    });
  }

  function plantSymlink_p(target, link) {
    return asRunAs_p('fs.symlinkSync(...process.argv.slice(1))', [target, link]);
  }

  // The error from `promise`, or undefined if it succeeded. Lets a test check
  // the damage first, so a failure shows what the attack achieved.
  function errorOf_p(promise) {
    return promise.then(() => undefined, err => err);
  }

  it('creates the log and gives it to the run_as account', async function() {
    makeLogDir();
    await create();
    assertOwnedBy(logFile, runAs, 0o640);
    assert.strictEqual(fs.readFileSync(logFile, 'utf8'), 'app output\n');
  });

  it('creates a missing log folder and gives it to the run_as account', async function() {
    await create();
    assertOwnedBy(logDir, runAs, 0o755);
    assertOwnedBy(logFile, runAs, 0o640);
  });

  it('works in a log folder only root can use', async function() {
    fs.mkdirSync(logDir, 0o700);
    await create();
    assertOwnedBy(logDir, {uid: 0, gid: 0}, 0o700);
    assertOwnedBy(logFile, runAs, 0o640);
    assert.strictEqual(
      await fsutil.safeTail_p(logFile, 8192, undefined, 'daemon'), 'app output\n');
  });

  it('does not give away a root-owned file through a planted symlink', async function() {
    makeLogDir();
    await plantSymlink_p(secret, logFile);
    const err = await errorOf_p(create());
    assertSecretUntouched();
    assert.strictEqual(err && err.code, 'EEXIST');
  });

  it('does not create the missing target of a planted symlink', async function() {
    makeLogDir();
    const missing = path.join(dir, 'missing');
    await plantSymlink_p(missing, logFile);
    const err = await errorOf_p(create());
    assert.ok(!fs.existsSync(missing));
    assert.strictEqual(err && err.code, 'EEXIST');
  });

  it('does not give away a root-owned file through a planted hard link', async function() {
    makeLogDir();
    // As root, because by default (fs.protected_hardlinks) Linux doesn't let
    // the run_as account make this link.
    fs.linkSync(secret, logFile);
    const err = await errorOf_p(create());
    assertSecretUntouched();
    assert.strictEqual(err && err.code, 'EEXIST');
  });

  it('does not give away a folder swapped in for the new log folder', async function() {
    // The run_as account replaces the log folder with a symlink right after
    // root makes it.
    const target = path.join(dir, 'root-folder');
    fs.mkdirSync(target);
    const rootPath = rewire('../lib/core/root-path');
    rootPath.__set__('fs', Object.assign({}, fs, {
      mkdirSync: function(p, mode) {
        fs.mkdirSync(p, mode);
        fs.rmdirSync(p);
        fs.symlinkSync(target, p);
      }
    }));
    appWorker.__set__('root_path_1', rootPath);
    await assert.rejects(create());
    assertOwnedBy(target, {uid: 0, gid: 0}, 0o755);
    assert.deepStrictEqual(fs.readdirSync(target), []);
  });

  it('says so when error pages will have no excerpt, because chown failed', async function() {
    makeLogDir();
    const realFs = appWorker.__get__('fs_promises');
    const rootPath = rewire('../lib/core/root-path');
    appWorker.__set__('root_path_1', rootPath);
    rootPath.__set__('fs_promises', Object.assign({}, realFs, {
      open: async function() {
        const handle = await realFs.open.apply(realFs, arguments);
        handle.chown = () => Promise.reject(new Error('EPERM'));
        return handle;
      }
    }));
    const logError = sinon.spy(logger, 'error');
    try {
      await create();
      assert.match(logError.args.join('\n'), /EPERM.*excerpt.*log_as_user/);
    } finally {
      logError.restore();
    }
    assert.strictEqual(await fsutil.safeTail_p(logFile, 8192, undefined, 'daemon'), '');
  });

  it('does not change /dev/null, which stands for no log', async function() {
    const before = fs.statSync('/dev/null');
    try {
      await create('/dev/null');
      const after = fs.statSync('/dev/null');
      assert.deepStrictEqual(
        [after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
    } finally {
      fs.chownSync('/dev/null', before.uid, before.gid);
      fs.chmodSync('/dev/null', before.mode & 0o777);
    }
  });

  it('does not show a root-owned file on error pages', async function() {
    makeLogDir();
    fs.symlinkSync(secret, logFile);
    assert.strictEqual(await fsutil.safeTail_p(logFile, 8192, undefined, 'daemon'), '');
    fs.unlinkSync(logFile);
    fs.linkSync(secret, logFile);
    assert.strictEqual(await fsutil.safeTail_p(logFile, 8192, undefined, 'daemon'), '');
  });

  it('does not hang on a FIFO planted in place of the log', async function() {
    makeLogDir();
    support.mkfifo(logFile);
    try {
      const timeout = new Promise(resolve => setTimeout(resolve, 1000, 'hung'));
      assert.strictEqual(await Promise.race([
        fsutil.safeTail_p(logFile, 8192, undefined, 'daemon'), timeout
      ]), '');
    } finally {
      support.releaseFifo(logFile);
    }
  });

  it('does not even open what a planted symlink leads to', async function() {
    makeLogDir();
    // Opening a FIFO for reading lets a waiting writer through, so this shows
    // whether root opened it.
    const fifo = path.join(dir, 'fifo');
    support.mkfifo(fifo);
    fs.symlinkSync(fifo, logFile);
    const writer = child_process.spawn('bash', ['-c', 'echo waiting; exec 3> "$0"', fifo]);
    try {
      await new Promise(resolve => writer.stdout.once('data', resolve));
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.strictEqual(await fsutil.safeTail_p(logFile, 8192, undefined, 'daemon'), '');
      await new Promise(resolve => setTimeout(resolve, 200));
      assert.strictEqual(writer.exitCode, null, 'the FIFO was opened');
    } finally {
      writer.kill();
    }
  });

  // The whole attack, with nothing about the log's name given away. The name
  // is <app>-<run_as>-<second>-<port>.log, so the run_as account plants a link
  // for every port the system may pick, for the seconds in which it then makes
  // the server launch an app.
  it('withstands links planted for every possible log name', async function() {
    this.timeout(60000);
    makeLogDir();
    const appDir = path.join(dir, 'app');
    fs.mkdirSync(appDir);
    const fakeR = path.join(dir, 'fake-r.sh');
    fs.writeFileSync(fakeR, '#!/bin/bash\ncat > /dev/null\n');
    fs.chmodSync(fakeR, 0o755);

    const planted = JSON.parse(await asRunAs_p(`
      const [target, logDir] = process.argv.slice(1);
      const [low, high] = fs.readFileSync(
        '/proc/sys/net/ipv4/ip_local_port_range', 'utf8').trim().split(/\\s+/).map(Number);
      const two = n => String(n).padStart(2, '0');
      const start = Math.ceil(Date.now() / 1000) + 6;
      let links = 0;
      for (let second = start; second < start + 2; second++) {
        const d = new Date(second * 1000);
        const stamp = d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) +
          '-' + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
        for (let port = low; port <= high; port++, links++)
          fs.symlinkSync(target, logDir + '/app-daemon-' + stamp + '-' + port + '.log');
      }
      console.log(JSON.stringify({start: start * 1000, links}));
    `, [secret, logDir]));
    assert.ok(Date.now() < planted.start, 'planting the links took too long');
    await new Promise(resolve => setTimeout(resolve, planted.start - Date.now() + 100));

    // From here on it is all the server's own code: it picks the port and the
    // name, creates the log and starts the app through `su`.
    appWorker.__set__('rprog', fakeR);
    const Scheduler = rewire('../lib/scheduler/scheduler');
    Scheduler.__set__('app_worker', appWorker);
    const spec = new AppSpec(appDir, 'daemon', '/', logDir, {
      mode: 'shiny',
      logAsUser: false,
      appDefaults: {logFileMode: '640', bookmarkStateDir: ''}
    });
    const scheduler = new Scheduler(new SimpleEventBus(), spec);
    scheduler.setTransport(new Transport());
    const err = await errorOf_p(scheduler.spawnWorker(spec, {}).promise);

    // The launch used one of the planted names, and made no new one.
    assert.strictEqual(fs.readdirSync(logDir).length, planted.links);
    assertSecretUntouched();
    await assert.rejects(asRunAs_p(
      'fs.readFileSync(process.argv[1])', [secret]), /EACCES/);
    assert.strictEqual(err && err.code, 'EEXIST');
  });
});
