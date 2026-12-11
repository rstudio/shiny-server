/*
 * sockjs-token.js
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

/**
 * Connection tokens for SockJS: the defense against cross-site WebSocket
 * hijacking.
 *
 * Browsers let any page open a WebSocket, or a SockJS fallback transport, to
 * any server, carrying the user's cookies and network position with it. So
 * every physical SockJS connection must present a token that only a
 * same-origin page can obtain:
 *
 * 1. shiny-server-client (with `token: true` in preShinyInit, set by
 *    R/SockJSAdapter.R and python/SockJSAdapter.py) GETs `__token__` relative
 *    to the app page, using an ordinary XHR.
 * 2. It puts the response in the SockJS URL as the `t=` path param.
 * 3. lib/proxy/sockjs.js refuses any connection whose `t=` does not verify.
 *
 * A page on another origin can make the browser send step 1, but the
 * same-origin policy keeps it from reading the response: the token endpoint
 * sets no CORS headers, and `nosniff` keeps it from being run as a script.
 * Because the token rides in the URL path, the check covers every SockJS
 * transport alike (WebSocket, XHR, EventSource, JSONP, htmlfile, iframe),
 * and it does not depend on Host, X-Forwarded-Host, or Origin.
 *
 * The former Shiny Server Pro did the same with a stateful TokenManager.
 * These tokens are stateless instead (an expiry time plus an HMAC over it,
 * keyed by a per-process secret), so a flood of token requests costs no
 * memory. As with Pro's, a token can be used more than once until it
 * expires: SockJS can open more than one session while falling back between
 * transports.
 */

var crypto = require('crypto');

// How long a token stays valid. The client fetches one immediately before
// each connection attempt (including every reconnect), so this only needs to
// cover transport fallback. Same value Shiny Server Pro used.
var DEFAULT_LIFETIME_MS = 30 * 1000;

// "<expiry, hex ms>_<hmac-sha256, hex>". Only word characters, as
// shiny-server-client's addPathParams requires.
var TOKEN_PATTERN = /^([0-9a-f]{1,13})_([0-9a-f]{64})$/;

/**
 * @param {Object} [options]
 * @param {number} [options.lifetimeMs] - How long a token is valid.
 * @param {function(): number} [options.now] - Clock, for tests.
 * @param {Buffer} [options.secret] - HMAC key, for tests. Random by default.
 */
exports.TokenIssuer = TokenIssuer;
function TokenIssuer(options) {
  options = options || {};
  this.$lifetimeMs = options.lifetimeMs || DEFAULT_LIFETIME_MS;
  this.$now = options.now || Date.now;
  this.$secret = options.secret || crypto.randomBytes(32);
}

(function() {
  /** A new token, valid for the configured lifetime. */
  this.issue = function() {
    var expiry = (this.$now() + this.$lifetimeMs).toString(16);
    return expiry + '_' + this.$mac(expiry);
  };

  /**
   * Whether `token` was issued by this TokenIssuer and has not expired.
   * Anything that isn't a well-formed token (including undefined) is false.
   */
  this.verify = function(token) {
    if (typeof token !== 'string')
      return false;
    var m = TOKEN_PATTERN.exec(token);
    if (!m)
      return false;
    var expected = Buffer.from(this.$mac(m[1]), 'hex');
    var actual = Buffer.from(m[2], 'hex');
    if (!crypto.timingSafeEqual(expected, actual))
      return false;
    return parseInt(m[1], 16) > this.$now();
  };

  this.$mac = function(expiry) {
    return crypto.createHmac('sha256', this.$secret)
      .update('sockjs-token:' + expiry)
      .digest('hex');
  };

  /**
   * Express middleware serving a token at any path ending in `/__token__`,
   * the URL shiny-server-client requests relative to the app page.
   */
  this.middleware = function() {
    var self = this;
    return function(req, res, next) {
      var pathname = req.url.replace(/\?.*$/, '');
      if (!/\/__token__$/.test(pathname))
        return next();
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.writeHead(405, {'Allow': 'GET, HEAD', 'Content-Type': 'text/plain'});
        res.end('Method Not Allowed\n');
        return;
      }
      // No CORS headers, ever: the token's whole value is that another
      // origin can't read it. nosniff stops a <script src> from running it,
      // and no-store keeps it out of shared caches.
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff'
      });
      res.end(self.issue());
    };
  };
}).call(TokenIssuer.prototype);
