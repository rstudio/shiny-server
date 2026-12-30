/*
 * test/site-files-root.ts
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

// What a server running as root serves from site_dir and app_dir, and what a
// user can learn about files they can't see. Needs root on Linux; skipped
// anywhere else. `npm run test:root` runs it in Docker.
//
// `daemon` stands for the run_as account (`shiny`), and `nobody` for a user
// with a home directory.

const assert = require('assert');
const child_process = require('child_process');
const events = require('events');
const fs = require('fs');
const path = require('path');
const rewire = require('rewire');
const sinon = require('sinon');
const { AppConfig } = require('../dist/config/app-config');
const { AppSpec } = require('../dist/worker/app-spec');
const python = require('../dist/core/python');
const readAsUser = require('../dist/core/read-as-user');
const DirectoryRouter = require('../dist/router/directory-router');
const serverInit = require('../dist/server-init');
const userDb = require('../dist/core/user-db');
const support = require('./support/read-as-user.ts');

// Replaces the command that lists a user's groups, to count or change its
// answers. Below the cache in user-db.ts, so that the cache is tested too.
// `answer` gets a function that runs the real command, and the callback.
function stubGroupsCommand(answer?) {
  let calls = 0;
  const stub = sinon.stub(child_process, 'execFile').callsFake(function(command, args, options, callback) {
    const run = cb => stub.wrappedMethod.call(child_process, command, args, options, cb);
    if (path.basename(command) !== 'id' || args[0] !== '-G')
      return run(callback);
    calls++;
    return answer ? answer(run, callback) : run(callback);
  });
  return {restore: () => stub.restore(), get callCount() { return calls; }};
}

describe('files served by a server running as root (Linux, as root)', function() {
  let dir, site, app, hidden, secret;

  before(function() {
    if (process.platform !== 'linux' || process.getuid() !== 0)
      this.skip();
  });

  beforeEach(function() {
    dir = support.makeFixture(function(d) {
      fs.chmodSync(d, 0o755);
    });
    // A folder that only root can look into.
    hidden = path.join(dir, 'hidden');
    fs.mkdirSync(hidden, {mode: 0o700});
    secret = path.join(hidden, 'secret');
    fs.writeFileSync(secret, 'TOPSECRET\n', {mode: 0o600});
    site = path.join(dir, 'site');
    app = path.join(dir, 'app');
    fs.mkdirSync(site);
    fs.mkdirSync(app);
  });

  afterEach(function() {
    support.removeFixture(dir);
  });

  describe('site_dir and app_dir', function() {
    let handle;

    afterEach(function() {
      const h = handle;
      handle = null;
      return h && h.shutdown_p();
    });

    // Starts the real server, and requests each of `urls` from it.
    async function get_p(...urls) {
      const config = path.join(dir, 'shiny-server.conf');
      fs.writeFileSync(config, `run_as daemon; allow_app_override;
        server { listen 0 127.0.0.1; log_dir ${dir};
          location /site { site_dir ${site}; directory_index on; }
          location /app { app_dir ${app}; } }`);
      handle = await serverInit.createServer_p(config);
      const port = handle.addresses()[0].port;
      return Promise.all(urls.map(url => support.request_p(port, 'GET', url)));
    }

    function assertNotFound(response) {
      assert.doesNotMatch(response.body, /TOPSECRET/);
      assert.strictEqual(response.status, 404);
    }

    it('does not serve what run_as cannot read, through a symlink or hard link', async function() {
      fs.symlinkSync(secret, path.join(site, 'symlink.txt'));
      fs.linkSync(secret, path.join(site, 'hardlink.txt'));
      fs.symlinkSync(hidden, path.join(site, 'folder'));
      fs.mkdirSync(path.join(site, 'index'));
      fs.symlinkSync(secret, path.join(site, 'index', 'index.html'));
      const responses = await get_p('/site/symlink.txt', '/site/hardlink.txt',
        '/site/folder/', '/site/folder/secret', '/site/index/');
      responses.forEach(assertNotFound);
    });

    it('does not serve it as the index.html of an R Markdown folder', async function() {
      for (const folder of [path.join(site, 'rmd'), app]) {
        fs.mkdirSync(folder, {recursive: true});
        fs.writeFileSync(path.join(folder, 'report.Rmd'), '');
        fs.symlinkSync(secret, path.join(folder, 'index.html'));
      }
      const [inSite, inApp] = await get_p('/site/rmd/', '/app/');
      assertNotFound(inSite);
      assert.doesNotMatch(inApp.body, /TOPSECRET/);
      assert.strictEqual(inApp.status, 500);
    });

    it('does not quote it as an invalid .shiny_app.conf', async function() {
      for (const folder of [path.join(site, 'conf'), app]) {
        fs.mkdirSync(folder, {recursive: true});
        fs.writeFileSync(path.join(folder, 'app.R'), '');
        fs.symlinkSync(secret, path.join(folder, '.shiny_app.conf'));
      }
      const responses = await get_p('/site/conf/', '/app/');
      responses.forEach(r => {
        assert.doesNotMatch(r.body, /TOPSECRET|Invalid application configuration/);
      });
    });

    it('serves what run_as can read, whoever made the link', async function() {
      const shared = path.join(dir, 'shared');
      fs.mkdirSync(shared);
      fs.writeFileSync(path.join(shared, 'a.txt'), 'shared\n');
      for (const [name, uid] of [['by-root', 0], ['by-other', 65534]]) {
        fs.symlinkSync(shared, path.join(site, name));
        fs.lchownSync(path.join(site, name), uid, uid);
      }
      const daemon = support.account('daemon');
      fs.writeFileSync(path.join(site, 'private.txt'), 'run_as only\n', {mode: 0o600});
      fs.chownSync(path.join(site, 'private.txt'), daemon.uid, daemon.gid);
      const page = '<h1>report</h1>';
      fs.writeFileSync(path.join(app, 'report.Rmd'), '');
      fs.writeFileSync(path.join(app, 'index.html'), page);

      const responses = await get_p('/site/by-root/a.txt', '/site/by-other/a.txt',
        '/site/private.txt', '/app/');
      assert.deepStrictEqual(responses.map(r => [r.status, r.body]), [
        [200, 'shared\n'], [200, 'shared\n'], [200, 'run_as only\n'], [200, page]
      ]);
    });

    it('lists a symlink to a folder as a folder, and leaves out a broken one', async function() {
      fs.mkdirSync(path.join(dir, 'shared'));
      fs.symlinkSync(path.join(dir, 'shared'), path.join(site, 'open-folder'));
      fs.symlinkSync(hidden, path.join(site, 'hidden-folder'));
      fs.symlinkSync(path.join(dir, 'missing'), path.join(site, 'broken'));
      fs.symlinkSync('broken-loop', path.join(site, 'broken-loop'));
      const [listing] = await get_p('/site/');
      assert.strictEqual(listing.status, 200);
      assert.match(listing.body, />open-folder\/</);
      // Not shown to be a folder: run_as couldn't tell.
      assert.match(listing.body, />hidden-folder</);
      assert.doesNotMatch(listing.body, /broken/);
    });

    it('serves a folder that run_as can enter but not list, without listing it', async function() {
      for (const name of ['page', 'no-page', 'closed']) {
        const folder = path.join(site, name);
        fs.mkdirSync(folder);
        fs.writeFileSync(path.join(folder, 'a.txt'), 'a\n');
        if (name !== 'no-page')
          fs.writeFileSync(path.join(folder, 'index.html'), 'page\n');
        fs.chmodSync(folder, name === 'closed' ? 0o700 : 0o711);
      }
      fs.symlinkSync('page', path.join(site, 'link'));
      const urls = ['/site/page', '/site/page/', '/site/link/', '/site/no-page/',
        '/site/no-page/a.txt', '/site/closed', '/site/closed/', '/site/'];
      const responses = await get_p(...urls);
      assert.deepStrictEqual(responses.map(r => r.status),
        [301, 200, 200, 404, 200, 404, 404, 200]);
      assert.match(responses.at(-1).body, />link\/</);
    });

    it('goes by the run_as of a nested location, however the URL is written', async function() {
      const daemon = support.account('daemon');
      const team = path.join(site, 'team');
      fs.mkdirSync(team);
      fs.writeFileSync(path.join(team, 'open.txt'), 'open\n');
      fs.writeFileSync(path.join(team, 'private.txt'), 'TOPSECRET\n', {mode: 0o600});
      fs.chownSync(path.join(team, 'private.txt'), daemon.uid, daemon.gid);
      const config = path.join(dir, 'shiny-server.conf');
      fs.writeFileSync(config, `run_as daemon; log_dir ${dir}; server { listen 0 127.0.0.1;
        location / { site_dir ${site};
          location /team { run_as nobody; }
          location /own { run_as nobody; site_dir ${site}/own; } } }`);
      fs.cpSync(team, path.join(site, 'own'), {recursive: true});
      fs.chownSync(path.join(site, 'own', 'private.txt'), daemon.uid, daemon.gid);
      handle = await serverInit.createServer_p(config);
      const get_p = url => support.request_p(handle.addresses()[0].port, 'GET', url);
      for (const folder of ['/team', '/own']) {
        assert.strictEqual((await get_p(folder + '/open.txt')).body, 'open\n');
        assertNotFound(await get_p(folder + '/private.txt'));
      }
      for (const url of ['/%74eam/private.txt', '//team/private.txt']) {
        const response = await get_p(url);
        assert.deepStrictEqual([response.status, response.headers.location],
          [301, '/team/private.txt'], url);
      }
    });

    it('recovers from a failed user lookup without a reload', async function() {
      fs.writeFileSync(path.join(site, 'a.txt'), 'a\n');
      const lookup = stubGroupsCommand((run, callback) => {
        setImmediate(callback, new Error('directory is down'), '', '');
      });
      let port;
      try {
        const [failed] = await get_p('/site/a.txt');
        port = handle.addresses()[0].port;
        assert.strictEqual(failed.status, 404);
      } finally {
        lookup.restore();
      }
      const again = await support.request_p(port, 'GET', '/site/a.txt');
      assert.strictEqual(again.status, 200);
    });

    it('looks the user up once for requests in a row, however slow that is', async function() {
      fs.writeFileSync(path.join(site, 'a.txt'), 'a\n');
      fs.writeFileSync(path.join(app, 'report.Rmd'), '');
      fs.writeFileSync(path.join(app, 'index.html'), 'page');
      const lookup = stubGroupsCommand((run, callback) => {
        setTimeout(() => run(callback), 1200);
      });
      try {
        await get_p('/site/a.txt');
        const port = handle.addresses()[0].port;
        for (const url of ['/site/a.txt', '/app/', '/app/'])
          assert.strictEqual((await support.request_p(port, 'GET', url)).status, 200, url);
        assert.strictEqual(lookup.callCount, 1);
      } finally {
        lookup.restore();
      }
    });

    it('looks the user up again when the configuration is loaded', async function() {
      fs.writeFileSync(path.join(site, 'a.txt'), 'a\n');
      const lookup = stubGroupsCommand();
      try {
        await get_p('/site/a.txt');
        await handle.reload_p();
        await support.request_p(handle.addresses()[0].port, 'GET', '/site/a.txt');
        assert.strictEqual(lookup.callCount, 2);
      } finally {
        lookup.restore();
      }
    });

    it('remembers the groups of run_as for a minute, but not permissions of files', async function() {
      const now = performance.now.bind(performance);
      const file = path.join(site, 'a.txt');
      const group = 12345;
      fs.writeFileSync(file, 'a\n');
      fs.chownSync(file, 0, group);
      fs.chmodSync(file, 0o640);
      let isMember = true;
      let later = 0;
      const lookup = stubGroupsCommand((run, callback) => {
        run((err, stdout, stderr) =>
          callback(err, isMember ? stdout.trim() + ' ' + group : stdout, stderr));
      });
      const clock = sinon.stub(performance, 'now').callsFake(() => now() + later);
      try {
        assert.strictEqual((await get_p('/site/a.txt'))[0].status, 200);
        const port = handle.addresses()[0].port;
        const status_p = async () =>
          (await support.request_p(port, 'GET', '/site/a.txt')).status;

        fs.chmodSync(file, 0o600);
        assert.strictEqual(await status_p(), 404, 'new permissions apply at once');
        fs.chmodSync(file, 0o640);

        isMember = false;
        later = 55 * 1000;
        assert.strictEqual(await status_p(), 200, 'after 55 seconds');
        later = 61 * 1000;
        assert.strictEqual(await status_p(), 404, 'after 61 seconds');
      } finally {
        clock.restore();
        lookup.restore();
      }
    });

    it('ignores a .shiny_app.conf that run_as cannot read, and warns', async function() {
      const conf = path.join(app, '.shiny_app.conf');
      fs.writeFileSync(conf, 'frame_options deny;', {mode: 0o600});
      const readConfig_p = () => new AppConfig(new events.EventEmitter()).readConfig_p(
        new AppSpec(app, 'daemon', '/', dir, {}));
      const warn = sinon.stub(logger, 'warn');
      try {
        assert.strictEqual(await readConfig_p(), null);
        assert.strictEqual(warn.callCount, 1);
        assert.ok(warn.firstCall.args[0].startsWith(`Ignoring ${conf}: `));
        fs.chmodSync(conf, 0o644);
        assert.strictEqual((await readConfig_p()).getValues('frame_options').value, 'deny');
      } finally {
        warn.restore();
      }
    });

    // Starts a server with this `run_as`, and returns the warnings about it.
    async function runAsWarnings_p(runAs) {
      const config = path.join(dir, 'shiny-server.conf');
      fs.writeFileSync(config, `run_as ${runAs};
        server { listen 0 127.0.0.1; log_dir ${dir};
          location /site { site_dir ${site}; }
          location /app { app_dir ${app}; }
          location /users { user_dirs; } }`);
      const warn = sinon.stub(logger, 'warn');
      try {
        handle = await serverInit.createServer_p(config);
        return warn.args.map(args => args[0]).filter(message => /run_as/.test(message));
      } finally {
        warn.restore();
      }
    }

    it('warns at startup if run_as names no account to read files as', async function() {
      const warnings = await runAsWarnings_p(':HOME_USER:');
      assert.strictEqual(warnings.length, 2, warnings.join('\n'));
      for (const location of ['/site', '/app']) {
        const warning = warnings.find(w => w.includes(`"${location}"`));
        assert.ok(warning, location);
        assert.match(warning, /run_as :HOME_USER: shiny;/);
        assert.match(warning, /shiny-server\.conf:1:1/);
      }
    });

    it('does not warn if run_as also names an account', async function() {
      assert.deepStrictEqual(await runAsWarnings_p(':HOME_USER: daemon'), []);
    });
  });

  it('does not tell a user whether a folder they cannot enter holds an app', async function() {
    const home = path.join(dir, 'home');
    const apps = path.join(home, 'ShinyApps');
    fs.mkdirSync(apps, {recursive: true});
    const nobody = support.account('nobody');
    for (const name of ['with-app', 'without']) {
      fs.mkdirSync(path.join(hidden, name));
      fs.symlinkSync(path.join(hidden, name), path.join(apps, name));
    }
    fs.writeFileSync(path.join(hidden, 'with-app', 'app.R'), '');
    // They may enter these, but not list them.
    for (const name of ['enter-app', 'enter-none']) {
      fs.mkdirSync(path.join(dir, name));
      fs.symlinkSync(path.join(dir, name), path.join(apps, name));
      fs.chmodSync(path.join(dir, name), 0o711);
    }
    fs.writeFileSync(path.join(dir, 'enter-app', 'app.R'), 'SOURCE');
    // Apps the user may see still run: a real folder, and a link to one.
    for (const folder of [path.join(apps, 'own'), path.join(dir, 'public')]) {
      fs.mkdirSync(folder);
      fs.writeFileSync(path.join(folder, 'app.R'), 'SOURCE');
    }
    fs.symlinkSync(path.join(dir, 'public'), path.join(apps, 'linked'));

    const UserDirsRouter = rewire('../dist/router/user-dirs-router');
    UserDirsRouter.__set__('userDb', Object.assign({}, userDb, {
      lookupUser_p: async () => Object.assign({}, nobody, {home: home})
    }));
    const server = await support.startRouterServer_p(
      new UserDirsRouter('/u', [], {}, ['daemon'], true));
    try {
      const statuses = {};
      for (const name of ['with-app', 'with-app/', 'with-app/x', 'without',
          'without/', 'without/x', 'enter-app', 'enter-app/', 'enter-app/x',
          'enter-none', 'enter-none/', 'enter-none/x', 'missing', 'own/', 'linked/']) {
        const r = await support.request_p(server.address().port, 'GET', '/u/nobody/' + name);
        statuses[name] = r.status;
      }
      assert.deepStrictEqual(statuses, {
        'with-app': 404, 'with-app/': 404, 'with-app/x': 404, 'without': 404,
        'without/': 404, 'without/x': 404,
        'enter-app': 301, 'enter-app/': 200, 'enter-app/x': 200,
        'enter-none': 301, 'enter-none/': 404, 'enter-none/x': 404,
        'missing': 404, 'own/': 200, 'linked/': 200
      });

      // An app's source is never served as a file: not of an app that runs, and
      // not of one whose folder couldn't be checked.
      const source_p = name =>
        support.request_p(server.address().port, 'GET', `/u/nobody/${name}/app.R`);
      for (const name of ['own', 'linked', 'enter-app'])
        assert.match((await source_p(name)).body, /^app at /, name);

      // The user is looked up once for all requests to an app behind a link.
      const lookup = stubGroupsCommand();
      const clock = sinon.stub(performance, 'now').callsFake(
        () => clock.wrappedMethod.call(performance) + 3600 * 1000);
      try {
        for (const file of ['a', 'b', 'c'])
          assert.match((await source_p('linked/' + file)).body, /^app at /);
        assert.strictEqual(lookup.callCount, 1);
      } finally {
        lookup.restore();
        clock.restore();
      }

      const check = sinon.stub(readAsUser, 'checkDirectoryAsUser')
        .rejects(Object.assign(new Error('too many open files'), {code: 'EMFILE'}));
      try {
        const failed = await source_p('linked');
        assert.doesNotMatch(failed.body, /SOURCE/);
        assert.strictEqual(failed.status, 404);
      } finally {
        check.restore();
      }
    } finally {
      server.closeAllConnections();
      server.close();
    }

    // A ShinyApps folder that is itself a link.
    fs.renameSync(apps, path.join(home, 'old'));
    fs.symlinkSync(path.join(hidden, 'with-app'), apps);
    const spec = await new UserDirsRouter('/u', [], {}, ['daemon'], true)
      .getAppSpec_p({url: '/u/nobody/'}, null);
    assert.strictEqual(spec, null);
  });

  it('looks for an app as run_as, where root may not list the folder', async function() {
    // As on NFS with root_squash.
    const folder = path.join(site, 'app');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'app.R'), 'SOURCE');
    const daemon = support.account('daemon');
    fs.chownSync(folder, daemon.uid, daemon.gid);
    fs.chmodSync(folder, 0o700);
    const refused = Object.assign(new Error('EACCES'), {code: 'EACCES'});
    const server = await support.startRouterServer_p(
      new DirectoryRouter(site, 'daemon', false, '/s', null, {}, null, 'daemon'));
    const stubs = [
      sinon.stub(fs, 'readdir').callsFake((p, ...rest) => rest.at(-1)(refused)),
      sinon.stub(fs.promises, 'stat').rejects(refused)
    ];
    try {
      const response = await support.request_p(server.address().port, 'GET', '/s/app/app.R');
      assert.strictEqual(response.body, 'app at ' + folder);
    } finally {
      stubs.forEach(stub => stub.restore());
      server.closeAllConnections();
      server.close();
    }
  });

  describe('the python setting', function() {
    // The error an app with this `python` setting shows to visitors.
    async function errorFor_p(pythonPath) {
      const appWorker = rewire('../dist/worker/app-worker');
      const spec = new AppSpec(app, 'daemon', '/', dir,
        {mode: 'shiny-python', appDefaults: {python: pythonPath}});
      const endpoint = {getAppWorkerPort: () => '1', getSharedSecret: () => ''};
      const result = await appWorker.__get__('createPyShinySpawnSpec')(
        spec, endpoint, 'id', '', '/').then(spawnSpec => spawnSpec, err => err);
      return result instanceof Error ?
        result.message.replaceAll(pythonPath, 'PATH') : result.command;
    }

    it('does not reveal what is in a folder that run_as cannot look into', async function() {
      const missing = await errorFor_p(path.join(hidden, 'missing'));
      assert.match(missing, /Can't read the python path/);
      fs.mkdirSync(path.join(hidden, 'folder'));
      fs.writeFileSync(path.join(hidden, 'program'), '', {mode: 0o755});
      for (const name of ['secret', 'folder', 'program'])
        assert.strictEqual(await errorFor_p(path.join(hidden, name)), missing, name);
    });

    it('still finds what run_as can use, even if it cannot read it', async function() {
      const program = path.join(dir, 'python');
      fs.writeFileSync(program, '', {mode: 0o711});
      const venv = path.join(dir, 'venv');
      fs.mkdirSync(path.join(venv, 'bin'), {recursive: true});
      fs.symlinkSync(program, path.join(venv, 'bin', 'python'));
      fs.chmodSync(venv, 0o711);
      assert.strictEqual(await errorFor_p(program), program);
      assert.strictEqual(await errorFor_p(venv), path.join(venv, 'bin', 'python'));
    });

    it('refuses a program that run_as cannot run, even if root can', async function() {
      const daemon = support.account('daemon');
      const program = path.join(dir, 'python');
      fs.writeFileSync(program, '');
      async function assertRuns(expected, uid, gid, mode) {
        fs.chownSync(program, uid, gid);
        fs.chmodSync(program, mode);
        const result = await errorFor_p(program);
        const label = `${uid}:${gid} ${mode.toString(8)}`;
        if (expected) assert.strictEqual(result, program, label);
        else assert.match(result, /Can't execute/, label);
      }
      await assertRuns(false, 0, 0, 0o700);
      await assertRuns(false, daemon.uid, daemon.gid, 0o611);
      await assertRuns(true, daemon.uid, daemon.gid, 0o700);
      await assertRuns(true, 0, daemon.gid, 0o710);
      await assertRuns(true, 0, 0, 0o701);
      // Only an ACL lets it.
      fs.chmodSync(program, 0o700);
      child_process.execFileSync('setfacl', ['-m', 'u:daemon:x', program]);
      assert.strictEqual(await errorFor_p(program), program);
    });

    it('says so if run_as cannot reach the program of a virtual environment', async function() {
      const venv = path.join(dir, 'venv');
      const link = path.join(venv, 'bin', 'python');
      fs.mkdirSync(path.join(venv, 'bin'), {recursive: true});
      const messages = [];
      // The same message whether or not the link leads to something.
      for (const target of ['secret', 'missing']) {
        fs.rmSync(link, {force: true});
        fs.symlinkSync(path.join(hidden, target), link);
        messages.push(await errorFor_p(venv));
      }
      assert.match(messages[0], /^Can't read 'PATH\/bin\/python': EACCES/);
      assert.strictEqual(messages[1], messages[0]);
    });

    it('still explains mistakes', async function() {
      fs.writeFileSync(path.join(dir, 'plain'), '');
      fs.mkdirSync(path.join(dir, 'empty'));
      assert.match(await errorFor_p(path.join(dir, 'missing')), /does not exist/);
      assert.match(await errorFor_p(path.join(dir, 'plain')), /Can't execute/);
      assert.match(await errorFor_p(path.join(dir, 'empty')), /does not contain bin\/python/);
    });
  });
});
