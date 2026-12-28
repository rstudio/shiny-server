/*
 * test/user-log-root.js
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

// App logs in a user's ~/ShinyApps/log (lib/core/user-log.ts), with the real
// kernel checks, which only work as root on Linux. Skipped anywhere else. CI
// runs this file as root.
//
// `nobody` stands for the home directory's owner, and `daemon` for a fixed
// run_as account such as `shiny`.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const rewire = require('rewire');
const sinon = require('sinon');
const { AppSpec } = require('../lib/worker/app-spec');
const { Transport } = require('../lib/transport/tcp');
const readAsUser = require('../lib/core/read-as-user');
const userLog = require('../lib/core/user-log');
const { userFiles } = require('../lib/core/user-files');
const support = require('./support/read-as-user');

const SECONDARY_GID = 4242;  // A group neither account is in.

if (!global['SHINY_SERVER_VERSION'])
  global['SHINY_SERVER_VERSION'] = '0.0.0.0';

describe('user logs (Linux, as root)', function() {
  let owner, runAs, home, apps, logDir, logFile;

  before(async function() {
    if (process.platform !== 'linux' || process.getuid() !== 0)
      this.skip();
    owner = await readAsUser.lookupFileUser('nobody');
    runAs = support.account('daemon');
  });

  beforeEach(function() {
    home = support.makeFixture(function(d) {
      fs.chmodSync(d, 0o755);
      fs.mkdirSync(path.join(d, 'ShinyApps', 'app'), {recursive: true});
      support.giveToTestUser(d);
      fs.chownSync(d, owner.uid, owner.gid);
      fs.chownSync(path.join(d, 'ShinyApps'), owner.uid, owner.gid);
    });
    apps = path.join(home, 'ShinyApps');
    logDir = path.join(apps, 'log');
    logFile = path.join(logDir, 'app.log');
  });

  afterEach(function() {
    support.removeFixture(home);
  });

  async function create(user) {
    const log = await userLog.createUserLog(user || owner, runAs.uid, logFile, 0o640);
    await end(log);
  }

  function end(log) {
    return new Promise(resolve => log.on('close', resolve).end());
  }

  function write(log, text) {
    return new Promise((resolve, reject) =>
      log.write(text, err => err ? reject(err) : resolve()));
  }

  function assertOwnedBy(p, user) {
    const stat = fs.lstatSync(p);
    assert.deepStrictEqual([stat.uid, stat.gid], [user.uid, user.gid]);
  }

  it('creates the folder and the file as the home directory\'s owner', async function() {
    await create();
    assertOwnedBy(logDir, owner);
    assertOwnedBy(logFile, owner);
    assert.strictEqual(fs.statSync(logFile).mode & 0o777, 0o640);
  });

  it('uses the owner\'s secondary groups', async function() {
    // The home directory can only be entered through a secondary group.
    fs.chownSync(home, 0, SECONDARY_GID);
    fs.chmodSync(home, 0o750);
    await assert.rejects(create(), {code: 'EACCES'});
    await create(Object.assign({}, owner, {
      groups: owner.groups.concat([SECONDARY_GID])
    }));
    assertOwnedBy(logFile, owner);
  });

  it('gives a folder an older version gave to the run_as account to the owner', async function() {
    fs.mkdirSync(logDir);
    fs.chownSync(logDir, runAs.uid, runAs.gid);
    fs.writeFileSync(path.join(logDir, 'old.log'), 'old\n');
    fs.chownSync(path.join(logDir, 'old.log'), runAs.uid, runAs.gid);
    await create();
    assertOwnedBy(logDir, owner);
    assertOwnedBy(logFile, owner);
    // Files in it are left as they were.
    assertOwnedBy(path.join(logDir, 'old.log'), runAs);
  });

  it('leaves a folder that belongs to anyone else alone', async function() {
    fs.mkdirSync(logDir);
    await assert.rejects(create(), {code: 'EACCES'});
    assertOwnedBy(logDir, {uid: 0, gid: 0});
  });

  it('does not change the owner of a folder that log is a symlink to', async function() {
    const target = path.join(home, 'run-as-folder');
    fs.mkdirSync(target);
    fs.chownSync(target, runAs.uid, runAs.gid);
    fs.symlinkSync(target, logDir);
    await assert.rejects(create(), {code: 'EACCES'});
    assertOwnedBy(target, runAs);
  });

  it('does not change a log folder reached through a symlinked ShinyApps', async function() {
    // ~/ShinyApps -> the run_as account's own folder, which has a log/.
    const other = path.join(home, 'run-as-home');
    fs.mkdirSync(path.join(other, 'log'), {recursive: true});
    fs.chownSync(other, runAs.uid, runAs.gid);
    fs.chownSync(path.join(other, 'log'), runAs.uid, runAs.gid);
    fs.rmSync(apps, {recursive: true});
    fs.symlinkSync(other, apps);
    await assert.rejects(create(), {code: 'EACCES'});
    assertOwnedBy(path.join(other, 'log'), runAs);
  });

  it('refuses a name that is already there, such as a planted symlink', async function() {
    const target = path.join(home, 'target');
    fs.writeFileSync(target, 'before');
    fs.chownSync(target, owner.uid, owner.gid);
    fs.mkdirSync(logDir);
    fs.chownSync(logDir, owner.uid, owner.gid);
    fs.symlinkSync(target, logFile);
    await assert.rejects(create(), {code: 'EEXIST'});
    fs.unlinkSync(logFile);
    fs.symlinkSync(path.join(home, 'missing'), logFile);
    await assert.rejects(create(), {code: 'EEXIST'});
    assert.ok(!fs.existsSync(path.join(home, 'missing')));
  });

  // On NFS with root_squash, root has no special rights over the files. Root
  // without these capabilities is in the same position.
  ['fowner', 'dac_override,-dac_read_search'].forEach(function(caps) {
    it('needs no special rights of root\'s (without ' + caps + ')', function() {
      fs.chmodSync(apps, 0o700);
      fs.mkdirSync(logDir);
      fs.chownSync(logDir, owner.uid, owner.gid);
      const script = `
        require('./lib/core/log');
        require('./lib/core/read-as-user').lookupFileUser('nobody')
          .then(user => require('./lib/core/user-log')
            .createUserLog(user, ${runAs.uid}, ${JSON.stringify(logFile)}, 0o640))
          .then(log => log.end())
          .catch(err => { console.error(err); process.exit(1); });`;
      child_process.execFileSync('setpriv', [
        '--bounding-set=-' + caps, '--inh-caps=-' + caps,
        process.execPath, '-e', script
      ], {cwd: path.join(__dirname, '..'), stdio: 'pipe'});
      assertOwnedBy(logFile, owner);
      assert.strictEqual(fs.statSync(logFile).mode & 0o777, 0o640);
    });
  });

  it('refuses a log folder that is a link into the server\'s /proc folder', async function() {
    // A folder anyone may write to, inside one the owner can't enter.
    const hidden = path.join(home, 'hidden');
    fs.mkdirSync(hidden, 0o700);
    fs.mkdirSync(path.join(hidden, 'open'));
    fs.chmodSync(path.join(hidden, 'open'), 0o777);
    const existing = path.join(hidden, 'open', 'existing.log');
    fs.writeFileSync(existing, '');
    const fd = fs.openSync(path.join(hidden, 'open'), 'r');
    try {
      fs.symlinkSync(`/proc/${process.pid}/fd/${fd}`, logDir);
      await assert.rejects(create(), {code: 'EACCES'});
      await assert.rejects(
        userLog.deleteUserLog(owner, path.join(logDir, 'existing.log')),
        {code: 'EACCES'});
      assert.deepStrictEqual(fs.readdirSync(path.join(hidden, 'open')), ['existing.log']);
    } finally {
      fs.closeSync(fd);
    }
  });

  it('deletes a log as the owner, and nothing the owner could not', async function() {
    await create();
    await userLog.deleteUserLog(owner, logFile);
    assert.ok(!fs.existsSync(logFile));

    const rootDir = path.join(home, 'root-folder');
    fs.mkdirSync(rootDir);
    fs.writeFileSync(path.join(rootDir, 'app.log'), 'root\n');
    fs.rmdirSync(logDir);
    fs.symlinkSync(rootDir, logDir);
    await assert.rejects(userLog.deleteUserLog(owner, logFile), {code: 'EACCES'});
    assert.ok(fs.existsSync(path.join(rootDir, 'app.log')));
  });

  it('never changes the credentials of any other thread', async function() {
    const groups = process.getgroups();
    for (let i = 0; i < 50; i++) {
      await create();
      await userLog.deleteUserLog(owner, logFile);
    }
    for (const tid of fs.readdirSync('/proc/self/task')) {
      const status = fs.readFileSync(`/proc/self/task/${tid}/status`, 'utf8');
      assert.match(status, /^Uid:\t0\t0\t0\t0$/m);
      assert.match(status, /^Gid:\t0\t0\t0\t0$/m);
    }
    assert.deepStrictEqual(process.getgroups(), groups);
  });

  it('goes on with the same log when the helper is replaced', async function() {
    const log = await userLog.createUserLog(owner, runAs.uid, logFile, 0o640);
    await write(log, 'one\n');
    userFiles.stop();
    await write(log, 'two\n');
    await write(log, 'three\n');
    await end(log);
    assert.strictEqual(fs.readFileSync(logFile, 'utf8'), 'one\ntwo\nthree\n');
  });

  it('does not go on with another file, and still takes the output', async function() {
    const warn = sinon.spy(logger, 'warn');
    try {
      const log = await userLog.createUserLog(owner, runAs.uid, logFile, 0o640);
      fs.renameSync(logFile, logFile + '.old');
      fs.writeFileSync(logFile, '');
      fs.chownSync(logFile, owner.uid, owner.gid);
      userFiles.stop();
      await write(log, 'one\n');
      await write(log, 'two\n');
      await end(log);
      assert.strictEqual(fs.readFileSync(logFile, 'utf8'), '');
      assert.strictEqual(warn.callCount, 1);
      assert.match(warn.args[0][0], /missing from .*app\.log.*ESTALE/);
    } finally {
      warn.restore();
    }
  });

  describe('launching an app as a fixed run_as account', function() {
    let appWorker, fakeR, logError;

    beforeEach(function() {
      appWorker = rewire('../lib/worker/app-worker');
      // Stands in for R: says who it is and whether it can touch the logs.
      fakeR = path.join(home, 'fake-r.sh');
      fs.writeFileSync(fakeR, '#!/bin/bash\n' +
        'cat > /dev/null\n' +
        'echo "app runs as $(id -un)" >&2\n' +
        `cat ${logDir}/*.log > /dev/null 2>&1 && echo "app read the log" >&2\n` +
        `rm -f ${logDir}/*.log 2> /dev/null && echo "app deleted the log" >&2\n` +
        'exit 0\n');
      fs.chmodSync(fakeR, 0o755);
      appWorker.__set__('rprog', fakeR);
      logError = sinon.spy(logger, 'error');
    });

    afterEach(function() {
      logError.restore();
    });

    async function launch(settings) {
      const endpoint = await new Transport().alloc_p();
      const spec = new AppSpec(path.join(apps, 'app'), 'daemon', '/', logDir, Object.assign({
        mode: 'shiny',
        readFilesAs: 'nobody',
        logAsUser: false,
        appDefaults: {logFileMode: '640', bookmarkStateDir: ''}
      }, settings));
      const worker = await appWorker.launchWorker_p(
        spec, runAs, endpoint, logFile, 'worker1');
      return worker.getExit_p();
    }

    it('logs its output to a file the owner has and the app cannot touch', async function() {
      this.timeout(10000);
      const exit = await launch();
      assert.strictEqual(exit.code, 0);
      await support.waitFor_p(function() {
        return fs.existsSync(logFile) && fs.statSync(logFile).size > 0;
      }, 2000, 'the log');
      assertOwnedBy(logFile, owner);
      const tail = await require('../lib/core/fsutil').safeTail_p(logFile, 8192, 'nobody');
      assert.match(tail, /app runs as daemon/);
      assert.doesNotMatch(tail, /app (read|deleted) the log/);
    });

    it('closes the log when the app cannot be launched', async function() {
      const close = sinon.spy(userFiles, 'close');
      try {
        await assert.rejects(launch({
          mode: 'shiny-python',
          appDefaults: {logFileMode: '640', bookmarkStateDir: '', python: '/no/such/python'}
        }), /no\/such\/python/);
        assert.ok(fs.existsSync(logFile));
        await support.waitFor_p(() => close.called, 1000, 'the log to be closed');
        await close.firstCall.returnValue;
      } finally {
        close.restore();
      }
    });

    it('starts it without a log, and logs an error, when there can be none', async function() {
      this.timeout(10000);
      fs.mkdirSync(logDir);  // root's, so the owner can't write there
      const exit = await launch();
      assert.strictEqual(exit.code, 0);
      assert.ok(!fs.existsSync(logFile));
      const msg = logError.args.map(String).join('\n');
      assert.ok(msg.includes(logDir) && msg.includes('nobody'), msg);
    });
  });
});
