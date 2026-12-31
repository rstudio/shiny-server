/*
 * types.ts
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

// Types that several folders share. Nothing here exists at runtime.

import type http = require('http');
import type Q = require('q');
import type { BaseEndpoint } from './transport/shared';

/** A request that this server received, so it always has a URL. */
export interface Request extends http.IncomingMessage {
  url: string;
  /** Set by the ConfigRouter: where custom error pages are. */
  templateDir?: string;
  /** Set by Express. */
  _parsedUrl?: any;
  originalUrl?: string;
  /** Only a SockJS connection has this; a router can get one of those too. */
  address?: any;
}

export interface Response extends http.ServerResponse {
  /** Set by ShinyProxy: whether the app answered with a 2xx status. */
  proxySuccess?: boolean;
}

export interface Router {
  /**
   * Resolves to the app to send the request to (an AppSpec); to true if the
   * router sent the response itself; or to something falsy if the request isn't
   * for this router. Without `res`, as for SockJS, it must not respond.
   */
  getAppSpec_p(req: Request, res?: Response): PromiseLike<any>;
}

/** How this process connects to its workers. */
export interface Transport {
  setSocketDir(path?: string): void;
  alloc_p(): Q.Promise<BaseEndpoint>;
}

/** An account, as lib/core/user-db.ts looks it up. */
export interface User {
  name: string;
  uid: number;
  gid: number;
  home: string;
}
