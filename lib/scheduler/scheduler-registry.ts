/*
 * scheduler-registry.ts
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
import _ = require('underscore');
import '../core/log';
import map = require('../core/map');
import SimpleScheduler = require('./simple-scheduler');
import events = require('events');
import type { AppSpec } from '../worker/app-spec';
import type WorkerEntry = require('./worker-entry');
import type Scheduler = require('./scheduler');
import type { EventEmitter } from 'events';
import type { Transport } from '../types';

class SchedulerRegistry extends events.EventEmitter {
  $eventBus: EventEmitter;
  $schedulers: Record<string, Scheduler>;
  $transport?: Transport;

  constructor(eventBus: EventEmitter) {
    super();

    this.$eventBus = eventBus;
    this.$schedulers = map.create();

    var self = this;
    this.$eventBus.on('vacantSched', function(appKey: string){
      // Delete this scheduler from the registry, if it exists.
      delete self.$schedulers[appKey];
    });
  }

  setTransport(transport: Transport) {
    this.$transport = transport;
    //tell all the schedulers what transport to use
    _.each(this.$schedulers, function(sched) {
      sched.setTransport(transport);
    });
  }

  /**
   * Asynchronously retrieves an already-existant worker or attempts to create
   * a new one, and returns a promise for the AppWorkerHandle.
   *
   * @param {AppSpec} appSpec - Contains the basic details about the app to
   *   launch
   * @param {String} worker - The ID of the worker which this request is
   *   targetting. If left blank, an arbitrary worker will be selected. Ignored
   *   when using the SimpleScheduler.
   */
  getWorker(appSpec: AppSpec, url: string, worker?: string): WorkerEntry {
    var key = appSpec.getKey();
    if (!this.$schedulers[key]){
      //no scheduler, instantiate a simple scheduler
      this.$schedulers[key] = new SimpleScheduler(this.$eventBus, appSpec);
      if (this.$transport){
        this.$schedulers[key].setTransport(this.$transport);
      }
    }
    
    return this.$schedulers[key].acquireWorker(appSpec, url, worker); 
  }

  shutdown() {
    _.each(this.$schedulers, function(sched) {
      sched.shutdown();
    });
  }

  dump(){
    _.each(this.$schedulers, function(sched) {
      sched.dump();
    });
  }
}

export = SchedulerRegistry;
