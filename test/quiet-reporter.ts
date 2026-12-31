/*
 * test/quiet-reporter.ts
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

// The reporter that .mocharc.json selects, by running mocha on small test
// files with this project's settings.

var assert = require('assert');
var child_process = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');

describe('quiet reporter', function() {
  var dir;

  before(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'quiet-reporter-'));
  });

  after(function() {
    fs.rmSync(dir, {recursive: true, force: true});
  });

  // Resolves to what mocha printed for a test file containing `source`.
  function run_p(source, env?) {
    var file = path.join(fs.mkdtempSync(path.join(dir, 'run-')), 'sample.js');
    fs.writeFileSync(file, source);
    var fullEnv = Object.assign({}, process.env, env);
    if (!env)
      delete fullEnv.SHINY_LOG_LEVEL;
    return new Promise(function(resolve) {
      child_process.execFile(process.execPath,
        [require.resolve('mocha/bin/mocha.js'), file],
        {cwd: path.join(__dirname, '..'), env: fullEnv},
        function(err, stdout, stderr) { resolve(stdout + stderr); });
    });
  }

  var PASSES = 'it("passes", function() { logger.error("from passing"); });\n';

  it('hides the log of a test that passes', async function() {
    var out = await run_p(PASSES);
    assert.match(out, /1 passing/);
    assert.doesNotMatch(out, /from passing/);
  });

  it('shows the log of a test that fails, and only that one', async function() {
    var out = await run_p(PASSES +
      'it("fails", function() { logger.error("from failing"); throw new Error("x"); });');
    assert.match(out, /1 failing/);
    assert.match(out, /\[ERROR\].*from failing/);
    assert.doesNotMatch(out, /from passing/);
  });

  it('shows the log when a hook fails', async function() {
    var beforeHook = await run_p('describe("d", function() {\n' +
      'before(function() { logger.error("from before"); throw new Error("x"); });\n' +
      PASSES + '});');
    assert.match(beforeHook, /from before/);

    var afterHook = await run_p(
      'afterEach(function() { throw new Error("x"); });\n' + PASSES);
    assert.match(afterHook, /from passing/);
  });

  it('shows the log when the run is cut short', async function() {
    assert.match(await run_p(
      'it("exits", function() { logger.error("last words"); process.exit(3); });'),
      /last words/);
  });

  it('shows everything when SHINY_LOG_LEVEL is set', async function() {
    assert.match(await run_p(PASSES, {SHINY_LOG_LEVEL: 'INFO'}), /from passing/);
  });
});
