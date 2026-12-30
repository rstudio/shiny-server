/*
 * test/support/read-as-user.ts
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

// Helpers for tests of lib/core/read-as-user.ts and the code that uses it.

var child_process = require('child_process');
var fs = require('fs');
var http = require('http');
var os = require('os');
var path = require('path');
var rewire = require('rewire');

/**
 * A fresh copy of lib/core/read-as-user with the kernel check unavailable,
 * so it uses the owner-only fallback on every platform. The kernel check
 * needs root, so this is how the code that calls read-as-user gets tested
 * without root. test/read-as-user-root.ts covers the kernel check itself.
 */
exports.ownerOnlyReadAsUser = function() {
  var mod = rewire('../../dist/core/read-as-user');
  var posix = Object.assign({}, require('../../dist/core/posix'));
  delete posix.openAsUser;
  mod.__set__('posix', posix);
  if (mod.kernelCheckAvailable())
    throw new Error('Failed to disable the kernel check');
  return mod;
};

/**
 * The user the tests act for, and who owns the test files. Normally whoever
 * runs the tests. Root passes every owner check, so as root, use `nobody`
 * and give the fixtures to it (see giveToTestUser).
 */
exports.testUserName = function() {
  return process.getuid() === 0 ? 'nobody' : os.userInfo().username;
};

/** {uid, gid, home} of the account `name`. Linux only. */
exports.account = function(name) {
  var fields = child_process.execFileSync('getent', ['passwd', name],
    {encoding: 'utf8'}).trim().split(':');
  return {uid: Number(fields[2]), gid: Number(fields[3]), home: fields[5]};
};

/** When running as root, gives `p` and everything under it to `nobody`. */
exports.giveToTestUser = function(p) {
  if (process.getuid() === 0)
    child_process.execFileSync('chown', ['-hR', 'nobody', p]);
};

/**
 * A root-owned file that every user can read. The owner-only check must
 * refuse it anyway, because the test user doesn't own it.
 */
exports.ROOT_OWNED_FILE = '/etc/hosts';

/** Makes a temporary directory, populated by `build(dir)`. */
exports.makeFixture = function(build) {
  var dir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-as-user-'));
  // Real path, so tests can compare paths (/tmp is a symlink on macOS).
  dir = fs.realpathSync(dir);
  build(dir);
  return dir;
};

exports.removeFixture = function(dir) {
  if (dir)
    fs.rmSync(dir, {recursive: true, force: true});
};

exports.mkfifo = function(p) {
  child_process.execFileSync('mkfifo', [p]);
};

/**
 * Lets through anything stuck opening the FIFO at `p` for reading, by
 * opening it for writing. Nothing should be stuck: every open in the code
 * under test uses O_NONBLOCK. But if that protection is lost, a thread-pool
 * thread waits forever and the test run never exits; calling this from an
 * `after` hook turns that into an ordinary test failure.
 */
exports.releaseFifo = function(p) {
  try {
    fs.closeSync(fs.openSync(p, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
  } catch (err) {
    // ENXIO: nobody is waiting, as expected.
  }
};

/**
 * Sends one HTTP request on a new connection, and resolves to
 * {status, headers, body}.
 */
exports.request_p = function(port, method, urlPath, headers) {
  return new Promise(function(resolve, reject) {
    var req = http.request({
      host: '127.0.0.1',
      port: port,
      method: method,
      path: urlPath,
      headers: headers || {},
      agent: false
    }, function(res) {
      var chunks = [];
      res.on('data', function(chunk) { chunks.push(chunk); });
      res.on('end', function() {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks).toString()
        });
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, function() {
      req.destroy(new Error('Request timed out: ' + method + ' ' + urlPath));
    });
    req.end();
  });
};

/**
 * Serves HTTP requests with `router`: whatever it handles itself, it
 * answers; anything it routes to an app gets "app at <appDir>"; anything it
 * doesn't route gets a plain 404. Resolves to the listening server.
 */
exports.startRouterServer_p = function(router) {
  var server = http.createServer(function(req, res) {
    router.getAppSpec_p(req, res).then(function(result) {
      if (result === true)
        return;
      if (!result) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200);
      res.end('app at ' + result.appDir);
    }, function(err) {
      if (!res.headersSent)
        res.writeHead(500);
      res.end('error');
    });
  });
  return new Promise(function(resolve) {
    server.listen(0, '127.0.0.1', function() { resolve(server); });
  });
};

/** Resolves once `predicate()` is true; rejects after `timeoutMs`. */
exports.waitFor_p = function(predicate, timeoutMs, what) {
  var deadline = Date.now() + timeoutMs;
  return new Promise<void>(function(resolve, reject) {
    (function poll() {
      if (predicate())
        return resolve();
      if (Date.now() > deadline)
        return reject(new Error('Timed out waiting for ' + what));
      setTimeout(poll, 10);
    })();
  });
};

/**
 * True if `opened` ({fd, stat}, as read-as-user returns) has been closed:
 * its descriptor number is now invalid, or has been reused for another file.
 */
exports.isClosed = function(opened) {
  try {
    var now = fs.fstatSync(opened.fd);
    return now.dev !== opened.stat.dev || now.ino !== opened.stat.ino;
  } catch (err) {
    if (err.code === 'EBADF')
      return true;
    throw err;
  }
};
