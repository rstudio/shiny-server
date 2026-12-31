/*
 * fsutil.ts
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
import fs = require('graceful-fs');
import { promisify } from 'util';
import readAsUser = require('./read-as-user');
import userDb = require('./user-db');

/**
 * Returns true if the path exists and is a directory, false otherwise.
 */
export function directoryExistsSync(path: string) {
  try {
    var stats = fs.statSync(path);
    return stats.isDirectory();
  } catch (e: any) {
    if (e.code === 'ENOENT')
      return false;
    throw e;
  }
}

/**
 * Returns true if the path exists, false if ENOENT, error otherwise.
 */
export async function exists_p(path: string) {
  try {
    await fs.promises.access(path);
    return true;
  } catch (err: any) {
    if (err.code === "ENOENT")
      return false;
    throw err;
  }
}

/**
 * Safely read the tail end of the given file, if it exists, and return as a
 * string ("" is returned if the file cannot be read for any reason).
 *
 * If the file length is less than or equal to maxlen, the whole file is
 * returned. Otherwise, maxlen bytes are taken from the end and decoded
 * according to the specified encoding, then everything up to and including
 * the first line feed character is removed (if there is no line feed character
 * then nothing is removed).
 *
 * @param {String} path - The path of the file to read (or falsy to return "").
 * @param {Number} maxlen - The number of bytes to read, at maximum.
 * @param {String} [readAs] - If given, the file is in this user's home
 *   directory, so read it with this user's permissions (see
 *   lib/core/read-as-user.ts); "" is returned if they may not read it.
 * @param {String} [owner] - If given (and `readAs` isn't), "" is returned
 *   unless this user owns the file. For app logs: the account an app runs as
 *   can often write to the log folder, and could replace the log with a link
 *   to a file that only root can read.
 */
export async function safeTail_p(path: string | null | undefined, maxlen: number, readAs?: string, owner?: string) {
  if (!path)
    return '';

  try {
    var fd = await openForTail_p(path, readAs);
    try {
      var stat = await promisify(fs.fstat)(fd);
      if (stat.size > 0 && !readAs && owner)
        await checkOwner_p(path, stat, owner);
      return await readTail_p(fd, stat.size, maxlen);
    } finally {
      fs.close(fd, function(err) {
        if (err)
          logger.error("Couldn't close safeTail_p fd: " + err.message);
      });
    }
  } catch (err: any) {
    if (!err.code || err.code !== "ENOENT") {
      logger.error(err);
    }
    return '';
  }
}

async function readTail_p(fd: number, len: number, maxlen: number) {
  if (len == 0)
    return '';

  var index = Math.max(0, len - maxlen);
  var bytesToRead = len - index;
  var buffer = Buffer.alloc(bytesToRead);

  var { bytesRead } = await promisify(fs.read)(fd, buffer, 0, bytesToRead, index);
  var pos = 0;
  // Skip UTF-8 continuation bytes
  while (pos < bytesRead && buffer.readUInt8(pos) >= 0x80) {
    pos++;
  }
  var str = buffer.toString('utf8', pos, bytesRead);
  if (index != 0) {
    str = str.substring(str.indexOf('\n') + 1, str.length);
  }
  return str;
}

// Rejects unless `owner` owns the open file that `stat` describes.
async function checkOwner_p(path: string, stat: fs.Stats, owner: string) {
  var pw = await userDb.lookupUser_p(owner);
  if (!pw || stat.uid !== pw.uid)
    throw new Error('Refused to read ' + path + ': not owned by ' + owner);
}

// Resolves to a descriptor for reading `path`; with `readAs`'s permissions if
// given.
async function openForTail_p(path: string, readAs?: string) {
  if (!readAs) {
    // O_NOFOLLOW: a log is never a symlink, and just opening what a planted
    // one leads to, such as a device, can have an effect.
    // O_NONBLOCK: don't wait forever if the path is a FIFO.
    return promisify(fs.open)(path, fs.constants.O_RDONLY |
      fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  }

  var user = await readAsUser.lookupFileUser(readAs);
  if (!user)
    throw new Error('No such user: ' + readAs);
  return (await readAsUser.openFileAsUser(user, path)).fd;
}

/** Resolves to null if there is no such file, or it can't be looked at. */
export async function safeStat_p(path: string) {
  try {
    return await fs.promises.stat(path);
  } catch (err) {
    return null;
  }
}
