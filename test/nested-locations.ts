/*
 * nested-locations.ts
 *
 * Copyright (C) 2009-13 by RStudio, Inc.
 *
 * This program is licensed to you under the terms of version 3 of the
 * GNU Affero General Public License. This program is distributed WITHOUT
 * ANY EXPRESS OR IMPLIED WARRANTY, INCLUDING THOSE OF NON-INFRINGEMENT,
 * MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. Please refer to the
 * AGPL (http://www.gnu.org/licenses/agpl-3.0.txt) for more details.
 *
 */

var assert = require('assert');
var path = require('path');
var util = require('util');
var _ = require('underscore');
var fs = require('fs');
var rewire = require("rewire");
var Q = require('q');
var sinon = require('sinon');
var paths = require('../dist/core/paths');
var userDb = require('../dist/core/user-db');
var support = require('./support/read-as-user.ts');
var testConfig = require('./support/config.ts');

var config_router = rewire('../dist/router/config-router');

// Don't check if permissions are valid, as this would require us to
// run the tests as root
config_router.__set__("checkPermissions", function() {});

function testBadConfig(desc, configFile, errorPattern) {
  it(desc, function(done) {
    config_router.createRouter_p(configFile, null)
    .then(
      function(router) {
        done(new Error('expected an error'));
      },
      function(err) {
        if (errorPattern.test(err.message)) {
          done();
        } else {
          done(err);
        }
      }
    )
  });
}

describe('Nested locations', function() {
  it('can parse valid configs', function(done) {
    var configFile = paths.projectFile('test/configs/valid.config');
    config_router.createRouter_p(configFile, null)
    .then(function(router) {
      var locs = router.servers[0].$locations;
      var locB = locs[0];
      var locC = locs[1];
      var locD = locs[2];
      var locA = locs[3];
      locB.$prefix.should.equal('/a/b/');
      locB.$settings.appDefaults.idleTimeout.should.equal(5);
      locC.$prefix.should.equal('/a/c/');
      locC.$settings.appDefaults.idleTimeout.should.equal(30);
      locD.$router.$dirIndex.should.equal(false);
      locD.$router.$root.should.equal('/srv/shiny-server');
      locA.$dirIndex.should.equal(true);
      locA.$root.should.equal('/srv/shiny-server');
    })
    .then(done, done)
    .done();
  });

  testBadConfig(
    'detects invalid nesting',
    paths.projectFile('test/configs/bad1.config'),
    /may not inherit the app_dir directive/
  );
  
  testBadConfig(
    'detects no hosting model',
    paths.projectFile('test/configs/bad2.config'),
    /must contain \(or inherit\)/
  );

  describe('answering requests', function() {
    var cfg, router, server;

    async function start_p(text, files, links?) {
      cfg = testConfig.write('run_as $USER; log_dir $DIR/log;' +
        ' server { listen 0 127.0.0.1; ' + text + ' }', files);
      for (const [link, target] of Object.entries(links || {}))
        fs.symlinkSync(path.join(cfg.dir, target), path.join(cfg.dir, link));
      router = await config_router.createRouter_p(cfg.path, null);
      server = await support.startRouterServer_p(router);
    }

    function stop() {
      server.closeAllConnections();
      server.close();
      cfg.cleanup();
    }

    afterEach(stop);

    function get_p(url) {
      return support.request_p(server.address().port, 'GET', url);
    }

    // What the router says about a SockJS connection, which has no response.
    function connect_p(url) {
      return router.getAppSpec_p({
        url: url, headers: {host: 'x'}, address: {address: '127.0.0.1', port: 1}
      });
    }

    it('does not ask the outer location about a site_dir they share', async function() {
      await start_p(`location / { site_dir $DIR/site; directory_index on;
        location /team { directory_index off; location /sub { log_dir $DIR/sub; } } }`,
        {'site/team/sub/a.txt': 'a', 'site/other/a.txt': 'a'});
      assert.strictEqual((await get_p('/other/')).status, 200);
      for (const url of ['/team/', '/team/sub/'])
        assert.strictEqual((await get_p(url)).status, 404, url);
      assert.strictEqual((await get_p('/team/sub/a.txt')).body, 'a');
    });

    it('never asks the outer location, whatever the inner one hosts', async function() {
      // In all of these, only the outer location lists folders.
      const inner = dir => `location /team { site_dir ${dir}; directory_index off; }`;
      const outer = (dir, more) => `location / { site_dir ${dir}; directory_index on; ${more} }`;
      const files = {'site/team/a.txt': 'a', 'data/team/sub/a.txt': 'a',
        'linked/team/b.txt': '', 'other/b.txt': ''};
      const cases = {
        'a folder inside the outer one': [outer('$DIR/site', inner('$DIR/site/team'))],
        'an unrelated folder': [outer('$DIR/site', inner('$DIR/other'))],
        'a folder that a link deeper in the outer one leads to': [
          outer('$DIR/linked', inner('$DIR/data/team')), {'linked/team/sub': 'data/team/sub'}, '/team/sub/'],
        'home directories': [outer('$DIR/site', 'location /team { user_dirs; }')],
        'the same URL path': [`location /team { site_dir $DIR/other; } ${outer('$DIR/site', '')}
          location /team { site_dir $DIR/site/team; directory_index on; }`],
        'two levels up': [outer('$DIR/site', `location /team { site_dir $DIR/other; directory_index off;
          location /sub { log_dir $DIR/sub; } }`), {'site/team/sub': 'data'}, '/team/sub/'],
        'not nested': [inner('$DIR/site/team') + outer('$DIR/site', '')],
        'not nested, and listed last': [outer('$DIR/site', '') + inner('$DIR/site/team')]
      };
      const statuses = {};
      for (const [name, [text, links, url]] of Object.entries(cases)) {
        await start_p(text, files, links);
        assert.strictEqual((await get_p('/')).status, 200, name);
        statuses[name] = (await get_p(url || '/team/')).status;
        stop();
      }
      assert.deepStrictEqual(statuses, _.mapObject(cases, () => 404));
    });

    it('does not ask user_dirs about a site_dir in a home directory', async function() {
      const lookupUser_p = sinon.stub(userDb, 'lookupUser_p').callsFake(async name =>
        Object.assign({}, await lookupUser_p.wrappedMethod(name), {home: cfg.dir}));
      try {
        await start_p(`location /u { user_dirs; directory_index on;
          location /$USER { site_dir $DIR/ShinyApps; directory_index off; } }`,
          {'ShinyApps/folder/a.txt': 'a'});
        const home = '/u/' + testConfig.processUser;
        assert.strictEqual((await get_p(home + '/folder/a.txt')).body, 'a');
        assert.strictEqual((await get_p(home + '/folder/')).status, 404);
      } finally {
        lookupUser_p.restore();
      }
    });

    it('goes by the exact URL for an exact redirect', async function() {
      await start_p(`location / { site_dir $DIR/site;
        location /old { redirect "/new" 302 true; location /sub { log_dir $DIR/sub; } }
        location /all { redirect "/new" 302 false; } }`,
        {'site/old/a.txt': 'a', 'site/old/sub/a.txt': 'a', 'site/all/a.txt': 'a'});
      for (const url of ['/old', '/old/', '/all/a.txt'])
        assert.strictEqual((await get_p(url)).headers.location, '/new', url);
      assert.strictEqual((await get_p('/old/a.txt')).body, 'a');
      assert.strictEqual((await get_p('/%6Fld')).headers.location, '/old');
      // This location inherits a redirect that isn't for its URL.
      assert.strictEqual((await get_p('/old/sub/a.txt')).status, 404);
    });

    it('can redirect the URL of a user_dirs location to a page elsewhere', async function() {
      const lookupUser_p = sinon.stub(userDb, 'lookupUser_p').callsFake(async name =>
        Object.assign({}, await lookupUser_p.wrappedMethod(name), {home: cfg.dir}));
      try {
        await start_p(`location /users { redirect "/people/" 302 true; }
          location /users { user_dirs; } location / { site_dir $DIR/site; }`,
          {'site/people/index.html': 'page', 'ShinyApps/app/app.R': ''});
        for (const url of ['/users', '/users/'])
          assert.strictEqual((await get_p(url)).headers.location, '/people/', url);
        assert.strictEqual((await get_p('/people/')).body, 'page');
        // An app, because reading a file here needs root on Linux.
        assert.ok(await connect_p(`/users/${testConfig.processUser}/app/`));
      } finally {
        lookupUser_p.restore();
      }
    });

    it('does not lift the members_of of a location inside user_dirs', async function() {
      const stubs = [
        sinon.stub(userDb, 'lookupUser_p').callsFake(async name =>
          Object.assign({}, await stubs[0].wrappedMethod(testConfig.processUser),
            {name: name, home: cfg.dir})),
        sinon.stub(userDb, 'lookupGroup').returns({gid: 987654})
      ];
      try {
        await start_p(`location /u { user_dirs;
          location /restricted { members_of staff; } }`, {'ShinyApps/app/app.R': ''});
        assert.ok(await connect_p('/u/other/app/'));
        assert.strictEqual(await connect_p('/u/restricted/app/'), null);
      } finally {
        stubs.forEach(stub => stub.restore());
      }
    });

    it('redirects other spellings of a location to the one in the config', async function() {
      await start_p(`location /top { app_dir $DIR/app; }
        location / { site_dir $DIR/site; log_dir $DIR/outer;
          location /team { log_dir $DIR/team; location /sub { log_dir $DIR/sub; } }
          location /my%20app/ { app_dir $DIR/app; } }`,
        {'site/team/app/app.R': '', 'app/app.R': ''});
      const redirects = {
        '/%74eam/app/?a=%31': '/team/app/?a=%31',
        '//team//app/': '/team//app/',
        '/%74eam': '/team',
        '/team//s%75b/%61': '/team/sub/%61',
        '/%74op/x': '/top/x',
        '/m%79%20app/x': '/my%20app/x'
      };
      for (const [url, target] of Object.entries(redirects)) {
        const response = await get_p(url);
        assert.deepStrictEqual([response.status, response.headers.location], [301, target], url);
        assert.strictEqual(await connect_p(url), null, url);
      }
      assert.strictEqual(path.basename((await connect_p('/team/app/')).logDir), 'team');
    });

    it('leaves alone what is not another spelling of a location', async function() {
      await start_p(`location / { site_dir $DIR/site;
        location /team { log_dir $DIR/team; } }`,
        {'site/team/a.txt': 'a', 'site/teams/a.txt': 'a',
          'site/x/team/a.txt': 'a', 'site/b c/a.txt': 'a'});
      for (const url of ['/team/a.txt', '/teams/a.txt', '/x/team/a.txt', '//x/%74eam/a.txt', '/b%20c/a.txt'])
        assert.strictEqual((await get_p(url)).body, 'a', url);
      assert.strictEqual((await get_p('/team%2Fa.txt')).status, 404);
      assert.strictEqual((await get_p('/./team/')).status, 403);
    });

    it('accepts a location path that is not written as browsers send it', async function() {
      // How the config has it: how browsers send it, and other spellings.
      const names = {
        '/b c': ['/b%20c', '/%62%20c'],
        '/\u65e5\ud83d\ude00': ['/%E6%97%A5%F0%9F%98%80', '/%e6%97%a5%f0%9f%98%80'],
        '/a{b': ['/a%7Bb', '/a{b'],
        '/a[1]': ['/a[1]', '/a%5B1%5D', '//a[1]'],
        "/o'b": ["/o'b", '/o%27b'],
        '/my%5Fapp': ['/my_app', '/my%5Fapp'],
        '/caf%c3%a9': ['/caf%C3%A9', '/caf%c3%a9'],
        '//team': ['/team', '//team'],
        '/two//': ['/two', '//two']
      };
      await start_p('location / { site_dir $DIR/site; directory_index on; ' +
        Object.keys(names).map(name =>
          `location "${name}" { directory_index off; }`).join(' ') + ' }',
        Object.fromEntries(Object.keys(names).map(name =>
          [`site/${decodeURIComponent(name)}/a.txt`, 'a'])));
      for (const [usual, ...others] of Object.values(names)) {
        assert.strictEqual((await get_p(usual + '/')).status, 404, usual);
        assert.strictEqual((await get_p(usual + '/a.txt')).body, 'a', usual);
        for (const other of others)
          assert.strictEqual((await get_p(other + '/')).headers.location, usual + '/', other);
      }
    });

    it('never redirects in circles', async function() {
      // The first two are the same location. Of a URL that also has an @, the
      // parser escapes the '.
      await start_p(['/same', '/s%61me', "/o'b"].map(name =>
        `location "${name}" { site_dir $DIR/site; }`).join(' '), {'site/a.txt': 'a'});
      for (const url of ['/same/x', "/o'b/a@b"])
        assert.strictEqual((await get_p(url)).status, 404, url);
      for (const url of ['/s%61me/x', '/sam%65/x'])
        assert.strictEqual((await get_p(url)).headers.location, '/same/x', url);
    });
  });

  describe('choosing a server', function() {
    let cfg, router;

    // Every server is for the same port, and serves a folder with its name.
    async function load_p(servers) {
      const files = {};
      const text = Object.entries(servers).map(([name, options]) => {
        files[`${name}/app/app.R`] = files[`${name}/only-${name}/app.R`] = '';
        return `server { ${options} location / { site_dir $DIR/${name}; } }`;
      });
      cfg = testConfig.write('run_as $USER; log_dir $DIR/log; ' + text.join(' '), files);
      router = await config_router.createRouter_p(cfg.path, null);
    }

    afterEach(() => cfg.cleanup());

    // The folder that serves this app, or null.
    async function serverOf_p(host, app, address?) {
      const spec = await router.getAppSpec_p({url: `/${app}/`, headers: {host: host},
        address: {address: address || '127.0.0.1', port: 3838}});
      return spec && path.basename(path.dirname(spec.appDir));
    }

    it('asks only the one that matches best, in any order', async function() {
      const servers = {
        any: 'listen 3838;',
        ip: 'listen 3838 127.0.0.1;',
        named: 'listen 3838; server_name a.test;'
      };
      for (const names of [['any', 'ip', 'named'], ['named', 'ip', 'any'], ['ip', 'named', 'any']]) {
        await load_p(_.object(names.map(name => [name, servers[name]])));
        assert.strictEqual(await serverOf_p('a.test', 'app'), 'named', names);
        assert.strictEqual(await serverOf_p('b.test', 'app'), 'ip', names);
        assert.strictEqual(await serverOf_p('b.test', 'app', '10.0.0.1'), 'any', names);
        assert.strictEqual(await serverOf_p('a.test', 'only-any'), null, names);
        assert.strictEqual(await serverOf_p('b.test', 'only-any'), null, names);
        cfg.cleanup();
      }
    });

    it('has no answer if none matches', async function() {
      await load_p({named: 'listen 3838; server_name a.test;'});
      assert.strictEqual(await serverOf_p('b.test', 'app'), null);
    });
  });

});
