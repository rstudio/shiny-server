/*
 * test/package-version.js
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


// The version in the name of the installers, which CMakeLists.txt takes from
// package.json. Run on a copy of the files it reads, without external/pandoc,
// which downloads.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const project = path.join(__dirname, '..');

describe('CMakeLists.txt', function() {
  this.timeout(60000);
  let dir, source;

  before(function() {
    // Only needed for building the installers.
    if (child_process.spawnSync('cmake', ['--version']).error) this.skip();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-version-'));
    source = path.join(dir, 'source');
    for (const name of ['CMakeLists.txt', 'package.json', 'NOTICE.md',
      'bin/deploy-example.in', 'packaging'])
      fs.cpSync(path.join(project, name), path.join(source, name), {recursive: true});
    fs.mkdirSync(path.join(source, 'external/pandoc'), {recursive: true});
    fs.writeFileSync(path.join(source, 'external/pandoc/CMakeLists.txt'), '');
  });

  after(function() {
    if (dir) fs.rmSync(dir, {recursive: true});
  });

  it('takes the version from package.json', function() {
    const result = child_process.spawnSync('cmake', ['-S', source, '-B', path.join(dir, 'build')],
      {encoding: 'utf8', env: Object.assign({}, process.env, {BUILD_NUMBER: '7'})});
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'build/VERSION'), 'utf8').trim(),
      require('../package.json').version + '.7');
  });
});
