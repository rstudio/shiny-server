/*
 * test/user-files.js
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

// How lib/core/user-files.ts deals with its helper process. What the helper
// does as root is in test/user-files-root.js.

const assert = require('assert');
const { UserFiles } = require('../lib/core/user-files');

describe('user-files', function() {
  let files;

  afterEach(function() {
    files.stop();
  });

  // Resolves to the error code of a request that a helper has to answer.
  function ask() {
    const user = {uid: 12345, gid: 12345, groups: [12345]};
    return files.unlink(user, '/no/such/folder/file').then(() => null, err => err.code);
  }
  // (Without root, a helper can't switch to anyone.)
  const ANSWER = process.getuid() === 0 ? 'ENOENT' : 'EPERM';

  it('refuses to open a file if it cannot switch to the user', async function() {
    if (process.getuid() === 0) this.skip();  // Root can.
    files = new UserFiles();
    const user = {uid: 12345, gid: 12345, groups: [12345]};
    await assert.rejects(files.open(user, __filename), {code: 'EPERM'});
  });

  it('fails for a file that is not open', async function() {
    files = new UserFiles();
    await assert.rejects(files.read(1, 10, 0), {code: 'EBADF'});
  });

  it('starts more helpers only while the others are busy', async function() {
    files = new UserFiles(10000, 3);
    for (let i = 0; i < 5; i++)
      assert.strictEqual(await ask(), ANSWER);
    assert.strictEqual(files.helpers.length, 1);
    const answers = await Promise.all(Array.from({length: 20}, ask));
    assert.deepStrictEqual(new Set(answers), new Set([ANSWER]));
    assert.strictEqual(files.helpers.length, 3);
  });

  it('goes on with other requests while a helper hangs', async function() {
    files = new UserFiles(1000, 2);
    assert.strictEqual(await ask(), ANSWER);
    const { pid } = files.helpers[0].process;
    process.kill(pid, 'SIGSTOP');
    let isStuck = true;
    const stuck = ask().finally(() => { isStuck = false; });
    assert.deepStrictEqual(await Promise.all([ask(), ask(), ask()]),
      [ANSWER, ANSWER, ANSWER]);
    assert.ok(isStuck, 'the others did not wait');
    assert.strictEqual(await stuck, 'EIO');
    assert.ok(files.helpers.every(helper => helper.process.pid !== pid));
  });

  it('only fails the request that hangs, even with one helper', async function() {
    files = new UserFiles(500, 1);
    assert.strictEqual(await ask(), ANSWER);
    process.kill(files.helpers[0].process.pid, 'SIGSTOP');
    assert.deepStrictEqual(await Promise.all([ask(), ask()]), ['EIO', ANSWER]);
  });

  it('replaces a helper that dies', async function() {
    files = new UserFiles(10000, 1);
    assert.strictEqual(await ask(), ANSWER);
    process.kill(files.helpers[0].process.pid, 'SIGKILL');
    assert.strictEqual(await ask(), 'EIO');
    assert.strictEqual(await ask(), ANSWER);
  });

  it('says why the helper cannot be started', async function() {
    const { execPath } = process;
    files = new UserFiles();
    process.execPath = '/no/such/node';
    try {
      assert.strictEqual(await ask(), 'ENOENT');
      assert.strictEqual(files.helpers.length, 0);
    } finally {
      process.execPath = execPath;
    }
    assert.strictEqual(await ask(), ANSWER);
  });

  it('keeps going when the server is told to stop', async function() {
    files = new UserFiles();
    assert.strictEqual(await ask(), ANSWER);
    const { pid } = files.helpers[0].process;
    process.kill(pid, 'SIGTERM');
    process.kill(pid, 'SIGINT');
    assert.strictEqual(await ask(), ANSWER);
    assert.strictEqual(files.helpers[0].process.pid, pid);
  });
});
