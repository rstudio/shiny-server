/*
 * test/directory-router-apps.ts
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

// How DirectoryRouter finds apps, also when the server can't list their folder.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const sinon = require('sinon');
const DirectoryRouter = require('../dist/router/directory-router');
const support = require('./support/read-as-user.ts');

describe('DirectoryRouter, looking for apps', function() {
  // Its own sandbox: sinon.restore() would undo stubs of other test files, too.
  const sandbox = sinon.createSandbox();
  let dir, server;

  beforeEach(async function() {
    dir = support.makeFixture(function(d) {
      const files = {
        shiny: 'app.R', lower: 'server.r', python: 'app.py', odd: 'APP.r',
        rmd: 'report.Rmd', plain: 'a.txt'
      };
      for (const [folder, file] of Object.entries(files)) {
        fs.mkdirSync(path.join(d, folder));
        fs.writeFileSync(path.join(d, folder, file), 'SOURCE');
      }
    });
    server = await support.startRouterServer_p(
      new DirectoryRouter(dir, 'nobody', false, '/s', null, {}));
  });

  afterEach(function() {
    sandbox.restore();
    server.closeAllConnections();
    server.close();
    support.removeFixture(dir);
  });

  function failToList(code) {
    sandbox.stub(fs.promises, 'readdir')
      .rejects(Object.assign(new Error(code), {code: code}));
  }

  function get_p(url) {
    return support.request_p(server.address().port, 'GET', '/s/' + url);
  }

  // The same order app_dir uses (see test/router.ts).
  for (const [files, mode] of [
    [['app.R', 'app.py', 'foo.qmd'], 'shiny'],
    [['app.py', 'index.Rmd', 'index.html'], 'shiny-python'],
    [['app.py', 'index.qmd', 'index.html'], 'shiny-python'],
    [['penguins.qmd'], 'rmd']
  ] as [string[], string][]) {
    it('runs a folder with ' + files.join(', ') + ' as ' + mode, async function() {
      fs.mkdirSync(path.join(dir, 'mixed'));
      for (const file of files)
        fs.writeFileSync(path.join(dir, 'mixed', file), '');
      const router = new DirectoryRouter(dir, 'nobody', false, '/s', null, {});
      const appSpec = await router.getAppSpec_p({url: '/s/mixed/'}, null);
      assert.strictEqual(appSpec.settings.mode, mode);
    });
  }

  for (const [problem, breakTemplate] of [
    ['a mistake in it', file => fs.writeFileSync(file, '{{#if}')],
    ['it is a folder', file => fs.mkdirSync(file)]
  ] as [string, (file: string) => void][]) {
    it('ends the response if it can show neither the index.html nor an error page: ' + problem, async function() {
      fs.writeFileSync(path.join(dir, 'rmd', 'index.html'), 'INDEX');
      fs.mkdirSync(path.join(dir, 'templates'));
      breakTemplate(path.join(dir, 'templates', 'error-500.html'));
      const broken = await support.startRouterServer_p(new DirectoryRouter(dir,
        'nobody', false, '/s', null, {templateDir: path.join(dir, 'templates')}));
      const logError = sandbox.stub(logger, 'error');
      sandbox.stub(fs.promises, 'readFile').rejects(new Error('unreadable'));
      try {
        // An error that got out would stop the server, and mocha would report it.
        const response = await support.request_p(broken.address().port, 'GET', '/s/rmd/');
        assert.deepStrictEqual([response.status, response.body], [500, '']);
        assert.match(logError.firstCall.args[0], /Error serving .*index\.html: /);
      } finally {
        broken.closeAllConnections();
        broken.close();
      }
    });
  }

  it('finds an app by name in a folder it may not list', async function() {
    failToList('EACCES');
    for (const url of ['shiny/', 'shiny/app.R', 'lower/', 'python/']) {
      const name = url.split('/')[0];
      assert.strictEqual((await get_p(url)).body, 'app at ' + path.join(dir, name), url);
    }
  });

  it('takes the file in the URL into account there, not to serve its source', async function() {
    failToList('EACCES');
    for (const url of ['odd/APP.r', 'rmd/report.Rmd'])
      assert.match((await get_p(url)).body, /^app at /, url);
  });

  it('still serves files of a folder without an app there', async function() {
    failToList('EACCES');
    const response = await get_p('plain/a.txt');
    assert.deepStrictEqual([response.status, response.body], [200, 'SOURCE']);
  });

  it('serves nothing if it could not check the folder for another reason', async function() {
    const logError = sandbox.stub(logger, 'error');
    failToList('EMFILE');
    const response = await get_p('shiny/app.R');
    assert.doesNotMatch(response.body, /SOURCE/);
    assert.strictEqual(response.status, 404);
    assert.match(logError.firstCall.args[0], /EMFILE/);
  });
});
