/*
 * shared.ts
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

import crypto = require('crypto');
import type Q = require('q');

export abstract class BaseEndpoint {
  $sharedSecret: string;

  constructor() {
    // The purpose of this shared secret is to make a Shiny app only respond to
    // requests that come from the process that spawned it, rather than opening
    // it up to just anyone.
    this.$sharedSecret = crypto.randomBytes(16).toString('hex');
  }

  /** Resolves to whether something listens there. */
  abstract connect_p(): Q.Promise<boolean>;
  /** What an http-proxy can use as its "target" option. */
  abstract getHttpProxyTarget(): {host: string, port?: number, socketPath?: string};
  abstract createWebSocketClient(path: string, headers?: any): any;
  abstract getAppWorkerPort(): string;
  abstract getLogFileSuffix(): string;
  /** Differs from toString by capitalization ;) */
  abstract ToString(): string;
  abstract free(): void;

  getSharedSecret() {
    return this.$sharedSecret;
  }
}
