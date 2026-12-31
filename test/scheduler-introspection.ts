/*
 * test/scheduler-introspection.ts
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

// Scheduler.shutdown() and Scheduler.dump() can't wait for a launch: they need
// to know right away which workers have a handle (WorkerEntry's `handle`).
// These tests pin what follows from that ("a worker whose launch has completed
// gets killed; one still starting up does not").

var assert = require('assert');
var { setTimeout: delay } = require('timers/promises');
var sinon = require('sinon');
var rewire = require('rewire');
var { AppSpec } = require('../dist/worker/app-spec.js');
var SimpleEventBus = require('../dist/events/simple-event-bus');

var Scheduler = rewire('../dist/scheduler/scheduler.js');

var appSpec = new AppSpec('/var/shiny-www/01_hello/', 'jeff', '', '/tmp', {});

describe('Scheduler introspection', function() {
  var scheduler;
  var killSpy;
  var launchDeferred;
  var exitDeferred;

  beforeEach(function() {
    killSpy = sinon.spy();
    launchDeferred = Promise.withResolvers<any>();
    exitDeferred = Promise.withResolvers<any>();

    Scheduler.__set__('app_worker', {
      launchWorker_p: function() {
        return launchDeferred.promise;
      }
    });
    // The real lookup shells out to `id`/`getent`, which can take longer than
    // the fixed delays below, leaving a launch that should have completed
    // still pending.
    Scheduler.__set__('userDb', {
      lookupUser_p: function() {
        return Promise.resolve({name: 'jeff', uid: 1000, gid: 1000,
          home: '/home/jeff'});
      }
    });

    scheduler = new Scheduler(new SimpleEventBus(), appSpec);
    scheduler.setTransport({
      alloc_p: function() {
        return Promise.resolve({
          getLogFileSuffix: function() { return ''; },
          ToString: function() { return 'Port 1234'; },
          toString: function() { return 'port 1234'; },
          getSharedSecret: function() { return 'secret'; },
          connect_p: function() { return Promise.resolve(true); },
          free: function() {}
        });
      }
    });
  });

  afterEach(function() {
    // Each spawned worker arms an idle timer (5s by default) that nothing in
    // these tests ever fires. Left armed, it keeps the mocha process alive for
    // five seconds after the last test and then logs a confusing "Failed to
    // kill process" from a worker whose test finished long ago.
    Object.values<any>(scheduler.$workers).forEach(function(entry) {
      entry.close();
    });
  });

  function completeLaunch() {
    launchDeferred.resolve({
      kill: killSpy,
      getExit_p: function() { return exitDeferred.promise; },
      isRunning: function() { return true; }
    });
    // Let spawnWorker's promise chain run to the point where the WorkerEntry's
    // promise is resolved with an AppWorkerHandle.
    return delay(20);
  }

  describe('shutdown()', function() {
    it('kills a worker whose launch has completed', function() {
      scheduler.spawnWorker(appSpec, null, true);
      return completeLaunch().then(function() {
        scheduler.shutdown();
        assert.strictEqual(killSpy.callCount, 1);
        // `true` means "notify the app first" -- a graceful shutdown.
        assert.deepStrictEqual(killSpy.firstCall.args, [true]);
      });
    });

    it('leaves a still-launching worker alone', function() {
      // The launch promise is still pending, so there is no handle
      // yet; calling .kill on it would throw.
      scheduler.spawnWorker(appSpec, null, true);
      return delay(20).then(function() {
        assert.doesNotThrow(function() { scheduler.shutdown(); });
        assert.strictEqual(killSpy.callCount, 0);
      });
    });

    it('does not throw when a worker failed to launch', function() {
      scheduler.spawnWorker(appSpec, null, true);
      launchDeferred.reject(new Error('R would not start'));
      return delay(20).then(function() {
        assert.doesNotThrow(function() { scheduler.shutdown(); });
        assert.strictEqual(killSpy.callCount, 0);
      });
    });

    it('swallows an error thrown by kill()', function() {
      // One uncooperative worker must not stop the others from being killed.
      killSpy = sinon.stub().throws(new Error('no such process'));
      scheduler.spawnWorker(appSpec, null, true);
      return completeLaunch().then(function() {
        assert.doesNotThrow(function() { scheduler.shutdown(); });
        assert.strictEqual(killSpy.callCount, 1);
      });
    });

    it('does nothing when there are no workers', function() {
      assert.doesNotThrow(function() { scheduler.shutdown(); });
      assert.strictEqual(killSpy.callCount, 0);
    });
  });

  describe('when the app exits', function() {
    var connects;
    var free;
    var vacant;

    beforeEach(function() {
      connects = true;
      free = sinon.spy();
      vacant = sinon.spy();
      var eventBus = new SimpleEventBus();
      eventBus.on('vacantSched', vacant);
      scheduler = new Scheduler(eventBus, appSpec);
      scheduler.setTransport({
        alloc_p: function() {
          return Promise.resolve({
            getLogFileSuffix: function() { return '1234'; },
            ToString: function() { return 'Port 1234'; },
            toString: function() { return 'port 1234'; },
            connect_p: function() { return Promise.resolve(connects); },
            free: free
          });
        }
      });
    });

    function assertCleanedUp() {
      assert.deepStrictEqual(Object.keys(scheduler.$workers), []);
      sinon.assert.calledOnceWithExactly(vacant, appSpec.getKey());
      sinon.assert.calledOnce(free);
    }

    it('before it listens, fails the launch, with the path of its log', async function() {
      connects = false;
      var launched = scheduler.spawnWorker(appSpec).getAppWorkerHandle_p();
      await completeLaunch();
      exitDeferred.resolve({code: 1});
      await assert.rejects(Promise.resolve(launched), function(err: any) {
        assert.strictEqual(err.message, 'The application exited during initialization.');
        assert.match(err.consoleLogFile, /^\/tmp\/01_hello-jeff-.*-1234\.log$/);
        return true;
      });
      assertCleanedUp();
    });

    it('later, forgets the worker and tells the handle', async function() {
      var launched = scheduler.spawnWorker(appSpec).getAppWorkerHandle_p();
      await completeLaunch();
      var handle = await launched;
      exitDeferred.resolve({code: 1});
      assert.deepStrictEqual(await handle.exitPromise, {code: 1});
      assertCleanedUp();
    });

    it('fails the launch, with the path of its log, if it never started', async function() {
      var launched = scheduler.spawnWorker(appSpec).getAppWorkerHandle_p();
      launchDeferred.reject(new Error('no such app'));
      await assert.rejects(Promise.resolve(launched), function(err: any) {
        assert.strictEqual(err.message, 'no such app');
        assert.match(err.consoleLogFile, /-1234\.log$/);
        return true;
      });
      assertCleanedUp();
    });
  });

  describe('dump()', function() {
    var logged;
    var origLog;

    beforeEach(function() {
      logged = [];
      origLog = console.log;
      console.log = function() {
        logged.push(Array.prototype.join.call(arguments, ' '));
      };
    });

    afterEach(function() {
      console.log = origLog;
    });

    it('summarizes a launched worker', function() {
      scheduler.spawnWorker(appSpec, null, true);
      return completeLaunch().then(function() {
        scheduler.dump();
        assert.strictEqual(logged.length, 1);
        // summarizeWorker() pulls appSpec, endpoint and logFilePath off the
        // resolved AppWorkerHandle.
        assert.ok(/Port 1234/.test(logged[0]),
          'expected the endpoint in the dump, got: ' + logged[0]);
      });
    });

    it('reports an unresolved worker rather than throwing', function() {
      scheduler.spawnWorker(appSpec, null, true);
      return delay(20).then(function() {
        scheduler.dump();
        assert.deepStrictEqual(logged, ['[unresolved promise]']);
      });
    });

    it('does nothing when there are no workers', function() {
      scheduler.dump();
      assert.deepStrictEqual(logged, []);
    });
  });
});
