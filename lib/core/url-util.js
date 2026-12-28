/*
 * url-util.js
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

var url = require('url');

function isAppPagePath(path) {
  return path && (path === "/" || path.match(/\.[rq]md$/i));
}
exports.isAppPagePath = isAppPagePath;

/**
 * Parses a request target (`req.url`, or a SockJS connection's `url`) the way
 * url.parse() does -- with the same parser, so with the same results.
 *
 * url.parse() emits a DEP0169 deprecation warning on first use, but the
 * warning lives only in the url.parse() wrapper; `Url.prototype.parse`
 * underneath is the parser itself and does not warn.
 *
 * Don't swap in `new URL(target, base)`. It resolves "." and ".." segments
 * (percent-encoded ones too) and reads a leading "//" as a host, so the
 * routers would pick a destination from the normalized path while the proxy
 * and SockJS go on forwarding the raw one, and a request could be routed into
 * a location its URL doesn't literally start with. See
 * memory-bank/routerChain.md.
 */
function parseRequestUrl(target) {
  var parsed = new url.Url();
  parsed.parse(target);
  return parsed;
}
exports.parseRequestUrl = parseRequestUrl;

/**
 * Decodes the percent-escapes in a URL path (or part of one). Browsers escape
 * names as UTF-8. Anything that isn't valid UTF-8 goes through unescape()
 * instead of throwing, so Latin-1 ("%E9") and "%uXXXX" links, which directory
 * listings used to produce, still work.
 */
function decodePath(str) {
  try {
    return decodeURIComponent(str);
  } catch (err) {
    return unescape(str);
  }
}
exports.decodePath = decodePath;

/**
 * The start of `pathname` that names the location `locPath`, or null if
 * `pathname` is elsewhere. It may be spelled in another way: for "/team", this
 * is "/%74eam" for "/%74eam/x", and "//team" for "//team/x".
 */
function matchLocation(pathname, locPath) {
  var names = locPath.split('/').filter(Boolean).map(decodePath);
  var end = 0;
  for (var i = 0; i < names.length; i++) {
    var m = /^\/+([^\/]+)/.exec(pathname.substring(end));
    if (!m || decodePath(m[1]) !== names[i])
      return null;
    end += m[0].length;
  }
  return pathname.substring(0, end);
}
exports.matchLocation = matchLocation;
