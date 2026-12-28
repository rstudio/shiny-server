/*
 * read-as-user.ts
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
 * Opening files on a user's behalf: in their home directory, or in a site_dir
 * or app_dir where apps run as them (see readFilesAs in permissions.js).
 *
 * Shiny Server runs as root when it serves home directories (`user_dirs` and
 * `user_apps`). Each user controls everything under their own ~/ShinyApps,
 * including symlinks and hard links that can point anywhere on the system,
 * and root follows them. So anything root reads from there for a user must be
 * something that user could have read themselves. Without that check, any
 * local user could publish /etc/shadow, or another user's private files,
 * over HTTP. (GHSA-jqhf-mcc4-g636.)
 *
 * Every function here takes the user it acts for, opens the file ONCE with
 * that user's permissions, and does all further work on the open file.
 * Callers must do the same: read from the open file, and never open the path
 * again. Opening it again would let the user swap a symlink
 * between the check and the read.
 *
 * Who decides what the user may open:
 *
 * - On Linux (production), the kernel. A helper process switches to the
 *   user, opens the file, and switches back (see user-file-helper.ts).
 *   Groups, ACLs and search permission on every directory along the way are
 *   all applied exactly as they would be for the user. The helper keeps the
 *   file open, and passes on what is in it.
 *
 * - Elsewhere (macOS development machines), there is no
 *   helper. Root opens the file, then refuses it unless the user owns
 *   it. That refuses more than the kernel would, such as root-owned or
 *   group-shared files the user could read. It is a fallback for
 *   development only; Shiny Server is packaged only for Linux.
 *
 * In both cases only regular files and directories are accepted. A FIFO,
 * device or socket is refused even if the user could open it, because
 * reading one can block or never end.
 */

import * as fs from "fs";
import { promisify } from "util";
import { ListedEntry, userFiles } from "./user-files";
var userDb = require("./user-db");

// The helper process only works on Linux.
const ON_LINUX = process.platform === "linux";

const fsOpen = promisify(fs.open);
const fsFstat = promisify(fs.fstat);
const fsStat = promisify(fs.stat);
const fsReaddir = promisify(fs.readdir);

/** The identity whose permissions we check against. */
export interface FileUser {
  readonly name: string;
  readonly uid: number;
  /** The primary group. */
  readonly gid: number;
  /** Every group the user belongs to, the primary group included. */
  readonly groups: readonly number[];
}

/** The functions for the file of an OpenedFile, which work like those of `fs`. */
export interface FileOperations {
  read(
    file: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null | undefined,
    callback: (err: Error | null, count?: number, buffer?: Uint8Array) => void
  ): void;
  close(file: number, callback: (err?: Error | null) => void): void;
}

/**
 * A file opened with a user's permissions. Pass `file` only to the functions in
 * `fs` here, and to streams made with both: usually the helper process has the
 * file, and this number would be some other file of the server's.
 */
export interface OpenedFile {
  readonly file: number;
  readonly stat: fs.Stats;
  readonly fs: FileOperations;
}

/** For files that the helper process has open. See user-files.ts. */
const HELD_FILES: FileOperations = {
  read(file, buffer, offset, length, position, callback) {
    // Streams have no position until they need one.
    const from = typeof position === "number" && position >= 0 ? position : null;
    userFiles.read(file, length, from).then(
      (data) => {
        buffer.set(data, offset);
        process.nextTick(callback, null, data.length, buffer);
      },
      (err) => process.nextTick(callback, err)
    );
  },
  close(file, callback) {
    userFiles.close(file).then(
      () => process.nextTick(callback, null),
      (err) => process.nextTick(callback, err)
    );
  },
};

/**
 * Looks up `username` in the system's user and group databases. Resolves to null
 * if there is no such user.
 */
export async function lookupFileUser(username: string): Promise<FileUser | null> {
  const [pw, groups] = await Promise.all([
    userDb.lookupUser_p(username),
    userDb.getGroupIds_p(username),
  ]);
  if (!pw || !groups) return null;
  return { name: username, uid: pw.uid, gid: pw.gid, groups };
}

interface Remembered {
  user: Promise<FileUser>;
  /** Until when to use it. */
  expires: number;
}

// By username. Only accounts that exist, or that run_as names, get in here.
const remembered = new Map<string, Remembered>();

/**
 * Like lookupFileUser, but rejects if there is no such user, and remembers the
 * answer for a minute. For serving files: a lookup starts two commands, and is
 * a network call where users come from LDAP.
 *
 * So a change to the user's groups takes up to a minute to apply, or until the
 * configuration is loaded. Changes to a file's permissions always apply at once,
 * as the kernel checks them each time. A failure is remembered for a second.
 */
export function rememberFileUser(username: string): Promise<FileUser> {
  const known = remembered.get(username);
  if (known && performance.now() < known.expires) return known.user;

  const user = lookupFileUser(username).then((found) => {
    if (found) return found;
    const missing: NodeJS.ErrnoException = new Error(
      `No such user: ${username}`
    );
    missing.code = "ENOUSER";
    throw missing;
  });
  const entry = { user, expires: Infinity };
  remembered.set(username, entry);
  // The time starts when the lookup is done, as that may take a while.
  user.then(
    () => (entry.expires = performance.now() + 60 * 1000),
    () => (entry.expires = performance.now() + 1000)
  );
  return user;
}

/** Makes rememberFileUser look everyone up again. */
export function forgetFileUsers(): void {
  remembered.clear();
  userDb.forget();
}

/**
 * True when the kernel makes the decision (Linux), false when the owner-only
 * fallback does. Checked on every call, rather than once at load, so tests
 * can exercise the fallback on Linux.
 */
export function kernelCheckAvailable(): boolean {
  return ON_LINUX;
}

/**
 * Opens a regular file for reading with `user`'s permissions. The caller
 * must close it, with its own `fs`.
 *
 * Rejects if the user may not open it, if it is not a regular file, or if it
 * does not exist. A refusal has `code` "EACCES"; other failures carry the
 * system error's code, such as "ENOENT".
 */
export function openFileAsUser(
  user: FileUser,
  filePath: string
): Promise<OpenedFile> {
  return openAsUser(user, filePath, "file");
}

/**
 * Opens a directory for reading with `user`'s permissions. The caller must
 * close it, with its own `fs`. Rejects as openFileAsUser does.
 */
export function openDirectoryAsUser(
  user: FileUser,
  dirPath: string
): Promise<OpenedFile> {
  return openAsUser(user, dirPath, "directory");
}

/** Reads a whole regular file with `user`'s permissions. */
export async function readFileAsUser(
  user: FileUser,
  filePath: string
): Promise<Buffer> {
  const opened = await openFileAsUser(user, filePath);
  try {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const count = await new Promise<number>((resolve, reject) =>
        opened.fs.read(opened.file, chunk, 0, chunk.length, null, (err, n) =>
          err ? reject(err) : resolve(n!)
        )
      );
      if (count === 0) return Buffer.concat(chunks);
      chunks.push(chunk.subarray(0, count));
    }
  } finally {
    closeQuietly(opened);
  }
}

/** The same for a username. Rejects if there is no such user. */
export async function readFileAsUsername(
  username: string,
  filePath: string
): Promise<Buffer> {
  return readFileAsUser(await rememberFileUser(username), filePath);
}

/**
 * Like fs.stat, but with `user`'s permissions. As with fs.stat, they need not
 * be able to read the file itself. Only for Linux (see kernelCheckAvailable).
 */
export async function statAsUser(
  user: FileUser,
  targetPath: string
): Promise<fs.Stats> {
  return userFiles.stat(user, targetPath);
}

/**
 * Rejects unless `dirPath` is a directory that `user` may enter. They need not
 * be able to list it: with mode 711, they can still open files they know of.
 */
export async function checkDirectoryAsUser(
  user: FileUser,
  dirPath: string
): Promise<void> {
  if (kernelCheckAvailable()) {
    // Finding a directory takes no permission on the directory itself, but
    // going on to "." inside it does. It fails with ENOTDIR for a file.
    await statAsUser(user, `${dirPath}/.`);
  } else {
    closeQuietly(await openDirectoryAsUser(user, dirPath));
  }
}

/**
 * Lists a directory with `user`'s permissions. Hidden entries are included;
 * filtering is the caller's job.
 *
 * Each entry's type comes from the directory itself, without following
 * symlinks: a symlink is reported as a symlink, never as what it points to.
 * Following it would reveal, as root, whether something the user may not see
 * exists.
 */
export async function listDirectoryAsUser(
  user: FileUser,
  dirPath: string
): Promise<ListedEntry[]> {
  if (kernelCheckAvailable()) return userFiles.list(user, dirPath);

  const opened = await openDirectoryAsUser(user, dirPath);
  try {
    // macOS has nothing like /proc/self/fd for directories, so list by path,
    // then confirm the path still names the directory that passed the check.
    // If the user swaps in a symlink between the readdir and the stat, but
    // swaps it back in time, they can learn the names in a directory they
    // can't read. That race is accepted for the development-only fallback.
    const entries = await fsReaddir(dirPath, { withFileTypes: true });
    const now = await fsStat(dirPath);
    if (!sameFile(now, opened.stat)) {
      throw refused(user, dirPath, "the directory changed while it was read");
    }
    return entries.map((entry) => ({
      name: entry.name,
      type: entry.isSymbolicLink()
        ? "symlink"
        : entry.isDirectory()
          ? "directory"
          : entry.isFile()
            ? "file"
            : "other",
    }));
  } finally {
    closeQuietly(opened);
  }
}

async function openAsUser(
  user: FileUser,
  targetPath: string,
  kind: "file" | "directory"
): Promise<OpenedFile> {
  const useKernel = kernelCheckAvailable();
  const opened: OpenedFile = useKernel
    ? { ...(await userFiles.open(user, targetPath)), fs: HELD_FILES }
    : await openAsRoot(targetPath, kind === "directory");

  // From here on, the file must be closed on every path that doesn't return it.
  try {
    const stat = opened.stat;

    if (kind === "file" && !stat.isFile()) {
      throw refused(user, targetPath, "not a regular file");
    }
    if (kind === "directory" && !stat.isDirectory()) {
      throw refused(user, targetPath, "not a directory");
    }

    // The fallback's whole check. Done on the descriptor's fstat, so it
    // judges the file that was actually opened, wherever the path led.
    if (!useKernel && !(user.uid === 0 || stat.uid === user.uid)) {
      throw refused(user, targetPath, "not owned by the user");
    }

    return opened;
  } catch (err) {
    closeQuietly(opened);
    throw err;
  }
}

async function openAsRoot(
  targetPath: string,
  directory: boolean
): Promise<OpenedFile> {
  // O_NONBLOCK: don't wait for someone to write to a FIFO.
  let flags =
    fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY;
  if (directory) {
    flags |= fs.constants.O_DIRECTORY;
  }
  const fd = await fsOpen(targetPath, flags);
  try {
    return { file: fd, stat: await fsFstat(fd), fs: fs as any };
  } catch (err) {
    fs.close(fd, () => {});
    throw err;
  }
}

function sameFile(a: fs.Stats, b: fs.Stats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function refused(
  user: FileUser,
  targetPath: string,
  reason: string
): NodeJS.ErrnoException {
  const err: NodeJS.ErrnoException = new Error(
    `Refused to open ${targetPath} for user ${user.name}: ${reason}`
  );
  err.code = "EACCES";
  err.path = targetPath;
  return err;
}

/** Closes `opened`. A failure is only logged. */
export function closeQuietly(opened: OpenedFile): void {
  opened.fs.close(opened.file, (err) => {
    // EBADF: the helper process that had it open is gone.
    if (err && (err as NodeJS.ErrnoException).code !== "EBADF")
      logger.warn(`Failed to close a file: ${err.message}`);
  });
}
