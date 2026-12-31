/*
 * test/router.ts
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

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var sinon = require('sinon');
var SingleAppRouter = require('../dist/router/router').SingleAppRouter;

describe('SingleAppRouter', function() {
  var dir;

  beforeEach(function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiny-server-test-'));
  });

  afterEach(function() {
    fs.rmSync(dir, {recursive: true, force: true});
  });

  // Resolves to the app mode chosen for an app_dir holding these files.
  function modeFor_p(files) {
    files.forEach(function(name) {
      fs.writeFileSync(path.join(dir, name), '');
    });
    var router = new SingleAppRouter(dir, 'shiny', '/app', dir, {});
    return router.getAppSpec_p({url: '/app/'}, null).then(function(appSpec) {
      return appSpec.settings.mode;
    });
  }

  it('answers 500 if it can show neither the index.html nor an error page', async function() {
    ['report.Rmd', 'index.html'].forEach(name => fs.writeFileSync(path.join(dir, name), ''));
    fs.mkdirSync(path.join(dir, 'error-500.html'));  // Not a template.
    var router = new SingleAppRouter(dir, 'shiny', '/app', dir, {templateDir: dir});
    var readFile = sinon.stub(fs.promises, 'readFile').rejects(new Error('unreadable'));
    var logError = sinon.stub(logger, 'error');
    try {
      var res: any = {headersSent: false, statusCode: 200};
      var ended = new Promise<void>(resolve => { res.end = resolve; });
      assert.strictEqual(await router.getAppSpec_p({url: '/app/'}, res), true);
      await ended;
      assert.strictEqual(res.statusCode, 500);
      assert.match(logError.firstCall.args[0], /Error serving .*index\.html/);
    } finally {
      readFile.restore();
      logError.restore();
    }
  });

  it('runs app.py as a Python app', function() {
    return modeFor_p(['app.py']).then(function(mode) {
      assert.strictEqual(mode, 'shiny-python');
    });
  });

  it('does not take App.py for a Python app', function() {
    return modeFor_p(['App.py']).then(function(mode) {
      assert.strictEqual(mode, undefined);
    });
  });

  // The same order site_dir uses (see DirectoryRouter's $findShinyDir_p).
  it('prefers app.R over app.py', function() {
    return modeFor_p(['app.R', 'app.py']).then(function(mode) {
      assert.strictEqual(mode, 'shiny');
    });
  });

  // Rendering a Quarto document with Python code writes an app.py beside it.
  it('prefers app.py over .qmd files', function() {
    return modeFor_p(['app.py', 'index.qmd', 'index.html', 'penguins.qmd'])
    .then(function(mode) {
      assert.strictEqual(mode, 'shiny-python');
    });
  });

  it('prefers app.py over .Rmd files', function() {
    return modeFor_p(['app.py', 'index.Rmd', 'report.Rmd']).then(function(mode) {
      assert.strictEqual(mode, 'shiny-python');
    });
  });

  it('runs a .qmd file without app.py as a document', function() {
    return modeFor_p(['penguins.qmd']).then(function(mode) {
      assert.strictEqual(mode, 'rmd');
    });
  });
});
