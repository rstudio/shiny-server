/*
 * app-worker-handle.ts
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
import events = require('events');
import type Q = require('q');
import type { BaseEndpoint } from '../transport/shared';
import type { AppSpec } from './app-spec';
import type { ExitStatus } from './app-worker';

class AppWorkerHandle extends events.EventEmitter {
  appSpec: AppSpec;
  endpoint: BaseEndpoint;
  logFilePath: string;
  exitPromise: Q.Promise<ExitStatus>;

  constructor(appSpec: AppSpec, endpoint: BaseEndpoint, logFilePath: string,
    exitPromise: Q.Promise<ExitStatus>, kill: (force?: boolean) => void) {

    super();
    this.appSpec = appSpec;
    this.endpoint = endpoint;
    this.logFilePath = logFilePath;
    this.exitPromise = exitPromise;
    this.kill = kill;
  }

  /**
   * Kill the worker with SIGINT, or with SIGTERM if `force` is true. This is
   * actually overridden in the constructor, this stub is just here for
   * documentation purposes.
   */
  kill(force?: boolean) {
  }
}

export = AppWorkerHandle;
