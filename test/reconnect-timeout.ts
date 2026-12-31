/*
 * test/reconnect-timeout.ts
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

// The reconnect_timeout directive: how it is read, and that the server and the
// real browser client both turn it into the same window. That a running server
// uses it is in test/integration/reconnect-timeout.ts, and that app pages carry
// it is in test/integration-r/reconnect-timeout.ts.

var assert = require('assert');
var EventEmitter = require('events').EventEmitter;
var fs = require('fs');
var os = require('os');
var path = require('path');
var sinon = require('sinon');
var Q = require('q');
var config = require('../dist/config/config');
var paths = require('../dist/core/paths');
var configRouterUtil = require('../dist/router/config-router-util');
var LocalConfigRouter = require('../dist/router/local-config-router');
var RobustSockJS = require('../dist/proxy/robust-sockjs');
var SimpleEventBus = require('../dist/events/simple-event-bus');
var clientReconnect = require('shiny-server-client/lib/decorators/reconnect');

var LOCATION = 'server { location / { app_idle_timeout 7; } }';

function readConfig_p(text) {
  return config.readData_p(text, '/tmp/test.conf',
    paths.projectFile('config/shiny-server-rules.config'));
}

/** The appDefaults of the one location in `text`. */
function appDefaults_p(text) {
  return readConfig_p(text).then(function(conf) {
    return configRouterUtil.parseApplication({}, conf.search('location')[0], true)
      .appDefaults;
  });
}

function assertRejects_p(text, pattern) {
  return assert.rejects(Promise.resolve(appDefaults_p(text)), function(err) {
    assert.match(err.message, pattern);
    assert.match(err.message, /reconnect_timeout/);
    assert.match(err.message, /\/tmp\/test\.conf:1:1/);
    return true;
  });
}

describe('reconnect_timeout', function() {
  describe('in the server config', function() {
    it('reaches every location, in seconds', function() {
      return appDefaults_p('reconnect_timeout 60; ' + LOCATION).then(function(d) {
        assert.strictEqual(d.reconnectTimeout, 60);
        assert.strictEqual(d.idleTimeout, 7);
      });
    });

    it('adds nothing to the app settings when it is absent', function() {
      return appDefaults_p(LOCATION).then(function(d) {
        assert.ok(!('reconnectTimeout' in d));
      });
    });

    it('accepts the longest delay a timer can hold, and no more', function() {
      return appDefaults_p('reconnect_timeout 2147483; ' + LOCATION)
      .then(function(d) {
        assert.strictEqual(d.reconnectTimeout, 2147483);
        return assertRejects_p('reconnect_timeout 2147484; ' + LOCATION,
          /from 1 to 2147483/);
      });
    });

    ['0', '-5', '99999999999999999999999'].forEach(function(value) {
      it('rejects ' + value, function() {
        return assertRejects_p('reconnect_timeout ' + value + '; ' + LOCATION,
          /from 1 to 2147483/);
      });
    });

    ['abc', '1.5', '30s'].forEach(function(value) {
      it('rejects ' + value + ', naming the directive and the line', function() {
        return assertRejects_p('reconnect_timeout ' + value + '; ' + LOCATION,
          /not a valid Integer/);
      });
    });

    // One table on the server holds the dropped connections of every app.
    it('is refused inside a server or a location', function() {
      return assert.rejects(Promise.resolve(
        readConfig_p('server { reconnect_timeout 60; }')), /can't be used here/)
      .then(function() {
        return assert.rejects(Promise.resolve(readConfig_p(
          'server { location / { reconnect_timeout 60; } }')),
          /can't be used here/);
      });
    });
  });

  // An app can't change how long the server waits, so its page must not claim
  // another window than the server's.
  it('is ignored, with a warning, in a .shiny_app.conf', function() {
    var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-timeout-'));
    fs.writeFileSync(path.join(dir, '.shiny_app.conf'),
      'reconnect_timeout 999;\napp_idle_timeout 10;\n');
    var warn = sinon.stub(logger, 'warn');
    var router = new LocalConfigRouter({
      getAppSpec_p: function() {
        return Q({
          appDir: dir,
          runAs: os.userInfo().username,
          getKey: function() { return 'key'; },
          settings: {appDefaults: {idleTimeout: 5, reconnectTimeout: 60}}
        });
      }
    }, new SimpleEventBus());
    router.setAppOverride(true);
    return router.getAppSpec_p({}, {}).then(function(appSpec) {
      assert.strictEqual(appSpec.settings.appDefaults.idleTimeout, 10);
      assert.strictEqual(appSpec.settings.appDefaults.reconnectTimeout, 60);
      assert.strictEqual(warn.callCount, 1);
      assert.match(warn.firstCall.args[0], /Ignoring reconnect_timeout/);
    }).fin(function() {
      warn.restore();
      fs.rmSync(dir, {recursive: true, force: true});
    });
  });

  // Both ends for real, on a fake clock: the server's table of dropped
  // connections, and the reconnect code of the shiny-server-client release that
  // app pages load. With no setting, each falls back to a default of its own,
  // so this also notices if a new client release changes the one it has.
  describe('window', function() {
    var clock;

    beforeEach(function() {
      // See the comment in test/scheduler.ts: faking nextTick wedges Q.
      clock = sinon.useFakeTimers({toNotFake: ['nextTick', 'queueMicrotask']});
    });

    afterEach(function() {
      clock.restore();
    });

    /** Whether the server still has the session `ms` after losing its conn. */
    function serverKeeps(timeout, ms) {
      var registry = new RobustSockJS(timeout);
      var conn = {
        url: '/__sockjs__/n=1234/',
        close: function() {},
        write: function() {},
        emit: function(_event?) {}
      };
      registry.robustify(conn);
      conn.emit('close');
      clock.tick(ms);
      return '1234' in registry._connections;
    }

    /** How long after losing its connection the browser gives up, in ms. */
    function clientGivesUpAfter_p(options) {
      var ctx = new EventEmitter();
      var physical = [];
      function factory(url, ctx, callback) {
        var conn: any = {readyState: 0, url: url, close: function() {}, send: function() {}};
        physical.push(conn);
        callback(null, conn);
        if (physical.length > 1) {
          // Still no network.
          setTimeout(function() { conn.readyState = 3; conn.onclose({}); }, 0);
        }
      }
      var lostAt;
      var gaveUpAt = null;
      ctx.on('reconnect-failure', function() { gaveUpAt = Date.now(); });
      clientReconnect.decorate(factory, options)('/__sockjs__/', ctx, function() {});
      return clock.tickAsync(10).then(function() {
        physical[0].readyState = 1;
        physical[0].onopen({});
        return clock.tickAsync(10);
      }).then(function() {
        physical[0].readyState = 3;
        lostAt = Date.now();
        physical[0].onclose({wasClean: false, code: 1006});
        return clock.tickAsync(200000);
      }).then(function() {
        assert.notStrictEqual(gaveUpAt, null, 'the client never gave up');
        return gaveUpAt - lostAt;
      });
    }

    // The last attempt starts when the window ends, and a failed attempt takes
    // connectErrorDelay (500 ms) to be reported.
    [
      {name: 'is 15 seconds by default', seconds: undefined, ms: 15000},
      {name: 'can be longer', seconds: 90, ms: 90000},
      {name: 'can be shorter', seconds: 5, ms: 5000}
    ].forEach(function(c) {
      it(c.name + ', in the server and in the browser', function() {
        assert.strictEqual(serverKeeps(c.seconds, c.ms - 1), true);
        assert.strictEqual(serverKeeps(c.seconds, c.ms), false);
        var options = c.seconds ? {reconnectTimeout: c.seconds * 1000} : {};
        return clientGivesUpAfter_p(options).then(function(ms) {
          assert.ok(ms >= c.ms && ms <= c.ms + 600,
            'expected the client to give up after about ' + c.ms +
            ' ms, but it took ' + ms);
        });
      });
    });
  });
});
