/*
 * test/native.ts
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


// How the C++ in src/posix.cc is loaded, and compiled where no ready-built file
// works. What it does as another user is in test/read-as-user-root.ts.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const project = path.join(__dirname, '..');
const O_PATH = 0o10000000;

describe('the native part (Linux)', function() {
  let dir;

  before(function() {
    if (process.platform !== 'linux')
      this.skip();
  });

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-'));
  });

  afterEach(function() {
    if (dir)
      fs.rmSync(dir, {recursive: true});
  });

  it('reads a symlink that is open, and reports errors like fs does', function() {
    const { readlinkFd } = require('../dist/core/posix');
    const link = path.join(dir, 'link');
    fs.symlinkSync('/some/où', link);
    const fd = fs.openSync(link, O_PATH | fs.constants.O_NOFOLLOW);
    fs.unlinkSync(link);
    fs.symlinkSync('/another', link);
    try {
      assert.strictEqual(readlinkFd(fd), '/some/où');
    } finally {
      fs.closeSync(fd);
    }
    assert.throws(() => readlinkFd(1e6), {code: 'EBADF', syscall: 'readlinkFd'});
    assert.throws(() => readlinkFd(-1), TypeError);
  });

  describe('tools/compile-native.mts', function() {
    this.timeout(60000);
    let compiled;

    beforeEach(function() {
      for (const name of ['dist/core/posix.js', 'lib/native', 'src', 'tools/compile-native.mts'])
        fs.cpSync(path.join(project, name), path.join(dir, name), {recursive: true});
      fs.symlinkSync(path.join(project, 'node_modules'), path.join(dir, 'node_modules'));
      compiled = path.join(dir, 'lib/native/posix-compiled-here.node');
      fs.rmSync(compiled, {force: true});
    });

    function compile(env?) {
      return child_process.spawnSync(process.execPath,
        [path.join(dir, 'tools/compile-native.mts')],
        {encoding: 'utf8', env: Object.assign({}, process.env, env)});
    }

    function load() {
      return child_process.spawnSync(process.execPath,
        ['-p', 'typeof require(process.argv[1]).openAsUser', path.join(dir, 'dist/core/posix.js')],
        {encoding: 'utf8'});
    }

    // As on another kind of machine.
    function breakReadyBuilt() {
      fs.writeFileSync(path.join(dir, `lib/native/posix-linux-${process.arch}.node`), 'x');
    }

    it('does not compile where a ready-built file works', function() {
      if (!['x64', 'arm64'].includes(process.arch))
        this.skip();
      const result = compile({CXX: '/no/such/compiler'});
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(!fs.existsSync(compiled));
      assert.strictEqual(load().stdout, 'function\n');
    });

    it('compiles where none works, and the server then loads that', function() {
      if (child_process.spawnSync('c++', ['--version']).error)
        this.skip();
      breakReadyBuilt();
      const result = compile();
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(load().stdout, 'function\n', load().stderr);
    });

    it('says what to do without a compiler, as does the server', function() {
      breakReadyBuilt();
      const result = compile({CXX: '/no/such/compiler'});
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /Fix: install a C\+\+ compiler/);
      assert.match(load().stderr, /Fix: run `node .*compile-native\.mts`/);
    });
  });
});
