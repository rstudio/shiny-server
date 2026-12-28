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

  it('passes on the error of the helper', async function() {
    files = new UserFiles();
    await assert.rejects(files.read(1, 10, 0), {code: 'EBADF'});
  });

  it('refuses to open a file if it cannot switch to the user', async function() {
    if (process.getuid() === 0) this.skip();  // Root can.
    files = new UserFiles();
    const user = {uid: 12345, gid: 12345, groups: [12345]};
    await assert.rejects(files.open(user, __filename), {code: 'EPERM'});
  });

  it('replaces a helper that hangs, and one that dies', async function() {
    files = new UserFiles(500);
    await assert.rejects(files.close(1), {code: 'EBADF'});
    const first = files.helper.pid;
    process.kill(first, 'SIGSTOP');
    const waiting = [files.close(1), files.close(2)];
    for (const result of await Promise.allSettled(waiting))
      assert.strictEqual(result.reason && result.reason.code, 'EIO');

    files.timeout = 10000;
    await assert.rejects(files.close(1), {code: 'EBADF'});
    const second = files.helper.pid;
    assert.notStrictEqual(second, first);
    process.kill(second, 'SIGKILL');
    await assert.rejects(files.close(1), {code: 'EIO'});
    await assert.rejects(files.close(1), {code: 'EBADF'});
  });

  it('keeps going when the server is told to stop', async function() {
    files = new UserFiles();
    await assert.rejects(files.close(1), {code: 'EBADF'});
    const { pid } = files.helper;
    process.kill(pid, 'SIGTERM');
    process.kill(pid, 'SIGINT');
    await assert.rejects(files.close(1), {code: 'EBADF'});
    assert.strictEqual(files.helper.pid, pid);
  });
});
