/*
 * test/user-dirs-files.js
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

// The other places, besides static serving, where root reads files in a
// user's home directory: UserDirsRouter marks the app so later code knows,
// and the local .shiny_app.conf and the error pages' log tail then read
// with the user's permissions. Uses the owner-only fallback, so it runs
// anywhere without root.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var rewire = require('rewire');
var sinon = require('sinon');
var { AppSpec } = require('../lib/worker/app-spec');
var SimpleEventBus = require('../lib/events/simple-event-bus');
var support = require('./support/read-as-user');

describe('Files in a user\'s home directory', function() {
  var ownerOnly = support.ownerOnlyReadAsUser();
  var username = support.testUserName();
  var home;

  before(function() {
    home = support.makeFixture(function(d) {
      var apps = path.join(d, 'ShinyApps');
      fs.mkdirSync(path.join(apps, 'app'), {recursive: true});
      fs.writeFileSync(path.join(apps, 'app', 'app.R'), '# app\n');
      fs.mkdirSync(path.join(apps, 'own-conf'));
      fs.writeFileSync(path.join(apps, 'own-conf', '.shiny_app.conf'),
        'app_idle_timeout 5;\n');
      fs.mkdirSync(path.join(apps, 'linked-conf'));
      fs.symlinkSync(support.ROOT_OWNED_FILE,
        path.join(apps, 'linked-conf', '.shiny_app.conf'));
      fs.mkdirSync(path.join(apps, 'log'));
      fs.writeFileSync(path.join(apps, 'log', 'own.log'), 'line 1\nline 2\n');
      fs.symlinkSync(support.ROOT_OWNED_FILE, path.join(apps, 'log', 'linked.log'));
      fs.writeFileSync(path.join(apps, 'catalog.txt'), 'ok\n');
      fs.mkdirSync(path.join(apps, '数据'));
      fs.writeFileSync(path.join(apps, '数据', '文件.txt'), 'data\n');
      support.giveToTestUser(d);
    });
  });

  after(function() {
    support.removeFixture(home);
  });

  describe('UserDirsRouter', function() {
    function makeRouter(settings, readAs, dirIndex) {
      var UserDirsRouter = rewire('../lib/router/user-dirs-router');
      var realUserDb = require('../lib/core/user-db');
      // The real user, but with the fixture as their home directory.
      UserDirsRouter.__set__('userDb', Object.assign({}, realUserDb, {
        lookupUser_p: function(name) {
          return realUserDb.lookupUser_p(name).then(function(pw) {
            return pw && Object.assign({}, pw, {home: home});
          });
        }
      }));
      // Read files with the owner-only check: the kernel check needs root.
      var DirectoryRouter = rewire('../lib/router/directory-router');
      DirectoryRouter.__set__('readAsUser', readAs || ownerOnly);
      UserDirsRouter.__set__('DirectoryRouter', DirectoryRouter);
      return new UserDirsRouter('/users', [], settings, [':HOME_USER:'],
        !!dirIndex);
    }

    function appSpecFor_p(settings) {
      return makeRouter(settings)
        .getAppSpec_p({url: '/users/' + username + '/app/'});
    }

    describe('when the user and group lookup fails', function() {
      // As when users come from LDAP and the directory server is down.
      var server;
      var port;
      var getgrouplist;

      before(function() {
        var realPosix = require('../build/Release/posix');
        getgrouplist = sinon.stub(realPosix, 'getgrouplist')
          .throws(new Error('getgrouplist: directory server unreachable'));
        // Made after the stub, so its copy of posix has it too.
        var failingLookup = support.ownerOnlyReadAsUser();
        return support.startRouterServer_p(makeRouter({}, failingLookup))
        .then(function(s) {
          server = s;
          port = server.address().port;
        });
      });

      after(function() {
        getgrouplist.restore();
        if (server) {
          server.closeAllConnections();
          server.close();
        }
      });

      it('still routes an app, which reads no file as the user', function() {
        return support.request_p(port, 'GET', '/users/' + username + '/app/')
        .then(function(r) {
          assert.strictEqual(r.status, 200);
          assert.strictEqual(r.body, 'app at ' + path.join(home, 'ShinyApps', 'app'));
          assert.strictEqual(getgrouplist.callCount, 0);
        });
      });

      it('answers 404 for a file it then cannot check, and logs an error', function() {
        var logError = sinon.spy(logger, 'error');
        return support.request_p(port, 'GET',
          '/users/' + username + '/catalog.txt')
        .then(function(r) {
          assert.strictEqual(r.status, 404);
          assert.ok(getgrouplist.callCount > 0);
          assert.ok(logError.getCalls().some(function(call) {
            return String(call.args[0]).indexOf('directory server unreachable') >= 0;
          }), JSON.stringify(logError.args));
        })
        .finally(function() {
          logError.restore();
        });
      });
    });

    describe('the block on ~/ShinyApps/log', function() {
      var server;
      var port;

      before(function() {
        return support.startRouterServer_p(makeRouter({}, null, true))
        .then(function(s) {
          server = s;
          port = server.address().port;
        });
      });

      after(function() {
        if (server) {
          server.closeAllConnections();
          server.close();
        }
      });

      // The URL's spelling must not matter: these all reach the log folder.
      ['/log/own.log', '/%6Cog/own.log', '/%6cog/', '//log/own.log',
       '/app/../log/own.log',
       // Escapes that aren't UTF-8 are decoded another way.
       '/%u006Cog/own.log', '/%6Cog/%E9', '/%6Cog/%E6%95%B0'].forEach(function(p) {
        it('forbids ' + p, function() {
          return support.request_p(port, 'GET', '/users/' + username + p)
          .then(function(r) {
            assert.strictEqual(r.status, 403);
            assert.ok(r.body.indexOf('line 1') < 0, r.body);
          });
        });
      });

      it('leaves the folder out of the listing', function() {
        return support.request_p(port, 'GET', '/users/' + username + '/')
        .then(function(r) {
          assert.strictEqual(r.status, 200);
          assert.ok(r.body.indexOf('catalog.txt') >= 0, r.body);
          assert.ok(r.body.indexOf('href="log') < 0, r.body);
        });
      });

      it('still lists and serves names outside ASCII', function() {
        var dirUrl = '/users/' + username + '/' + encodeURIComponent('数据') + '/';
        var fileHref = encodeURIComponent('文件.txt');
        return support.request_p(port, 'GET', dirUrl)
        .then(function(r) {
          assert.strictEqual(r.status, 200);
          assert.ok(r.body.indexOf(fileHref) >= 0, r.body);
          return support.request_p(port, 'GET', dirUrl + fileHref);
        })
        .then(function(r) {
          assert.strictEqual(r.status, 200);
          assert.strictEqual(r.body, 'data\n');
        });
      });

      it('still serves a file whose name only contains "log"', function() {
        return support.request_p(port, 'GET',
          '/users/' + username + '/catalog.txt')
        .then(function(r) {
          assert.strictEqual(r.status, 200);
          assert.strictEqual(r.body, 'ok\n');
        });
      });
    });

    it('marks the app as being in the user\'s directory', function() {
      return appSpecFor_p({}).then(function(appSpec) {
        assert.ok(appSpec instanceof AppSpec);
        assert.strictEqual(appSpec.settings.readFilesAs, username);
      });
    });
  });

  describe('a local .shiny_app.conf', function() {
    function readConfig_p(appName) {
      var appConfigModule = rewire('../lib/config/app-config');
      appConfigModule.__set__('readAsUser', ownerOnly);
      var appConfig = new appConfigModule.AppConfig(new SimpleEventBus());
      var appSpec = new AppSpec(path.join(home, 'ShinyApps', appName),
        username, '/users/' + username + '/' + appName, null,
        {readFilesAs: username});
      return appConfig.readConfig_p(appSpec);
    }

    it('is read when the user can read it', function() {
      return readConfig_p('own-conf').then(function(conf) {
        assert.ok(conf);
        assert.strictEqual(conf.getValues('app_idle_timeout').timeout, 5);
      });
    });

    it('is ignored, as if absent, when it is a symlink to a file the user cannot read', function() {
      return readConfig_p('linked-conf').then(function(conf) {
        assert.strictEqual(conf, null);
      });
    });

    it('is absent when there is none', function() {
      return readConfig_p('app').then(function(conf) {
        assert.strictEqual(conf, null);
      });
    });
  });

  describe('the error pages\' log tail', function() {
    function tail_p(logName) {
      var fsutil = rewire('../lib/core/fsutil');
      fsutil.__set__('readAsUser', ownerOnly);
      return fsutil.safeTail_p(path.join(home, 'ShinyApps', 'log', logName),
        8192, username);
    }

    it('is read when the user can read the log', function() {
      return tail_p('own.log').then(function(text) {
        assert.strictEqual(text, 'line 1\nline 2\n');
      });
    });

    it('is empty when the log is a symlink to a file the user cannot read', function() {
      return tail_p('linked.log').then(function(text) {
        assert.strictEqual(text, '');
      });
    });
  });
});
