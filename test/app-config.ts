/*
 * test/app-config.ts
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

var AppConfig = require('../dist/config/app-config').AppConfig;
var SimpleEventBus = require('../dist/events/simple-event-bus');
var LocalConfigRouter = require('../dist/router/local-config-router');
var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var rewire = require('rewire');
var sinon = require('sinon');
var support = require('./support/read-as-user.ts');

describe('AppConfig', function(){
  describe('#addLocalConfig', function(){
    it('properly supplements data.', function(){
      var appConfig = new AppConfig(new SimpleEventBus());
      var merged = appConfig.addLocalConfig({
            appDir: '/dir',
            runAs: 'user',
            settings: {
              scheduler: {
                simple: {}
              }
            }
          },
          {
            appDefaults: {
              initTimeout: 50,
              idleTimeout: 10
            }
          });

      merged.should.have.keys('appDir','runAs', 'settings');
      merged.settings.should.have.keys('scheduler', 'appDefaults');
      merged.settings.appDefaults.initTimeout.should.equal(50);
      Object.keys(merged.settings.scheduler).should.eql(['simple']);

    }),
    it('properly overrides data.', function(){
      var appConfig = new AppConfig(new SimpleEventBus());
      var merged = appConfig.addLocalConfig({
            appDir: '/dir',
            runAs: 'user',
            settings: {
              scheduler: {
                simple: {}
              },
              appDefaults: {
                initTimeout: 20,
                idleTimeout: 20
              }
            }
          },
          {
            appDefaults: {
              initTimeout: 50,
              idleTimeout: 10
            }
          });

      merged.should.have.keys('appDir','runAs', 'settings');
      merged.settings.should.have.keys('scheduler', 'appDefaults');
      merged.settings.appDefaults.initTimeout.should.equal(50);
      Object.keys(merged.settings.scheduler).should.eql(['simple']);
    }),
    it('properly merges data.', function(){
      var appConfig = new AppConfig(new SimpleEventBus());
      var merged = appConfig.addLocalConfig({
          appDir: '/dir',
          runAs: 'user',
          settings: {
            appDefaults: {
              initTimeout: 20
            }
          }
        },
        {
          scheduler: {
            simple: {}
          },
          appDefaults: {
            initTimeout: 50,
            idleTimeout: 10
          }
        });

      merged.should.have.keys('appDir','runAs', 'settings');
      merged.settings.should.have.keys('scheduler', 'appDefaults');
      merged.settings.appDefaults.initTimeout.should.equal(50);
      merged.settings.appDefaults.idleTimeout.should.equal(10);
      Object.keys(merged.settings.scheduler).should.eql(['simple']);
    }),
    it('only overrides specific fields.', function(){
      var appConfig = new AppConfig(new SimpleEventBus());
      var merged = appConfig.addLocalConfig({
          appDir: '/dir',
          runAs: 'user',
          settings: {
            appDefaults: {
              initTimeout: 20
            }
          }
        },
        {
          scheduler: {
            simple: {}
          },
          appDefaults: {
            initTimeout: 50,
            idleTimeout: 10
          },
          logDir: '/abc'
        });
      merged.should.have.keys('appDir','runAs', 'settings');
      merged.settings.should.have.keys('scheduler', 'appDefaults'); //not logDir
      merged.settings.appDefaults.initTimeout.should.equal(50);
      merged.settings.appDefaults.idleTimeout.should.equal(10);
      Object.keys(merged.settings.scheduler).should.eql(['simple']);
    }),
    it('passes app settings through when replacing sched.', function(){
      var appConfig = new AppConfig(new SimpleEventBus());
      var merged = appConfig.addLocalConfig({
          appDir: '/dir',
          runAs: 'user',
          settings: {
            appDefaults: {
              initTimeout: 60,
              idleTimeout: 20
            },
            scheduler: {simple: {maxRequests: 100}},
            restart: 1232132
          }
        },
        {
          scheduler: {
            simple: {maxRequests: 3}
          },
          appDefaults: { },
          logDir: '/abc'
        });
      Object.keys(merged.settings.appDefaults).length.should.equal(2);
    });

    it('ignores bookmark_state_dir from a local app, but keeps other overrides.', function(){
      var appConfig = new AppConfig(new SimpleEventBus());
      var merged = appConfig.addLocalConfig({
          appDir: '/dir',
          runAs: 'user',
          settings: {
            appDefaults: {
              idleTimeout: 5,
              bookmarkStateDir: '/var/lib/shiny-server/bookmarks'
            }
          }
        },
        {
          appDefaults: {
            idleTimeout: 10,
            // An app trying to relocate bookmark storage to a path it controls.
            bookmarkStateDir: '/home/attacker/evil'
          }
        });
      // The app's other override still wins...
      merged.settings.appDefaults.idleTimeout.should.equal(10);
      // ...but bookmark_state_dir keeps the server-level value.
      merged.settings.appDefaults.bookmarkStateDir.should.equal(
        '/var/lib/shiny-server/bookmarks');
    });
  });

  it('ignores bookmark_state_dir in a real .shiny_app.conf', function(){
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-config-'));
    fs.writeFileSync(path.join(dir, '.shiny_app.conf'),
      'bookmark_state_dir /home/attacker/evil;\napp_idle_timeout 10;\n');
    var router = new LocalConfigRouter({
      getAppSpec_p: async function() {
        return {
          appDir: dir,
          runAs: os.userInfo().username,
          getKey: function() { return 'key'; },
          settings: {appDefaults: {idleTimeout: 5, bookmarkStateDir: '/server/bookmarks'}}
        };
      }
    }, new SimpleEventBus());
    router.setAppOverride(true);
    return router.getAppSpec_p({}, {}).then(function(appSpec) {
      // The file was read, and only this directive was ignored.
      appSpec.settings.appDefaults.idleTimeout.should.equal(10);
      appSpec.settings.appDefaults.bookmarkStateDir.should.equal('/server/bookmarks');
    }).finally(function() {
      fs.rmSync(dir, {recursive: true, force: true});
    });
  });

  it('refuses an app with an invalid .shiny_app.conf every time', async function(){
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-config-'));
    fs.writeFileSync(path.join(dir, '.shiny_app.conf'), 'no_such_directive 1;\n');
    var router = new LocalConfigRouter({
      getAppSpec_p: async function() {
        return {
          appDir: dir,
          runAs: os.userInfo().username,
          getKey: function() { return 'key'; },
          settings: {}
        };
      }
    }, new SimpleEventBus());
    router.setAppOverride(true);
    try {
      // The second time, the answer comes from the cache.
      for (var i = 0; i < 2; i++)
        await assert.rejects(router.getAppSpec_p({}, {}),
          /Invalid local app configuration file: .*no_such_directive/);
    } finally {
      fs.rmSync(dir, {recursive: true, force: true});
    }
  });

  describe('warning about an ignored bookmark_state_dir', function(){
    var dir, warn;

    beforeEach(function(){
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-config-'));
      warn = sinon.stub(logger, 'warn');
    });

    afterEach(function(){
      warn.restore();
      fs.rmSync(dir, {recursive: true, force: true});
    });

    // Reads a .shiny_app.conf twice, as two requests to the app would, and
    // resolves to the warnings that were logged.
    function warnings_p(conf, settings?){
      fs.writeFileSync(path.join(dir, '.shiny_app.conf'), conf);
      support.giveToTestUser(dir);
      // Reading as another user needs root, so use the fallback that doesn't.
      var module = rewire('../dist/config/app-config');
      module.__set__('readAsUser', support.ownerOnlyReadAsUser());
      var appConfig = new module.AppConfig(new SimpleEventBus());
      var spec = {
        appDir: dir,
        settings: settings || {},
        runAs: os.userInfo().username,
        getKey: function() { return 'key'; }
      };
      return appConfig.readConfig_p(spec).then(function() {
        return appConfig.readConfig_p(spec);
      }).then(function() {
        return warn.args.map(function(args) { return args.join(' '); });
      });
    }

    it('names the file, once', function(){
      return warnings_p('bookmark_state_dir /elsewhere;\n').then(function(warnings) {
        warnings.length.should.equal(1);
        warnings[0].should.containEql('bookmark_state_dir');
        warnings[0].should.containEql(path.join(dir, '.shiny_app.conf'));
      });
    });

    it('covers an app in a home directory', function(){
      return warnings_p('bookmark_state_dir /elsewhere;\n',
        {readFilesAs: support.testUserName()}).then(function(warnings) {
          warnings.length.should.equal(1);
          warnings[0].should.containEql('bookmark_state_dir');
        });
    });

    it('is not given for other settings', function(){
      return warnings_p('app_idle_timeout 10;\n').then(function(warnings) {
        warnings.should.eql([]);
      });
    });
  });
});
