/*
 * test/root-path.ts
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

// How lib/core/root-path.ts walks a path. What it refuses needs files of two
// accounts, so most of that is in test/root-path-root.ts.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const rootPath = require('../dist/core/root-path');
const support = require('./support/read-as-user.ts');

const execFile = promisify(child_process.execFile);

describe('root-path', function() {
  let dir;

  beforeEach(function() {
    dir = support.makeFixture(function(d) {
      fs.mkdirSync(path.join(d, 'real'));
    });
  });

  afterEach(function() {
    support.removeFixture(dir);
  });

  async function append(file, text) {
    const fd = await rootPath.openForAppend(file);
    try {
      fs.writeSync(fd, text);
    } finally {
      fs.closeSync(fd);
    }
  }

  function read(...names) {
    return fs.readFileSync(path.join(dir, ...names), 'utf8');
  }

  describe('openForAppend', function() {
    it('creates a file, and then appends to it', async function() {
      await append(path.join(dir, 'real/a.log'), 'one\n');
      await append(path.join(dir, 'real/a.log'), 'two\n');
      assert.strictEqual(read('real/a.log'), 'one\ntwo\n');
    });

    it('follows our own symlinks: absolute, relative, chained and dangling', async function() {
      fs.symlinkSync(path.join(dir, 'real'), path.join(dir, 'absolute'));
      fs.symlinkSync('real', path.join(dir, 'relative'));
      fs.symlinkSync('./real/../relative', path.join(dir, 'chained'));
      fs.symlinkSync('../real/a.log', path.join(dir, 'real/dangling'));
      await append(path.join(dir, 'absolute/a.log'), '1\n');
      await append(path.join(dir, 'relative/a.log'), '2\n');
      await append(path.join(dir, 'chained//./a.log'), '3\n');
      fs.unlinkSync(path.join(dir, 'real/a.log'));
      await append(path.join(dir, 'real/dangling'), '4\n');
      assert.strictEqual(read('real/a.log'), '4\n');
    });

    it('takes a relative path', async function() {
      await append(path.relative(process.cwd(), path.join(dir, 'real/a.log')), 'x\n');
      assert.strictEqual(read('real/a.log'), 'x\n');
    });

    it('gives up on a loop of symlinks', async function() {
      fs.symlinkSync('b', path.join(dir, 'a'));
      fs.symlinkSync('a', path.join(dir, 'b'));
      await assert.rejects(append(path.join(dir, 'a'), ''), {code: 'ELOOP'});
    });

    it('names the real path when a folder is missing', async function() {
      const file = path.join(dir, 'missing/a.log');
      await assert.rejects(append(file, ''), function(err) {
        assert.strictEqual(err.code, 'ENOENT');
        assert.ok(err.message.includes(path.join(dir, 'missing')), err.message);
        assert.ok(!err.message.includes('/proc/'), err.message);
        return true;
      });
    });

    // In a child process, so that its stdout can be a pipe or a file.
    const script = `
      const fs = require('fs');
      require(process.argv[1]).openForAppend(process.argv[2]).then(
        fd => fs.writeSync(fd, 'logged\\n'),
        err => { console.error(err); process.exit(1); });`;
    const module = require.resolve('../dist/core/root-path');

    it('writes to /dev/stdout when that is a pipe', async function() {
      const result = await execFile('bash',
        ['-c', '"$0" -e "$1" "$2" /dev/stdout | cat', process.execPath, script, module]);
      assert.strictEqual(result.stdout, 'logged\n', result.stderr);
    });

    it('writes to /dev/stdout when that is a file', async function() {
      await execFile('bash',
        ['-c', '"$0" -e "$1" "$2" /dev/stdout > "$3"', process.execPath, script,
          module, path.join(dir, 'out')]);
      assert.strictEqual(read('out'), 'logged\n');
    });

    it('writes to /dev/stdout through a symlink of our own', async function() {
      const link = path.join(dir, 'access.log');
      fs.symlinkSync('/dev/stdout', link);
      const result = await execFile('bash',
        ['-c', '"$0" -e "$1" "$2" "$3" | cat', process.execPath, script, module, link]);
      assert.strictEqual(result.stdout, 'logged\n', result.stderr);
    });

    it('does not wait for a reader of a FIFO of our own', async function() {
      const fifo = path.join(dir, 'fifo');
      support.mkfifo(fifo);
      try {
        const timeout = new Promise(resolve => setTimeout(resolve, 1000, 'hung'));
        const fd = await Promise.race([rootPath.openForAppend(fifo), timeout]);
        assert.notStrictEqual(fd, 'hung');
        const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
        fs.writeSync(fd, 'x\n');
        const buffer = Buffer.alloc(10);
        assert.strictEqual(fs.readSync(reader, buffer), 2);
        fs.closeSync(reader);
        fs.closeSync(fd);
      } finally {
        // Lets a stuck open through, so that the test run can end.
        fs.closeSync(fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK));
      }
    });

    it('writes to /dev/null', async function() {
      await append('/dev/null', 'x\n');
    });
  });

  describe('openOrCreateFolder', function() {
    const me = {uid: process.getuid(), gid: process.getgid()};

    it('refuses a file', function() {
      fs.writeFileSync(path.join(dir, 'file'), '');
      assert.throws(() => rootPath.openOrCreateFolder(path.join(dir, 'file'), me),
        {code: 'ENOTDIR'});
    });

    it('does not leave descriptors open', async function() {
      const count = () => fs.readdirSync('/dev/fd').length;
      fs.symlinkSync('real', path.join(dir, 'link'));
      const before = count();
      for (let i = 0; i < 20; i++) {
        rootPath.openOrCreateFolder(path.join(dir, 'link/new'), me).close();
        assert.throws(() => rootPath.openOrCreateFolder(path.join(dir, 'no/new'), me));
        await append(path.join(dir, 'link/a.log'), '');
        await assert.rejects(append(path.join(dir, 'link'), ''), {code: 'EISDIR'});
      }
      assert.strictEqual(count(), before);
    });
  });
});
