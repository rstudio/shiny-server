/*
 * test/scheduler.js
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

var { AppSpec } = require('../dist/worker/app-spec.js');
var sinon = require('sinon');
var Q = require('q');
var _ = require('underscore');
var SimpleEventBus = require('../dist/events/simple-event-bus');
var rewire = require("rewire");
var sinon = require('sinon');

// need the static functions
var should = require('should');

var Scheduler = rewire('../dist/scheduler/scheduler.js');

var exitPromise = Q.defer();

var killSpy = sinon.spy();
var launchWorkerSpy = sinon.spy(function() {
  return Q({
    kill: killSpy,
    getExit_p: function(){ return exitPromise.promise; },
    isRunning: function(){ return true }
  });
});
Scheduler.__set__("app_worker", {launchWorker_p: launchWorkerSpy});

// Stub the account lookup so these tests don't shell out to `id`/`getent`.
var jeffPw = {name: "jeff", uid: 1000, gid: 1000, home: "/home/jeff"};
var lookupUserStub = sinon.stub();
Scheduler.__set__("userDb", {lookupUser_p: lookupUserStub});

var appSpec = new AppSpec("/var/shiny-www/01_hello/", "jeff", "", "/tmp", {})
var scheduler;

describe('Scheduler', function(){
  var clock;

  before(function() {
    // Q drains its promise queue through process.nextTick, and it captures the
    // "flushing" state in module scope. As of sinon 19 (fake-timers 13),
    // useFakeTimers() fakes nextTick and queueMicrotask by default, so Q's
    // drain gets queued on the fake clock -- and clock.restore() discards that
    // queue without running it. Q is then wedged for the whole process, which
    // hangs every Q-based test in every file mocha loads after this one, not
    // just the ones here. Leave the microtask queue alone; these tests only
    // ever wanted control of setTimeout.
    clock = sinon.useFakeTimers({toNotFake: ['nextTick', 'queueMicrotask']});
  });

  beforeEach(function(){
    scheduler = new Scheduler(new SimpleEventBus(), appSpec.getKey());
    scheduler.setTransport({alloc_p: function(){
      return Q({
        getLogFileSuffix: function(){ return "" },
        ToString: function(){ return "" },
        toString: function(){ return "" },
        connect_p: function(){ return Q(true) }
      })
    }});

    killSpy.resetHistory();
    launchWorkerSpy.resetHistory();
    lookupUserStub.reset();
    lookupUserStub.resolves(jeffPw);
    exitPromise = Q.defer();
  });



  describe('#spawnWorker', function(){
    it('properly stores provided data.', function(done){
      //check that we're starting off with no workers.
      Object.keys(scheduler.$workers).should.be.empty;

      //request a worker
      scheduler.spawnWorker(appSpec, {a:5, b:"test"}).getAppWorkerHandle_p()
      .then(function(wh){
        //check that exactly one worker has been created
        Object.keys(scheduler.$workers).should.have.length(1);

        //check that the worker has the necessary fields created.
        var worker = scheduler.$workers[Object.keys(scheduler.$workers)[0]];
        worker.should.have.keys('data', 'promise');
        worker.data.should.have.keys('a', 'b', 'sockConn', 'httpConn');
      })      
      .then(done, done).done();
    }),
    it('launches the worker as the looked-up run_as user.', function() {
      return scheduler.spawnWorker(appSpec, {}).getAppWorkerHandle_p()
      .then(function() {
        lookupUserStub.calledOnceWithExactly("jeff").should.be.true();
        launchWorkerSpy.calledOnce.should.be.true();
        launchWorkerSpy.firstCall.args[0].should.equal(appSpec);
        launchWorkerSpy.firstCall.args[1].should.equal(jeffPw);
      });
    }),
    it('fails the launch when the user lookup fails.', function() {
      lookupUserStub.rejects(new Error("getent failed"));
      return scheduler.spawnWorker(appSpec, {}).getAppWorkerHandle_p()
      .then(function() {
        throw new Error("expected the launch to fail");
      }, function(err) {
        err.message.should.equal("getent failed");
        launchWorkerSpy.called.should.be.false();
        Object.keys(scheduler.$workers).should.be.empty;
      });
    }),
    it('cleans up when the user lookup fails.', async function() {
      var eventBus = new SimpleEventBus();
      var vacant = sinon.spy();
      eventBus.on('vacantSched', vacant);
      var free = sinon.spy();
      var sched = new Scheduler(eventBus, appSpec);
      sched.setTransport({alloc_p: function() {
        return Q({
          getLogFileSuffix: function() { return ""; },
          ToString: function() { return ""; },
          free: free
        });
      }});
      lookupUserStub.rejects(new Error("getent failed"));
      await sched.spawnWorker(appSpec, {}).getAppWorkerHandle_p()
        .then(function() {
          throw new Error("expected the launch to fail");
        }, function(err) {
          err.message.should.equal("getent failed");
        });
      vacant.calledOnceWithExactly(appSpec.getKey()).should.be.true();
      free.calledOnce.should.be.true();
    }),
    it('properly handles acquire and release.', function() {
      //request a worker
      let workerEntry = scheduler.spawnWorker(appSpec, {});
      var worker = scheduler.$workers[Object.keys(scheduler.$workers)[0]];

      worker.data.httpConn.should.equal(0);
      worker.data.sockConn.should.equal(0);

      workerEntry.acquire('http');
      
      worker.data.httpConn.should.equal(1);
      worker.data.sockConn.should.equal(0);

      workerEntry.acquire('sock');
      
      worker.data.httpConn.should.equal(1);
      worker.data.sockConn.should.equal(1);

      workerEntry.release('http');
      
      worker.data.httpConn.should.equal(0);
      worker.data.sockConn.should.equal(1);

      workerEntry.release('sock');
      
      worker.data.httpConn.should.equal(0);
      worker.data.sockConn.should.equal(0);        
    }),
    it('sets timer after last connection.', function(done) {
      //request a worker
      let workerEntry = scheduler.spawnWorker(appSpec, {});
      workerEntry.getAppWorkerHandle_p()
      .then(function(wh){
        // TODO: clean up 
        // The old tests all have pending kill timers which the spy will
        // capture if we just run this test now. Advance the clock to get
        // those kills out of the way then reset the spy to get an accurate
        // count from JUST this test.
        clock.tick(5500);
        killSpy.resetHistory();

        //check that the worker has the necessary fields created.
        var worker = scheduler.$workers[Object.keys(scheduler.$workers)[0]];
        should.exist(worker);
        
        // make a connection so there should be no timer.
        workerEntry.acquire('sock');

        // release the only connection which should trigger the timer
        workerEntry.release('sock');

        // Advance time far enough that the process
        // should have been killed
        clock.tick(5500);

        killSpy.callCount.should.equal(1);

        // Mark the process as killed
        exitPromise.resolve(true);
        return exitPromise.promise.then(function(){
          Object.keys(scheduler.$workers).should.have.length(0);
        })
      })      
      .then(done, done).done();
    })
  })

  after(function(){
    clock.restore();
  });
})
