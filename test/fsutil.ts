/*
 * test/fsutil.ts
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
const assert = require('assert');
const fs = require('fs');
const gracefulFs = require('graceful-fs');
const os = require('os');
const path = require('path');
const sinon = require('sinon').createSandbox();
const fsutil = require('../dist/core/fsutil');

describe('fsutil', function() {
  let dir, file;

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fsutil-'));
    file = path.join(dir, 'app.log');
    fs.writeFileSync(file, 'first line\nlast line\n');
  });

  afterEach(function() {
    sinon.restore();
    fs.rmSync(dir, {recursive: true});
  });

  it('exists_p says whether there is something', async function() {
    assert.strictEqual(await fsutil.exists_p(file), true);
    assert.strictEqual(await fsutil.exists_p(path.join(dir, 'none')), false);
  });

  it('safeStat_p resolves to null for what it can\'t look at', async function() {
    assert.strictEqual((await fsutil.safeStat_p(file)).size, 21);
    assert.strictEqual(await fsutil.safeStat_p(path.join(dir, 'none')), null);
    assert.strictEqual(await fsutil.safeStat_p(path.join(file, 'x')), null);
  });

  describe('safeTail_p', function() {
    it('resolves to the last whole lines, and closes the file', async function() {
      const close = sinon.spy(gracefulFs, 'close');
      assert.strictEqual(await fsutil.safeTail_p(file, 15), 'last line\n');
      assert.strictEqual(await fsutil.safeTail_p(file, 1000), 'first line\nlast line\n');
      sinon.assert.calledTwice(close);
    });

    it('resolves to nothing without a path', async function() {
      assert.strictEqual(await fsutil.safeTail_p(null, 10), '');
      assert.strictEqual(await fsutil.safeTail_p(undefined, 10), '');
    });

    it('resolves to nothing, logs why and closes the file when it can\'t be read', async function() {
      sinon.stub(gracefulFs, 'read').callsArgWith(5, new Error('disk trouble'));
      const close = sinon.spy(gracefulFs, 'close');
      const log = sinon.stub(logger, 'error');
      assert.strictEqual(await fsutil.safeTail_p(file, 10), '');
      sinon.assert.calledOnce(close);
      assert.strictEqual(log.firstCall.args[0].message, 'disk trouble');
    });
  });
});
