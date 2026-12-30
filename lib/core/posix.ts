/*
 * posix.ts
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
 * What Node can't do itself: file operations with another user's permissions,
 * and reading a symlink that is already open. The C++ in src/posix.cc does them.
 * It gives each file operation a private thread that has only that user's
 * permissions.
 *
 * It comes ready-built in lib/native, made by tools/build-native.sh. Where that
 * doesn't work, `npm install` compiles it (tools/compile-native.mts).
 *
 * Only Linux has permissions per thread, so elsewhere these functions are
 * undefined. Use them through read-as-user.ts, user-log.ts and root-path.ts,
 * which have a fallback for development on macOS.
 */

import * as path from "path";
import { getSystemErrorMap } from "util";

type Callback = (err: Error | null, fd?: number) => void;

interface Native {
  asUser(
    operation: number,
    path: string,
    uid: number,
    gid: number,
    groups: Uint32Array,
    directory: boolean,
    mode: number,
    callback: (error: number, fd: number) => void
  ): void;
  /** Returns an errno value if it fails. */
  readlinkFd(fd: number): string | number;
}

// The numbers are also in src/posix.cc.
const OPERATIONS = {
  openAsUser: 0,
  findAsUser: 1,
  createFileAsUser: 2,
  mkdirAsUser: 3,
  unlinkAsUser: 4,
};

const native = process.platform === "linux" ? loadNative() : undefined;

function loadNative(): Native {
  const folder = path.join(__dirname, "../../lib/native");
  const readyBuilt = `posix-linux-${process.arch}.node`;
  const errors: string[] = [];
  // The second one is for machines where no ready-built file works.
  for (const file of [readyBuilt, "posix-compiled-here.node"]) {
    try {
      return require(path.join(folder, file));
    } catch (err) {
      errors.push((err as Error).message.split("\n")[0]);
    }
  }
  throw new Error(
    "Could not load the native part of Shiny Server. Fix: run `node " +
      `${path.join(__dirname, "../../tools/compile-native.mts")}\`, which needs ` +
      `a C++ compiler. (${errors.join("; ")})`
  );
}

/**
 * Returns what a symlink says, given a descriptor of the symlink itself (opened
 * with O_PATH | O_NOFOLLOW). Node can only read a symlink by path, and then it
 * could be another one by now.
 */
export const readlinkFd =
  native &&
  ((fd: number): string => {
    if (!isUint32(fd)) throw new TypeError("Invalid arguments for readlinkFd");
    const target = native.readlinkFd(fd);
    if (typeof target === "number") throw systemError(target, "readlinkFd");
    return target;
  });

/**
 * Opens `path` read-only. Calls back with (err, fd). With `directory`, accepts
 * only a directory. Refuses anything in /proc. As with the others here, the
 * caller must close the descriptor.
 */
export const openAsUser =
  native &&
  ((
    path: string,
    uid: number,
    gid: number,
    groups: number[],
    directory: boolean,
    callback: Callback
  ) => run("openAsUser", path, uid, gid, groups, directory, 0, callback));

/**
 * The same, but the descriptor is only good for fstat (O_PATH), and the user
 * needn't be able to read the file, only to reach it.
 */
export const findAsUser =
  native &&
  ((
    path: string,
    uid: number,
    gid: number,
    groups: number[],
    callback: Callback
  ) => run("findAsUser", path, uid, gid, groups, false, 0, callback));

/**
 * Creates the file `path` with exactly the permissions `mode`, ignoring umask,
 * and opens it for appending. Calls back with (err, fd). Fails with EEXIST if
 * anything has that name, even a symlink.
 */
export const createFileAsUser =
  native &&
  ((
    path: string,
    uid: number,
    gid: number,
    groups: number[],
    mode: number,
    callback: Callback
  ) => run("createFileAsUser", path, uid, gid, groups, false, mode, callback));

/** Calls back with (err). */
export const mkdirAsUser =
  native &&
  ((
    path: string,
    uid: number,
    gid: number,
    groups: number[],
    callback: Callback
  ) => run("mkdirAsUser", path, uid, gid, groups, false, 0, callback));

/** Calls back with (err). */
export const unlinkAsUser =
  native &&
  ((
    path: string,
    uid: number,
    gid: number,
    groups: number[],
    callback: Callback
  ) => run("unlinkAsUser", path, uid, gid, groups, false, 0, callback));

function run(
  operation: keyof typeof OPERATIONS,
  path: string,
  uid: number,
  gid: number,
  groups: number[],
  directory: boolean,
  mode: number,
  callback: Callback
): void {
  // Strict, because a mistake here would mean acting as the wrong user.
  if (
    typeof path !== "string" ||
    path === "" ||
    // It would cut the path short.
    path.includes("\0") ||
    !isId(uid) ||
    !isId(gid) ||
    !Array.isArray(groups) ||
    !Array.from(groups).every(isId) ||
    typeof directory !== "boolean" ||
    !isUint32(mode) ||
    typeof callback !== "function"
  ) {
    throw new TypeError(`Invalid arguments for ${operation}`);
  }

  native!.asUser(
    OPERATIONS[operation],
    path,
    uid,
    gid,
    Uint32Array.from(groups),
    directory,
    mode,
    (error, fd) => {
      if (error !== 0) callback(systemError(error, operation, path));
      else if (fd !== -1) callback(null, fd);
      else callback(null);
    }
  );
}

function isUint32(value: unknown): boolean {
  return (
    Number.isInteger(value) &&
    (value as number) >= 0 &&
    (value as number) <= 0xffffffff
  );
}

// The system calls take the highest number, -1, for "no id".
function isId(value: unknown): boolean {
  return isUint32(value) && value !== 0xffffffff;
}

// The same kind of error as those of `fs`.
function systemError(
  error: number,
  operation: string,
  path?: string
): NodeJS.ErrnoException {
  const [code, message] = getSystemErrorMap().get(-error) ?? [
    `E${error}`,
    "unknown error",
  ];
  const err: NodeJS.ErrnoException = new Error(
    `${code}: ${message}, ${operation}` + (path === undefined ? "" : ` '${path}'`)
  );
  err.errno = -error;
  err.code = code;
  err.syscall = operation;
  if (path !== undefined) err.path = path;
  return err;
}
