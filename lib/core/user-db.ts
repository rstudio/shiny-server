/*
 * user-db.ts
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

// User, group, and group-membership lookups, backed by platform account
// commands rather than a native addon.
//
// The commands used here (`getent`, `id`, `dscacheutil`) go through the
// host's account directory -- NSS on Linux, Directory Service on macOS -- so
// LDAP/SSSD/centrally managed accounts resolve exactly as local ones do.
// Deliberately NOT done: parsing /etc/passwd or /etc/group directly, which
// would bypass that directory.
//
// Every command is invoked with an argument array (never a shell string) and
// resolved from fixed system locations, never from the PATH of whatever
// (possibly root) process launched us.

import child_process = require('child_process');
import fs = require('fs');
import os = require('os');
import type { User } from '../types';

type Cache<T> = Map<string, {value: T | null, expires: number}>;
type Inflight<T> = Map<string, Promise<T | null>>;

// Rewireable for tests.
var platform: string = process.platform;

// Answers are kept for a while, because requests need them: otherwise each file
// of a page would start one or two commands. So a change to an account or its
// groups can take up to a minute to apply, or until the configuration is loaded.
// That goes for `members_of` too, which limits whose apps are hosted, not who
// may visit them. This is the only cache of accounts: with another one on top,
// the times would add up. Failed lookups are not kept.
var POSITIVE_TTL_MS = 60 * 1000;
var NEGATIVE_TTL_MS = 10 * 1000;
var MAX_CACHE_ENTRIES = 1024;

// Defensive timeout for account commands; they are local lookups and should
// answer in milliseconds, so a longer runtime means a broken helper or a
// wedged directory service. Then we kill it with SIGKILL, which it can't ignore:
// until it is gone, it keeps one of the turns below. It only reads, so that is
// safe.
var COMMAND_TIMEOUT_MS = 10000;

// How many account commands may run at once; later ones wait their turn. With
// user_dirs, anyone can ask for any number of different names, and each needs a
// process.
var MAX_RUNNING_COMMANDS = 16;

// Per-platform command table. `notFoundStatus` is the exit status that means
// a clean "no such record" for a keyed lookup; only that status is translated
// to null. `emptyMeansNull` covers dscacheutil, which exits 0 with empty
// stdout for a missing record.
interface Command {
  command: string;
  args(name: string): string[];
  notFoundStatus: number | null;
  emptyMeansNull?: boolean;
  parse(stdout: string): any;
}

interface PlatformCommands {
  searchPath: string[];
  user: Command;
  /** Only where `user` finds an account by ID before it does by name. */
  userId?: Command;
  group: Command;
  groupIds: Command;
}

var COMMANDS: Record<string, PlatformCommands> = {
  linux: {
    searchPath: ['/usr/bin', '/bin'],
    user: {
      command: 'getent',
      args: function(name: string) { return ['--', 'passwd', name]; },
      notFoundStatus: 2,
      parse: parseLinuxPasswd
    },
    userId: {
      command: 'id',
      args: function(name: string) { return ['-u', '--', name]; },
      notFoundStatus: 1,
      parse: function(stdout: string) { return parseId(stdout.trim(), 'uid'); }
    },
    group: {
      command: 'getent',
      args: function(name: string) { return ['--', 'group', name]; },
      notFoundStatus: 2,
      parse: parseGroupEntry
    },
    groupIds: {
      command: 'id',
      args: function(name: string) { return ['-G', '--', name]; },
      notFoundStatus: 1,
      parse: parseGroupIds
    }
  },
  darwin: {
    searchPath: ['/usr/bin'],
    user: {
      command: 'id',
      args: function(name: string) { return ['-P', '--', name]; },
      notFoundStatus: 1,
      parse: parseDarwinPasswd
    },
    group: {
      command: 'dscacheutil',
      args: function(name: string) { return ['-q', 'group', '-a', 'name', name]; },
      notFoundStatus: null,
      emptyMeansNull: true,
      parse: parseDscacheutilGroup
    },
    groupIds: {
      command: 'id',
      args: function(name: string) { return ['-G', '--', name]; },
      notFoundStatus: 1,
      parse: parseGroupIds
    }
  }
};

// FreeBSD's `id` works like that of macOS. Its `getent` takes no options, so
// `--` would be the name of a database, and a name that starts with `-` is safe.
COMMANDS.freebsd = {
  searchPath: ['/usr/bin'],
  user: COMMANDS.darwin.user,
  group: {
    command: 'getent',
    args: function(name: string) { return ['group', name]; },
    notFoundStatus: 2,
    parse: parseGroupEntry
  },
  groupIds: COMMANDS.darwin.groupIds
};

var userCache: Cache<User> = new Map();
var groupIdsCache: Cache<number[]> = new Map();
var userInflight: Inflight<User> = new Map();
var groupIdsInflight: Inflight<number[]> = new Map();

var runningCommands = 0;
var waitingCommands: (() => void)[] = [];

/**
 * The current effective user, as {name, uid, gid, home}.
 */
export function getCurrentUser(): User {
  var info = os.userInfo();
  return {
    name: info.username,
    uid: info.uid,
    gid: info.gid,
    home: info.homedir
  };
}

/**
 * Resolves {name, uid, gid, home} for `name`, or null if there is no such
 * user. Operational failures (missing utility, unexpected exit status,
 * malformed output) reject.
 */
export function lookupUser_p(name: string): Promise<User | null> {
  // Fast path: the normal non-root development and test path only ever looks
  // up the current effective user, and that needs no external command.
  try {
    var current = getCurrentUser();
    if (name === current.name)
      return Promise.resolve(current);
  } catch (err: any) {
    // os.userInfo() failed; fall through to the account command.
  }

  return cached_p(userCache, userInflight, name, function() {
    return loadUser_p(name);
  });
}

// The account commands also accept IDs: "1000" finds whoever has that user ID.
// We only want names, so check a name that could be an ID against the record.
// Other names may come back spelled differently (directory servers often ignore
// case), and that is fine.
var LOOKS_LIKE_ID = /^\s*[+-]?(\d+|0x[0-9a-f]+)$/i;

function isRequested(name: string, record: {name: string}) {
  return !LOOKS_LIKE_ID.test(name) || record.name === name;
}

async function loadUser_p(name: string) {
  var config = platformConfig();
  var operation = 'look up user "' + name + '"';
  var key = name;
  if (config.userId && LOOKS_LIKE_ID.test(name)) {
    // `getent` takes every number as a user ID, so it can't find a user who is
    // named "1000". `id` tries the name first, so get the user ID from that.
    var uid = await run_p(config.userId, name, operation);
    if (uid === null)
      return null;
    key = String(uid);
  }
  var pw = await run_p(config.user, key, operation);
  return pw && isRequested(name, pw) ? pw : null;
}

/**
 * Synchronously returns {name, gid} for `name`, or null if there is no such
 * group. Synchronous because configuration construction is synchronous, and
 * this lookup occurs only for configured `members_of` groups at
 * startup/reload.
 */
export function lookupGroup(name: string): {name: string, gid: number} | null {
  var group = runSync(platformConfig().group, name,
    'look up group "' + name + '"');
  return group && isRequested(name, group) ? group : null;
}

/** Makes the next lookups ask the system again. */
export function forget() {
  userCache.clear();
  groupIdsCache.clear();
  // So that a lookup that is still going on doesn't answer later ones.
  userInflight.clear();
  groupIdsInflight.clear();
}

/**
 * Resolves an array of the numeric group IDs `name` belongs to (primary
 * first), or null if the user no longer exists.
 */
export function getGroupIds_p(name: string): Promise<number[] | null> {
  return cached_p(groupIdsCache, groupIdsInflight, name, function() {
    return run_p(platformConfig().groupIds, name,
      'list groups for user "' + name + '"');
  });
}

function platformConfig() {
  var config = COMMANDS[platform];
  if (!config) {
    throw new Error(
      'Account lookup is not supported on platform "' + platform + '" ' +
      '(supported: linux, darwin, freebsd).');
  }
  return config;
}

function commandEnv() {
  // LC_ALL=C keeps diagnostics and parseable output stable regardless of the
  // server process's locale.
  var env = Object.assign({}, process.env);
  env.LC_ALL = 'C';
  return env;
}

function resolveCommand(config: PlatformCommands, spec: Command, operation: string) {
  for (var i = 0; i < config.searchPath.length; i++) {
    var candidate = config.searchPath[i] + '/' + spec.command;
    if (fs.existsSync(candidate))
      return candidate;
  }
  throw new Error(
    'Cannot ' + operation + ': the "' + spec.command + '" utility was not ' +
    'found in ' + config.searchPath.join(' or ') + ' (platform: ' + platform +
    '). Install it or add it to one of those locations; falling back to ' +
    'parsing /etc/passwd or /etc/group would bypass the host account ' +
    'directory.');
}

// Resolves when another command may run. Call commandDone() after it ends.
// Rejects if that takes too long, so that a slow directory service can't keep
// app launches waiting behind any number of other lookups.
function commandTurn_p(operation: string) {
  if (runningCommands < MAX_RUNNING_COMMANDS) {
    runningCommands++;
    return Promise.resolve();
  }
  return new Promise<void>(function(resolve, reject) {
    var timer = setTimeout(function() {
      waitingCommands.splice(waitingCommands.indexOf(start), 1);
      reject(new Error('Cannot ' + operation + ': it did not start within ' +
        COMMAND_TIMEOUT_MS + 'ms, because too many other account lookups ' +
        'are running. The account directory may be slow.'));
    }, COMMAND_TIMEOUT_MS);
    function start() {
      clearTimeout(timer);
      resolve();
    }
    waitingCommands.push(start);
  });
}

function commandDone() {
  var next = waitingCommands.shift();
  if (next)
    next(); // Takes over the turn, so the count stays the same.
  else
    runningCommands--;
}

async function run_p(spec: Command, name: string, operation: string) {
  var config = platformConfig();
  var commandPath = resolveCommand(config, spec, operation);
  await commandTurn_p(operation);
  try {
    return await execute_p(commandPath, spec, name, operation);
  } finally {
    commandDone();
  }
}

function execute_p(commandPath: string, spec: Command, name: string, operation: string) {
  return new Promise<any>(function(resolve, reject) {
    child_process.execFile(commandPath, spec.args(name), {
      env: commandEnv(),
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL'
    }, function(err, stdout, stderr) {
      if (err) {
        if (typeof err.code === 'number' && err.code === spec.notFoundStatus) {
          resolve(null);
          return;
        }
        reject(commandError(operation, commandPath, err, stderr));
        return;
      }
      handleOutput(spec, stdout, operation, resolve, reject);
    });
  });
}

function runSync(spec: Command, name: string, operation: string) {
  var config = platformConfig();
  var commandPath = resolveCommand(config, spec, operation);
  var stdout;
  try {
    stdout = child_process.execFileSync(commandPath, spec.args(name), {
      env: commandEnv(),
      encoding: 'utf8',
      timeout: COMMAND_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe']
    });
  } catch (err: any) {
    if (typeof err.status === 'number' && err.status === spec.notFoundStatus)
      return null;
    throw commandError(operation, commandPath, err,
      err.stderr && err.stderr.toString());
  }
  var result: {value: any, failed: any} = {value: undefined, failed: null};
  handleOutput(spec, stdout, operation, function(value: any) {
    result.value = value;
  }, function(err: any) {
    result.failed = err;
  });
  if (result.failed)
    throw result.failed;
  return result.value;
}

function handleOutput(spec: Command, stdout: string, operation: string, resolve: any, reject: any) {
  if (spec.emptyMeansNull && stdout.trim() === '') {
    resolve(null);
    return;
  }
  var parsed;
  try {
    parsed = spec.parse(stdout);
  } catch (err: any) {
    reject(new Error(
      'Cannot ' + operation + ': malformed output from "' + spec.command +
      '": ' + err.message));
    return;
  }
  resolve(parsed);
}

function commandError(operation: string, commandPath: string, err: any, stderr: any) {
  var detail;
  if (err.code === 'ENOENT') {
    detail = 'the command could not be started (' + err.message + ')';
  } else if (err.killed) {
    detail = 'the command did not finish within ' + COMMAND_TIMEOUT_MS + 'ms';
  } else if (typeof err.code === 'number' || typeof err.status === 'number') {
    detail = 'the command exited with status ' +
      (typeof err.code === 'number' ? err.code : err.status) +
      (stderr && stderr.trim() ? ': ' + stderr.trim() : '');
  } else {
    detail = err.message;
  }
  return new Error('Cannot ' + operation + ': ' + commandPath + ' failed -- ' +
    detail);
}

// --- Parsing ------------------------------------------------------------

function parseId(field: string, what: string) {
  if (!/^\d+$/.test(field))
    throw new Error('expected a nonnegative integer for ' + what + ', got ' +
      JSON.stringify(field));
  var value = Number(field);
  if (!Number.isSafeInteger(value))
    throw new Error(what + ' is out of range: ' + field);
  return value;
}

// getent -- passwd: name:passwd:uid:gid:gecos:home:shell
function parseLinuxPasswd(stdout: string) {
  var fields = stdout.trimEnd().split(':');
  if (fields.length !== 7)
    throw new Error('expected 7 passwd fields, got ' + fields.length);
  return {
    name: fields[0],
    uid: parseId(fields[2], 'uid'),
    gid: parseId(fields[3], 'gid'),
    home: fields[5]
  };
}

// id -P: name:passwd:uid:gid:class:change:expire:gecos:home:shell
function parseDarwinPasswd(stdout: string) {
  var fields = stdout.trimEnd().split(':');
  if (fields.length !== 10)
    throw new Error('expected 10 id -P fields, got ' + fields.length);
  return {
    name: fields[0],
    uid: parseId(fields[2], 'uid'),
    gid: parseId(fields[3], 'gid'),
    home: fields[8]
  };
}

// getent -- group: name:passwd:gid:members
function parseGroupEntry(stdout: string) {
  var fields = stdout.trimEnd().split(':');
  if (fields.length < 3)
    throw new Error('expected at least 3 group fields, got ' + fields.length);
  return {
    name: fields[0],
    gid: parseId(fields[2], 'gid')
  };
}

// dscacheutil -q group: "key: value" lines, e.g. "name: staff", "gid: 20".
function parseDscacheutilGroup(stdout: string) {
  var record: Record<string, string> = {};
  stdout.split('\n').forEach(function(line: string) {
    var m = /^([^:]+):\s*(.*)$/.exec(line);
    if (m)
      record[m[1].trim()] = m[2];
  });
  if (!record.name || record.gid === undefined)
    throw new Error('expected name and gid keys');
  return {
    name: record.name,
    gid: parseId(record.gid, 'gid')
  };
}

// id -G: whitespace-separated numeric group IDs, primary first.
function parseGroupIds(stdout: string) {
  var tokens = stdout.trim().split(/\s+/).filter(function(token: string) {
    return token.length > 0;
  });
  if (tokens.length === 0)
    throw new Error('expected at least one group ID');
  var seen: Record<number, boolean> = {};
  var gids: number[] = [];
  tokens.forEach(function(token: string) {
    var gid = parseId(token, 'group ID');
    if (!seen[gid]) {
      seen[gid] = true;
      gids.push(gid);
    }
  });
  return gids;
}

// --- Caching --------------------------------------------------------------

function cacheGet<T>(cache: Cache<T>, key: string) {
  var entry = cache.get(key);
  if (!entry)
    return {hit: false as const};
  if (entry.expires <= performance.now()) {
    cache.delete(key);
    return {hit: false as const};
  }
  return {hit: true as const, value: entry.value};
}

function cacheSet<T>(cache: Cache<T>, key: string, value: T | null) {
  if (cache.size >= MAX_CACHE_ENTRIES && !cache.has(key)) {
    // Map iterates in insertion order, so the first key is the oldest. Missing
    // users go first: anyone can ask for any number of names that don't exist,
    // and that shouldn't push out the users who do.
    var oldest = cache.keys().next().value!;
    for (var [name, entry] of cache) {
      if (entry.value === null) {
        oldest = name;
        break;
      }
    }
    cache.delete(oldest);
  }
  cache.set(key, {
    value: value,
    expires: performance.now() +
      (value === null ? NEGATIVE_TTL_MS : POSITIVE_TTL_MS)
  });
}

// Coalesces concurrent lookups for the same key onto one in-flight promise.
function cached_p<T>(cache: Cache<T>, inflight: Inflight<T>, key: string,
    loader: () => Promise<T | null>): Promise<T | null> {
  var hit = cacheGet(cache, key);
  if (hit.hit)
    return Promise.resolve(hit.value);

  var pending = inflight.get(key);
  if (pending)
    return pending;

  var promise: Promise<T | null> = Promise.resolve().then(loader).then(function(value) {
    // Not if forget() was called since: the answer may be out of date.
    if (inflight.get(key) === promise) {
      cacheSet(cache, key, value);
      inflight.delete(key);
    }
    return value;
  }, function(err) {
    if (inflight.get(key) === promise)
      inflight.delete(key);
    throw err;
  });
  inflight.set(key, promise);
  return promise;
}
