/*
 * simple-scheduler.ts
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
import Scheduler = require('./scheduler');
import { OutOfCapacity as OutOfCapacityError } from '../core/errors';
import _ = require('underscore');
import type WorkerEntry = require('./worker-entry');
import type { AppSpec } from '../worker/app-spec';
import type { EventEmitter } from 'events';

class SimpleScheduler extends Scheduler {
  constructor(eventBus: EventEmitter, appSpec: AppSpec) {
    //run base Scheduler's constructor.
    super(eventBus, appSpec);
  }

  /**
   * Defines how this schedule will identify and select an R process to
   * fulfill its requests.
   */
  override acquireWorker(appSpec: AppSpec, url: string, _worker?: string): WorkerEntry {
    if (this.$workers && _.size(this.$workers) > 0) {
      logger.trace('Reusing existing instance');

      var thisWorker = this.$workers[_.keys(this.$workers)[0]];

      if (appSpec.settings.scheduler.simple &&
          appSpec.settings.scheduler.simple.maxRequests){
        var hardLimit = appSpec.settings.scheduler.simple.maxRequests;
        if (hardLimit == 0){
          hardLimit = Infinity;
        }

        var conns = thisWorker.sessionCount();

        if (conns < hardLimit){
          // We have room for at least 1 more request
          return thisWorker;
        }
        else if (url !== 'ws' && url !== '/') {
          // We're not trying to create a new session, fulfill all HTTP traffic.
          return thisWorker;
        }
        else if (url === 'ws' && thisWorker.data.pendingConn > 0 && conns < hardLimit + 1) {
          return thisWorker;
        }
        else {
          throw new OutOfCapacityError("This application cannot handle " +
            "another connection.");
        }
      } else{
        // No limit specified, just direct an unlimited amount of traffic here.
        return thisWorker;
      }
    }

    logger.trace('Spawning new instance');
    return this.spawnWorker(appSpec);
  }
}

export = SimpleScheduler;
