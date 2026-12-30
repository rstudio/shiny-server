/*
 * test/user-log.ts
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

// The parts of app logging in home directories that need no root: the
// development fallback of lib/core/user-log.ts, and how the scheduler
// deletes logs. The kernel checks are in test/user-log-root.ts.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rewire = require('rewire');
const sinon = require('sinon');
const support = require('./support/read-as-user.ts');

describe('user logs, development fallback', function() {
  let userLog, user, dir, logFile;

  before(async function() {
    const posix = Object.assign({}, require('../dist/core/posix'));
    delete posix.createFileAsUser;
    userLog = rewire('../dist/core/user-log');
    userLog.__set__('posix', posix);
    user = await support.ownerOnlyReadAsUser().lookupFileUser(support.testUserName());
    dir = support.makeFixture(function(d) { support.giveToTestUser(d); });
    logFile = path.join(dir, 'log', 'app.log');
  });

  after(function() {
    support.removeFixture(dir);
  });

  it('creates a log the user owns, then deletes it', async function() {
    const fd = await userLog.createUserLog(user, user.uid, logFile, 0o640);
    fs.writeSync(fd, 'line\n');
    fs.closeSync(fd);
    const stat = fs.statSync(logFile);
    assert.strictEqual(stat.uid, user.uid);
    assert.strictEqual(stat.mode & 0o777, 0o640);
    assert.strictEqual(stat.size, 5);
    await userLog.deleteUserLog(user, logFile);
    assert.ok(!fs.existsSync(logFile));
  });

  it('refuses a folder the user does not own', async function() {
    await assert.rejects(
      userLog.createUserLog(user, user.uid, '/etc/app.log', 0o640),
      {code: 'EACCES'});
    await assert.rejects(userLog.deleteUserLog(user, '/etc/hosts'), {code: 'EACCES'});
  });
});

describe('Scheduler log deletion', function() {
  const me = os.userInfo();
  const pw = {uid: me.uid, gid: me.gid};
  let Scheduler, warn;

  beforeEach(function() {
    Scheduler = rewire('../dist/scheduler/scheduler.js');
    warn = sinon.spy(logger, 'warn');
  });

  afterEach(function() {
    warn.restore();
  });

  function deleteLogFile_p(settings, file) {
    return Scheduler.__get__('deleteLogFile_p')({settings: settings}, pw, file);
  }

  it('deletes a log in a home directory as its owner, not as run_as', async function() {
    const deleteUserLog = sinon.stub().resolves();
    Scheduler.__set__('userLog', {deleteUserLog: deleteUserLog});
    await deleteLogFile_p({readFilesAs: me.username, logAsUser: true}, '/x/app.log');
    assert.strictEqual(deleteUserLog.callCount, 1);
    assert.strictEqual(deleteUserLog.args[0][0].name, me.username);
    assert.strictEqual(deleteUserLog.args[0][1], '/x/app.log');
  });

  it('says nothing about a home directory log that was never there', async function() {
    Scheduler.__set__('userLog', {
      deleteUserLog: sinon.stub().rejects(Object.assign(new Error('gone'), {code: 'ENOENT'}))
    });
    await deleteLogFile_p({readFilesAs: me.username}, '/x/app.log');
    assert.strictEqual(warn.callCount, 0);
  });

  it('warns, rather than crashing the server, when rm cannot be started', async function() {
    const real = require('child_process');
    Scheduler.__set__('child_process', {
      spawn: function(command, args, options) {
        return real.spawn('/no/such/rm', args, options);
      }
    });
    await deleteLogFile_p({logAsUser: true}, '/x/app.log');
    assert.match(warn.args.join(), /\/x\/app\.log.*ENOENT/);
  });

  [false, true].forEach(function(logAsUser) {
    it('deletes other logs with log_as_user ' + (logAsUser ? 'on' : 'off'), async function() {
      const dir = support.makeFixture(function() {});
      const file = path.join(dir, 'app.log');
      fs.writeFileSync(file, '');
      try {
        await deleteLogFile_p({logAsUser: logAsUser}, file);
        assert.ok(!fs.existsSync(file));
      } finally {
        support.removeFixture(dir);
      }
    });
  });
});
