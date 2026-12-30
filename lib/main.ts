#!/usr/bin/env node
/*
 * main.ts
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

// The command-line entry point. Everything that actually builds and runs the
// server lives in lib/server-init.ts; what's left here is the part that only
// makes sense for a process launched from a shell: argument parsing, the
// pidfile, process.exit, and the signal handlers.

import './core/log';
import fs = require('fs');
import path = require('path');
import optimist = require('optimist');
import pidfileutil = require('./core/pidfile');
import { ignoreFailure } from './core/promises';
import render = require('./core/render');
import shutdown = require('./core/shutdown');
import version = require('./core/version');
import server_init = require('./server-init');

// --version
if (optimist.argv.version) {
  console.log(version.shinyVersionString);
  console.log(version.nodeVersionString);
  process.exit(0);
}

logger.info(version.versionString);

// Node names its process "MainThread", but `pgrep`, `pkill` and `top` should show
// this as shiny-server. Setting process.title instead would replace the whole
// command line that `ps` shows.
if (process.platform === 'linux') {
  try {
    fs.writeFileSync('/proc/self/comm', 'shiny-server');
  } catch (err: any) {
    logger.debug('Could not set the process name: ' + err.message);
  }
}

if (optimist.argv.pidfile) {
  var pidfile: string = optimist.argv.pidfile;
  if (typeof(pidfile) !== 'string') {
    console.error('ERROR: Argument is required for pidfile');
    process.exit(1);
  }
  pidfile = path.resolve(pidfile);
  logger.info('Using pidfile ' + pidfile);
  var acquired = pidfileutil.acquire(pidfile);
  if (!acquired.ok) {
    console.error('ERROR: ' + acquired.message);
    process.exit(1);
  }
  process.on('exit', function() {
    pidfileutil.release(pidfile);
  });
} else {
  logger.debug('No pidfile requested');
}

var configFilePath = '/etc/shiny-server/shiny-server.conf';
if (optimist.argv._.length >= 1) {
  configFilePath = path.resolve(optimist.argv._[0]);
}

logger.info('Using config file "' + configFilePath + '"');

// The handle returned by createServer_p. Null until the first successful
// startup; the signal handlers below tolerate that, because a signal can
// arrive while the config is still being read.
type Handle = Awaited<ReturnType<typeof server_init.createServer_p>>;
var handle: Handle | null = null;

server_init.createServer_p(configFilePath).then(function(h) {
  handle = h;
}, function() {
  // If we fail to load the config during startup, exit with a
  // failing error code.
  process.exit(1);
});

// On SIGHUP (i.e., initctl reload), reload configuration
process.on('SIGHUP', function() {
  logger.info('SIGHUP received, reloading configuration');
  render.flushCache();
  if (handle)
    ignoreFailure(handle.reload_p());
});

// On SIGUSR1, write worker registry contents to log
process.on('SIGUSR1', function() {
  if (handle)
    handle.dump();
});

// Clean up worker processes on shutdown

// Save exit code as global, cause exiting involves lots of callbacks.
let exitCode = 0;
// Ensure cleanup only happens once.
let needsCleanup = true;
function gracefulShutdown() {
  // Sometimes the signal gets sent twice. No idea why.
  if (!needsCleanup)
    return;

  // On SIGINT/SIGTERM (i.e. normal termination) we wait a second before
  // exiting so the clients can all be notified
  shutdown.shuttingDown = true;
  if (handle) {
    try {
      ignoreFailure(handle.stopListening_p());
    } catch (err: any) {
      logger.error('Error while attempting to stop server: ' + err.message);
    }
    logger.info('Shutting down worker processes (with notification)');
    handle.shutdownWorkers();
  }
  needsCleanup = false;
  setTimeout(() => {
    process.exit(exitCode);
  }, 500);
}

function lastDitchShutdown(code: number) {
  if (exitCode === 0 && code !== 0) {
    exitCode = code;
  }

  if (!needsCleanup)
    return;
  // More-violent shutdown (e.g. uncaught exception), no chance to notify
  // workers as timers won't be scheduled
  shutdown.shuttingDown = true;
  logger.info('Shutting down worker processes');
  if (handle)
    handle.shutdownWorkers();
}

function shutdownWithExitCode(code: number) {
  return () => {
    exitCode = code;
    gracefulShutdown();
  };
}

process.on('SIGINT', shutdownWithExitCode(128 + 2));
process.on('SIGTERM', shutdownWithExitCode(128 + 15));
process.on('SIGABRT', shutdownWithExitCode(128 + 6));
process.on('uncaughtException2', shutdownWithExitCode(1));
process.on('uncaughtException', function(err) {
  logger.error('Uncaught exception: ' + err);
  logger.error(err.stack);
  (process as NodeJS.EventEmitter).emit('uncaughtException2', err);
  throw err;
});
// Without this, Node.js would treat a rejection that nobody handles like an
// uncaught exception, and one forgotten promise would stop every app.
process.on('unhandledRejection', function(err) {
  logger.error('Unhandled rejection: ' + (err instanceof Error ? err.stack : err));
});
process.on('exit', lastDitchShutdown);

if (optimist.argv.memlog) {
  var memstatsPath = 'mem-' + process.pid + '.csv';
  logger.info('Writing memory log to ' + memstatsPath);
  var memstatsStream = fs.createWriteStream(memstatsPath, {
    encoding: 'utf-8',
    mode: 0o664
  });
  memstatsStream.write('rss,heapTotal,heapUsed\n');
  setInterval(function() {
    var snapshot = process.memoryUsage();
    memstatsStream.write(snapshot.rss + ',' + snapshot.heapTotal + ',' + snapshot.heapUsed + '\n');
  }, 2000);
}
