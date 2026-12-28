"use strict";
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
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.lookupFileUser = lookupFileUser;
exports.rememberFileUser = rememberFileUser;
exports.forgetFileUsers = forgetFileUsers;
exports.kernelCheckAvailable = kernelCheckAvailable;
exports.openFileAsUser = openFileAsUser;
exports.openDirectoryAsUser = openDirectoryAsUser;
exports.readFileAsUser = readFileAsUser;
exports.readFileAsUsername = readFileAsUsername;
exports.statAsUser = statAsUser;
exports.checkDirectoryAsUser = checkDirectoryAsUser;
exports.listDirectoryAsUser = listDirectoryAsUser;
exports.closeQuietly = closeQuietly;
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
const fs = __importStar(require("fs"));
const util_1 = require("util");
const user_files_1 = require("./user-files");
var userDb = require("./user-db");
// The helper process only works on Linux.
const ON_LINUX = process.platform === "linux";
const fsOpen = (0, util_1.promisify)(fs.open);
const fsFstat = (0, util_1.promisify)(fs.fstat);
const fsStat = (0, util_1.promisify)(fs.stat);
const fsReaddir = (0, util_1.promisify)(fs.readdir);
/** For files that the helper process has open. See user-files.ts. */
const HELD_FILES = {
    read(file, buffer, offset, length, position, callback) {
        // Streams have no position until they need one.
        const from = typeof position === "number" && position >= 0 ? position : null;
        user_files_1.userFiles.read(file, length, from).then((data) => {
            buffer.set(data, offset);
            process.nextTick(callback, null, data.length, buffer);
        }, (err) => process.nextTick(callback, err));
    },
    close(file, callback) {
        user_files_1.userFiles.close(file).then(() => process.nextTick(callback, null), (err) => process.nextTick(callback, err));
    },
};
/**
 * Looks up `username` in the system's user and group databases. Resolves to null
 * if there is no such user.
 */
async function lookupFileUser(username) {
    const [pw, groups] = await Promise.all([
        userDb.lookupUser_p(username),
        userDb.getGroupIds_p(username),
    ]);
    if (!pw || !groups)
        return null;
    return { name: username, uid: pw.uid, gid: pw.gid, groups };
}
// By username. Only accounts that exist, or that run_as names, get in here.
const remembered = new Map();
/**
 * Like lookupFileUser, but rejects if there is no such user, and remembers the
 * answer for a minute. For serving files: a lookup starts two commands, and is
 * a network call where users come from LDAP.
 *
 * So a change to the user's groups takes up to a minute to apply, or until the
 * configuration is loaded. Changes to a file's permissions always apply at once,
 * as the kernel checks them each time. A failure is remembered for a second.
 */
function rememberFileUser(username) {
    const known = remembered.get(username);
    if (known && performance.now() < known.expires)
        return known.user;
    const user = lookupFileUser(username).then((found) => {
        if (found)
            return found;
        const missing = new Error(`No such user: ${username}`);
        missing.code = "ENOUSER";
        throw missing;
    });
    const entry = { user, expires: Infinity };
    remembered.set(username, entry);
    // The time starts when the lookup is done, as that may take a while.
    user.then(() => (entry.expires = performance.now() + 60 * 1000), () => (entry.expires = performance.now() + 1000));
    return user;
}
/** Makes rememberFileUser look everyone up again. */
function forgetFileUsers() {
    remembered.clear();
    userDb.forget();
}
/**
 * True when the kernel makes the decision (Linux), false when the owner-only
 * fallback does. Checked on every call, rather than once at load, so tests
 * can exercise the fallback on Linux.
 */
function kernelCheckAvailable() {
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
function openFileAsUser(user, filePath) {
    return openAsUser(user, filePath, "file");
}
/**
 * Opens a directory for reading with `user`'s permissions. The caller must
 * close it, with its own `fs`. Rejects as openFileAsUser does.
 */
function openDirectoryAsUser(user, dirPath) {
    return openAsUser(user, dirPath, "directory");
}
/** Reads a whole regular file with `user`'s permissions. */
async function readFileAsUser(user, filePath) {
    const opened = await openFileAsUser(user, filePath);
    try {
        const chunks = [];
        for (;;) {
            const chunk = Buffer.alloc(64 * 1024);
            const count = await new Promise((resolve, reject) => opened.fs.read(opened.file, chunk, 0, chunk.length, null, (err, n) => err ? reject(err) : resolve(n)));
            if (count === 0)
                return Buffer.concat(chunks);
            chunks.push(chunk.subarray(0, count));
        }
    }
    finally {
        closeQuietly(opened);
    }
}
/** The same for a username. Rejects if there is no such user. */
async function readFileAsUsername(username, filePath) {
    return readFileAsUser(await rememberFileUser(username), filePath);
}
/**
 * Like fs.stat, but with `user`'s permissions. As with fs.stat, they need not
 * be able to read the file itself. Only for Linux (see kernelCheckAvailable).
 */
async function statAsUser(user, targetPath) {
    return user_files_1.userFiles.stat(user, targetPath);
}
/**
 * Rejects unless `dirPath` is a directory that `user` may enter. They need not
 * be able to list it: with mode 711, they can still open files they know of.
 */
async function checkDirectoryAsUser(user, dirPath) {
    if (kernelCheckAvailable()) {
        // Finding a directory takes no permission on the directory itself, but
        // going on to "." inside it does. It fails with ENOTDIR for a file.
        await statAsUser(user, `${dirPath}/.`);
    }
    else {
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
async function listDirectoryAsUser(user, dirPath) {
    if (kernelCheckAvailable())
        return user_files_1.userFiles.list(user, dirPath);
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
    }
    finally {
        closeQuietly(opened);
    }
}
async function openAsUser(user, targetPath, kind) {
    const useKernel = kernelCheckAvailable();
    const opened = useKernel
        ? { ...(await user_files_1.userFiles.open(user, targetPath)), fs: HELD_FILES }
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
    }
    catch (err) {
        closeQuietly(opened);
        throw err;
    }
}
async function openAsRoot(targetPath, directory) {
    // O_NONBLOCK: don't wait for someone to write to a FIFO.
    let flags = fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOCTTY;
    if (directory) {
        flags |= fs.constants.O_DIRECTORY;
    }
    const fd = await fsOpen(targetPath, flags);
    try {
        return { file: fd, stat: await fsFstat(fd), fs: fs };
    }
    catch (err) {
        fs.close(fd, () => { });
        throw err;
    }
}
function sameFile(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}
function refused(user, targetPath, reason) {
    const err = new Error(`Refused to open ${targetPath} for user ${user.name}: ${reason}`);
    err.code = "EACCES";
    err.path = targetPath;
    return err;
}
/** Closes `opened`. A failure is only logged. */
function closeQuietly(opened) {
    opened.fs.close(opened.file, (err) => {
        // EBADF: the helper process that had it open is gone.
        if (err && err.code !== "EBADF")
            logger.warn(`Failed to close a file: ${err.message}`);
    });
}
