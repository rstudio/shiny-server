/*
 * test/integration/main.ts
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

// The server as its own process: what makes it stop, and what must not.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

describe('the server process', function() {
  let dir, conf, server, output;

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-'));
    conf = path.join(dir, 'shiny-server.conf');
  });

  afterEach(function() {
    if (server)
      server.kill('SIGKILL');
    server = null;
    fs.rmSync(dir, {recursive: true});
  });

  function start(...nodeArgs: string[]) {
    output = '';
    server = child_process.spawn(process.execPath,
      [...nodeArgs, path.join(__dirname, '../../dist/main.js'), conf],
      {env: Object.assign({}, process.env, {SHINY_LOG_LEVEL: 'INFO'})});
    server.stdout.on('data', chunk => { output += chunk; });
    server.stderr.on('data', chunk => { output += chunk; });
    server.exited = new Promise(resolve => server.on('exit', resolve));
  }

  async function prints(text) {
    const deadline = Date.now() + 10000;
    while (!output.includes(text)) {
      if (server.exitCode !== null || Date.now() > deadline)
        assert.fail(`Waited for "${text}", but got:\n${output}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
  }

  function writeConfig(address = '127.0.0.1') {
    fs.writeFileSync(conf, 'run_as :PROCESS_USER:;\n' +
      `server { listen 0 ${address}; location / { site_dir ${dir}; log_dir ${dir}; } }\n`);
  }

  it('exits with status 1 when it can\'t read its config', async function() {
    start();
    assert.strictEqual(await server.exited, 1);
    assert.match(output, /Error loading config: File .* does not exist/);
  });

  it('keeps running when a reload finds a broken config', async function() {
    writeConfig();
    start();
    await prints('Starting listener');
    fs.writeFileSync(conf, 'nonsense;');
    server.kill('SIGHUP');
    await prints('Error loading config');
    writeConfig('0.0.0.0');
    server.kill('SIGHUP');
    await prints('Starting listener on http://0.0.0.0');
    assert.strictEqual(server.exitCode, null);
  });

  it('exits with status 143 on SIGTERM', async function() {
    writeConfig();
    start();
    await prints('Starting listener');
    server.kill('SIGTERM');
    assert.strictEqual(await server.exited, 143);
  });
});
