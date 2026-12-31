/*
 * scheduler.ts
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
import child_process = require('child_process');
import fs = require('fs');
import events = require('events');
import map = require('../core/map');
import path = require('path');
import moment = require('moment');
import util = require('util');
import _ = require('underscore');
import '../core/log';
import { crashOnFailure, ignoreFailure } from '../core/promises';
import readAsUser = require('../core/read-as-user');
import userLog = require('../core/user-log');
import AppWorkerHandle = require('../worker/app-worker-handle');
import app_worker = require('../worker/app-worker');
import userDb = require('../core/user-db');
import WorkerEntry = require('./worker-entry');
import type { AppSpec } from '../worker/app-spec';
import type { ExitStatus } from '../worker/app-worker';
import type { BaseEndpoint } from '../transport/shared';
import type { Transport, User } from '../types';
import type { EventEmitter } from 'events';

// Deletes an app's log file, as whoever created it. Never rejects: a failure
// is only logged.
async function deleteLogFile_p(appSpec: AppSpec, pw: User | null, logFilePath: string) {
  try {
    if (appSpec.settings.readFilesAs) {
      const owner = await readAsUser.lookupFileUser(appSpec.settings.readFilesAs);
      if (!owner)
        throw new Error('No such user: ' + appSpec.settings.readFilesAs);
      await userLog.deleteUserLog(owner, logFilePath);
    } else if (appSpec.settings.logAsUser) {
      await new Promise<void>((resolve, reject) => {
        const rm = child_process.spawn("rm", [logFilePath],
          {uid: pw!.uid, gid: pw!.gid});
        rm.on('error', reject);
        rm.on('close', code => {
          if (code === 0)
            resolve();
          else
            reject(new Error('exit code ' + code));
        });
      });
    } else {
      await fs.promises.unlink(logFilePath);
    }
  } catch (err: any) {
    // An app in a home directory may have run without a log (see
    // createHomeLogFile in lib/worker/app-worker.ts).
    if (appSpec.settings.readFilesAs && err.code === 'ENOENT')
      return;
    logger.warn('Failed to delete log file ' + logFilePath + ': ' + err.message);
  }
}

// Attempt to connect to the endpoint, but don't take longer than `timeout`.
// The shouldContinue callback can be used to short-circuit waiting (in case
// the caller learns some other way that the connect will never succeed, i.e.
// the process we're trying to connect to has exited).
//
// On success, the promise resolves to true.
// On timeout, the promise is rejected with an error.
// On shouldContinue() == false, the promise is rejected with an error.
function connectEndpoint_p(endpoint: BaseEndpoint, timeout: number, shouldContinue: () => boolean) {
  var deferred = Promise.withResolvers<boolean>();
  var connected = false;

  // Retry using increasing intervals; when we use them all, use maxInterval
  var intervals = [50, 50, 100, 100, 100, 100, 100, 200, 200, 300, 300, 300];
  var maxInterval = 500;
  
  // The previously used interval
  var lastInterval = 0;
  var elapsed = 0;
  var timeoutId: any = null;

  attemptToConnect();

  // Represents a single attempt to connect. If it fails, will try again later
  // unless the elapsed time exceeds the timeout we were given.
  function attemptToConnect() {
    elapsed += lastInterval;

    if (elapsed > timeout) {
      logger.trace('Giving up on connecting to ' + endpoint.toString());
      deferred.reject(new Error('The application took too long to respond.'));
      return;
    }
    if (connected) {
      return;
    }
    if (!shouldContinue()) {
      logger.trace('Aborting connection attempts to ' + endpoint.toString());
      deferred.reject(new Error('Connection attempt was aborted.'));
      return;
    }

    logger.trace('Attempting to connect to ' + endpoint.toString());
    ignoreFailure(endpoint.connect_p()
    .then(function(accepted) {
      if (accepted) {
        logger.trace('Successfully connected to ' + endpoint.toString() +
          ' after ' + elapsed + 'ms');
        clearTimeout(timeoutId);
        connected = true;
        deferred.resolve(true);
        return;
      } else {
        logger.trace('Failed to connect to ' + endpoint.toString());
      }
    }));

    lastInterval = intervals.shift() || maxInterval;
    setTimeout(attemptToConnect, lastInterval);
  }

  return deferred.promise;
}

/**
 * @param appSpec the appSpec associated
 * with this scheduler. Will be used to identify the scheduler if/when it 
 * runs out of workers and needs to be terminated.
 */
class Scheduler extends events.EventEmitter {
  $eventBus: EventEmitter;
  $workers: Record<string, WorkerEntry>;
  $appSpec: AppSpec;
  $transport?: Transport;

  constructor(eventBus: EventEmitter, appSpec: AppSpec) {
    super();

    this.$eventBus = eventBus;
    this.$workers = map.create();
    this.$appSpec = appSpec;
  }

  setTransport(transport: Transport) {
    this.$transport = transport;
  }

  /** Each kind of scheduler picks or starts a worker here. */
  acquireWorker(appSpec: AppSpec, url: string, worker?: string): WorkerEntry {
    throw new Error('Not implemented');
  }

  spawnWorker(appSpec: AppSpec, workerData?: Record<string, any>): WorkerEntry {
    var self = this;

    var defer = Promise.withResolvers<AppWorkerHandle>();

    var idleTimeout = 5 * 1000;
    if (appSpec.settings.appDefaults && (appSpec.settings.appDefaults.idleTimeout || appSpec.settings.appDefaults.idleTimeout === 0)){
      idleTimeout = appSpec.settings.appDefaults.idleTimeout * 1000;

      if (idleTimeout > Math.pow(2,31) - 1) {
        // Node currently only supports 32-bit setTimeouts
        // http://stackoverflow.com/questions/16314750/settimeout-fires-immediately-if-the-delay-more-than-2147483648-milliseconds
        logger.warn('Idle timeout value "' + appSpec.settings.appDefaults.idleTimeout + '" too high. Using the maximum of 2147483 seconds instead. Consider using a negative value if you want to disable the timeout altogether.');
        idleTimeout = Math.pow(2,31) - 1;
      }
    }

    let workerEntry = new WorkerEntry(defer.promise, workerData || map.create(), idleTimeout);
    let workerId = workerEntry.id;
    this.$workers[workerId] = workerEntry;

    var logFilePath: string;
    var doReject = function(err: any) {
      err.consoleLogFile = logFilePath;
      if (self.$workers[workerId]) {
        logger.trace("Subprocess failed to start, removing worker entry");
        delete self.$workers[workerId];
      }
      defer.reject(err);
    };
    // Once defer is fulfilled, doReject is essentially a no-op. The following
    // (making doReject *actually* a no-op) may seem redundant, but it is
    // necessary to prevent a memory leak!
    // jcheng 8/22/2013: I'm not sure we still need this; the leak might have
    // been because connectEndpoint_p (er, its predecessor) did not resolve or
    // reject the deferred when shouldContinue was false.
    ignoreFailure(defer.promise.finally(function() {
      doReject = function() {};
    }));

    crashOnFailure(launch_p().catch(function(err) {
      doReject(err);
    }));

    return workerEntry;

    async function launch_p() {
      var endpoint = await self.$transport!.alloc_p();

      logFilePath = self.getLogFilePath(appSpec, endpoint);
      if (!appSpec.runAs)
        throw new Error("No user specified");

      var deleteLogFileOnExit = false;
      var exited = false;
      var pw: User | null = null;

      async function lookUpAndLaunch_p() {
        // May be null; launchWorker_p turns that into the existing
        // "User ... does not exist" error.
        pw = await userDb.lookupUser_p(appSpec.runAs as string);
        logger.trace('Launching ' + appSpec.appDir + ' as ' + appSpec.runAs +
          ' with on ' + endpoint.toString());
        return app_worker.launchWorker_p(
          appSpec, pw!, endpoint, logFilePath, workerId);
      }

      // The lookup is part of workerPromise so that if it fails, the cleanup
      // below runs too.
      var workerPromise = lookUpAndLaunch_p();
      var exitPromise: Promise<ExitStatus> = workerPromise.then(function(appWorker) {
        return appWorker.getExit_p();
      });
      ignoreFailure(exitPromise
      .finally(function() {
        exited = true;
        if (self.$workers[workerId]) {
          self.$workers[workerId].close();
        }
        delete self.$workers[workerId];
        if (_.size(self.$workers) === 0) {
          // There aren't any workers left, kill this scheduler.
          self.$eventBus.emit('vacantSched', self.$appSpec.getKey());
        }
        endpoint.free();
        logger.trace(endpoint.ToString() + ' returned');
      })
      .then(function() {
        if (deleteLogFileOnExit) {
          if (logFilePath === '/dev/null'){
            logger.trace("Refusing to delete /dev/null.");
            return;
          }

          if (!appSpec.settings || !appSpec.settings.appDefaults ||
              !appSpec.settings.appDefaults.preserveLogs){
            logger.trace('Normal exit, deleting log file ' + logFilePath);

            crashOnFailure(deleteLogFile_p(appSpec, pw, logFilePath));

          } else {
            logger.trace('Declining to delete log file of successful execution: ' + logFilePath);
          }
        }
      }));

      var appWorker = await workerPromise;
      var appWorkerHandle = new AppWorkerHandle(appSpec, endpoint,
        logFilePath, exitPromise,
        _.bind(appWorker.kill, appWorker));

      workerEntry.on("idletimeout", () => {
        logger.trace("Timeout expired. Killing process.");
        deleteLogFileOnExit = true;
        if (!appWorker.isRunning()) {
          logger.trace('Process on ' + endpoint.toString() + ' is already gone');
        } else {
          logger.trace('Interrupting process on socket ' + endpoint.toString());
          try {
            appWorker.kill();
          } catch (err: any) {
            logger.error('Failed to kill process on ' + endpoint.toString() + ': ' + err.message);
          }
        }
      });

      var initTimeout = 60 * 1000;
      if (appSpec.settings.appDefaults && appSpec.settings.appDefaults.initTimeout){
        initTimeout = appSpec.settings.appDefaults.initTimeout * 1000;
      }

      var connectPromise = connectEndpoint_p(endpoint,
          initTimeout, function() { return !exited; });

      crashOnFailure(connectPromise.then(function() {
        // Trigger the idle timer to ensure that this worker doesn't spin up,
        // never get used, and run indefinitely.
        workerEntry.startIdleTimer();

        return defer.resolve(appWorkerHandle);
        },
        doReject
      ));

      ignoreFailure(exitPromise.finally(function() {
        doReject(new Error('The application exited during initialization.'));
      }));
    }
  }

  getLogFilePath(appSpec: AppSpec, endpoint: BaseEndpoint) {
    if (!appSpec.logDir)
      return '/dev/null'; // TODO: Windows-compatible equivalent?

    var timestamp = moment().format('YYYYMMDD-HHmmss');
    var filename = path.basename(appSpec.appDir) + '-' +
      appSpec.runAs + '-' + timestamp + '-' + endpoint.getLogFileSuffix() +
      '.log';
    return path.join(appSpec.logDir, filename);
  }

  shutdown() {
    return _.each(_.values(this.$workers), function(worker) {
      if (worker.handle) {
        try {
          worker.handle.kill(true);
        } catch (err: any) {
          logger.error('Failed to kill process: ' + err.message);
        }
      }
    });
  }

  dump() {
    logger.info('Dumping up to ' + _.size(this.$workers) + ' worker(s)');
    _.each(_.values(this.$workers), function(worker) {
      if (worker.handle) {
        console.log(util.inspect(summarizeWorker(worker.handle),
          false, null, true
        ));
      }
      else {
        console.log('[unresolved promise]');
      }
    });
    logger.info('Dump completed')
  }
}

function summarizeWorker(worker: AppWorkerHandle) {
  return {
    appSpec: worker.appSpec,
    endpoint: worker.endpoint.ToString(),
    logFilePath: worker.logFilePath
  };
}

export = Scheduler;
