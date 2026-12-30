/*
 * test/install-node.ts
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


// external/node/install-node.sh, in a copy of the source tree, with stand-ins
// for wget and uname: no network, and the same "system" everywhere.

const assert = require('assert');
const child_process = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const script = 'external/node/install-node.sh';

describe(script, function() {
  let dir, root, served, version, archive, sha;

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'install-node-'));
    root = path.join(dir, 'source');
    served = path.join(dir, 'served');
    for (const d of ['source/external/node', 'source/ext/node', 'served', 'stubs', 'node/bin'])
      fs.mkdirSync(path.join(dir, d), {recursive: true});
    fs.copyFileSync(path.join(__dirname, '..', script), path.join(root, script));
    fs.writeFileSync(path.join(root, 'ext/node/previous'), '');

    // Unique, because the script downloads to a fixed name in /tmp.
    version = 'v0.0.0-' + path.basename(dir);
    fs.writeFileSync(path.join(root, '.nvmrc'), version + '\n');
    archive = `node-${version}-linux-x64.tar.xz`;
    fs.writeFileSync(path.join(dir, 'node/bin/node'), 'the new node');
    fs.writeFileSync(path.join(dir, 'node/bin/npm'), '');
    // Not compressed; tar looks at the content, not at the name.
    child_process.execFileSync('tar', ['cf', path.join(served, archive), '-C', dir, 'node']);
    sha = crypto.createHash('sha256')
      .update(fs.readFileSync(path.join(served, archive))).digest('hex');

    stub('uname', 'if [ "$1" = -m ]; then echo x86_64; else echo Linux; fi');
    // Called as: wget [options] -O <file> <url>
    stub('wget', `while [ $# -gt 1 ]; do
  if [ "$1" = -O ]; then dest=$2; shift; fi
  shift
done
file="${served}/\${1#https://nodejs.org/dist/${version}/}"
[ -f "$file" ] || exit 8
if [ "$dest" = - ]; then cat "$file"; else cp "$file" "$dest"; fi`);
  });

  afterEach(function() {
    fs.rmSync(dir, {recursive: true});
    fs.rmSync(path.join('/tmp', archive), {force: true});
  });

  function stub(name, body) {
    fs.writeFileSync(path.join(dir, 'stubs', name), `#!/bin/sh\n${body}\n`, {mode: 0o755});
  }

  function publish(lines) {
    fs.writeFileSync(path.join(served, 'SHASUMS256.txt'), lines.join('\n') + '\n');
  }

  function install(PATH = path.join(dir, 'stubs') + ':' + process.env.PATH) {
    return child_process.spawnSync(path.join(root, script), [], {
      encoding: 'utf8',
      env: Object.assign({}, process.env, {PATH})
    });
  }

  function assertRefused(message) {
    const result = install();
    assert.notStrictEqual(result.status, 0, 'the script should fail');
    assert.match(result.stderr, message);
    // The Node that was there before stays.
    assert.deepStrictEqual(fs.readdirSync(path.join(root, 'ext/node')), ['previous']);
    assert.ok(!fs.existsSync(path.join('/tmp', archive)), 'the download should be removed');
  }

  it('installs a download that matches the published checksum', function() {
    publish([
      `${'0'.repeat(64)}  node-${version}-linux-arm64.tar.xz`,
      `${sha}  ${archive}`
    ]);
    const result = install();
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(
      fs.readFileSync(path.join(root, 'ext/node/bin/node'), 'utf8'), 'the new node');
    assert.ok(!fs.existsSync(path.join(root, 'ext/node/previous')));
  });

  it('uses shasum on a system without sha256sum', function() {
    publish([`${sha}  ${archive}`]);
    for (const tool of ['bash', 'sh', 'dirname', 'cat', 'cp', 'rm', 'mkdir', 'tar', 'awk', 'cut']) {
      const found = child_process.execFileSync('sh', ['-c', `command -v ${tool}`], {encoding: 'utf8'});
      fs.symlinkSync(found.trim(), path.join(dir, 'stubs', tool));
    }
    stub('shasum', `[ "$1 $2" = "-a 256" ] && echo "${sha}  $3"`);
    const result = install(path.join(dir, 'stubs'));
    assert.strictEqual(result.status, 0, result.stderr);
  });

  it('refuses a download that does not match the published checksum', function() {
    // The right checksum, but of another file.
    publish([
      `${sha}  node-${version}-linux-arm64.tar.xz`,
      `${'0'.repeat(64)}  ${archive}`
    ]);
    assertRefused(/checksum of .* is wrong/);
  });

  it('refuses a download without a published checksum', function() {
    publish([`${sha}  node-${version}-linux-arm64.tar.xz`]);
    assertRefused(/No checksum for/);
  });

  it('refuses a download when the checksums can not be fetched', function() {
    assertRefused(/Could not download .*SHASUMS256\.txt/);
  });
});
