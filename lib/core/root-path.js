"use strict";
/*
 * root-path.ts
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
exports.Folder = void 0;
exports.openOrCreateFolder = openOrCreateFolder;
exports.openForAppend = openForAppend;
/**
 * Opening log folders, bookmark folders and the access log as root, when an app
 * may be able to change part of the path.
 *
 * The admin chooses these paths, but they are often inside a folder that the
 * apps' account can write to, such as /var/log/shiny-server. There, an app can
 * replace a file or a folder with a symlink, and root would follow it.
 *
 * So instead of handing the kernel a whole path, this walks it one name at a
 * time, and follows a symlink only if an app can't have put it there:
 *
 * - only root can change the folder that holds it, or
 * - it belongs to root, and has no other hard link (an app might be able to
 *   hard link one of root's symlinks into its own folder).
 *
 * An app can still move real folders and files around inside a folder it can
 * write to, but that leads nowhere it couldn't already write.
 *
 * A server that isn't root follows every symlink: its apps run as its own
 * account, so they gain nothing.
 *
 * Known limit: if /etc/fuse.conf has user_allow_other (off by default), an app
 * can mount a file system of its own that claims its symlinks belong to root.
 *
 * On Linux every step holds the file or folder it found open, and the next
 * step starts from there, so nothing can be swapped between a check and its
 * use. Elsewhere (macOS, for development) the same checks are made by path,
 * and someone could win a race.
 */
const fs = __importStar(require("fs"));
const fs_promises = __importStar(require("fs/promises"));
const path = __importStar(require("path"));
const util_1 = require("util");
var posix = require("../../build/Release/posix");
const fsOpen = (0, util_1.promisify)(fs.open);
const ON_LINUX = process.platform === "linux";
// Holds a place in the file system, without opening what is there. Linux only;
// Node doesn't export it.
const O_PATH = 0o10000000;
const PROC_SUPER_MAGIC = 0x9fa0;
// The same limit as Linux.
const MAX_SYMLINKS = 40;
// Where the server's own output goes.
const SERVER_OUTPUTS = [
    "/dev/stdout",
    "/dev/stderr",
    "/proc/self/fd/1",
    "/proc/self/fd/2",
];
/** Something found on the way along a path. */
class Entry {
    path;
    stat;
    fd;
    inSafeFolder;
    isOwnDescriptor;
    constructor(
    /** For messages. */
    path, stat, 
    /** The O_PATH descriptor. Linux only. */
    fd, 
    /** Only root can change the folder it was found in. */
    inSafeFolder, 
    /** Found through a link in /proc, so it is one of our own open files. */
    isOwnDescriptor) {
        this.path = path;
        this.stat = stat;
        this.fd = fd;
        this.inSafeFolder = inSafeFolder;
        this.isOwnDescriptor = isOwnDescriptor;
    }
    /** A path that leads to exactly this, whatever happens to its name. */
    get fixedPath() {
        return this.fd === null ? this.path : `/proc/self/fd/${this.fd}`;
    }
    /** Runs `operation` on the path of `name` in this folder. */
    at(name, operation) {
        const usedPath = `${this.fixedPath}/${name}`;
        try {
            return operation(usedPath);
        }
        catch (err) {
            throw nameRealPath(err, usedPath, path.join(this.path, name));
        }
    }
    /** The same for an asynchronous operation. */
    async at_p(name, operation) {
        const usedPath = `${this.fixedPath}/${name}`;
        try {
            return await operation(usedPath);
        }
        catch (err) {
            throw nameRealPath(err, usedPath, path.join(this.path, name));
        }
    }
    close() {
        if (this.fd !== null)
            fs.closeSync(this.fd);
    }
}
/**
 * A folder that stays the same one until it is closed, even if someone
 * replaces it.
 */
class Folder {
    entry;
    constructor(entry) {
        this.entry = entry;
    }
    /**
     * Creates the file `name`, open for appending. Fails with EEXIST if
     * anything has that name, even a symlink.
     */
    createFile(name, mode) {
        return this.entry.at_p(name, (p) => fs_promises.open(p, "ax", mode));
    }
    close() {
        this.entry.close();
    }
}
exports.Folder = Folder;
/**
 * Opens the folder `dir`. If it doesn't exist, but its parent does, creates it
 * with the permissions `mode`, and gives it to `owner`, if there is one. The
 * caller must close it.
 *
 * If it can't be given to `owner`, that is only logged, unless `mustGive` is
 * set. Then the new folder is removed again, and this throws. Otherwise the next
 * call would find a folder that `owner` can't use, and leave it that way.
 *
 * Synchronous, so that another app launching at the same time can't put its
 * log in a new folder before giveFolder has checked that it is empty.
 */
function openOrCreateFolder(dir, owner, mode = 0o755, mustGive = false) {
    const found = walk(dir);
    if ("entry" in found) {
        if (!found.entry.stat.isDirectory()) {
            found.entry.close();
            throw systemError("ENOTDIR", `${dir} is not a folder`);
        }
        return new Folder(found.entry);
    }
    try {
        found.folder.at(found.missing, (p) => fs.mkdirSync(p, mode));
        const entry = openEntry(found.folder, found.missing);
        if (!entry.stat.isDirectory()) {
            entry.close();
            throw systemError("ENOTDIR", `${dir} was replaced while it was created`);
        }
        logger.info(`Created folder ${dir}`);
        try {
            if (owner)
                giveFolder(entry, owner);
        }
        catch (err) {
            logger.error(`Error attempting to change ownership of folder ${dir}: ` +
                err.message);
            if (mustGive) {
                entry.close();
                try {
                    // Only removes an empty folder, and never follows a symlink.
                    found.folder.at(found.missing, (p) => fs.rmdirSync(p));
                }
                catch { }
                throw err;
            }
        }
        return new Folder(entry);
    }
    finally {
        found.folder.close();
    }
}
// Gives the folder we just made to `owner`.
function giveFolder(folder, owner) {
    // Someone who can write to the parent could have moved another folder of
    // root's here in the meantime. An empty one is no loss.
    if (folder.stat.uid !== process.geteuid() ||
        fs.readdirSync(folder.fixedPath).length > 0) {
        throw new Error("it is not the folder that was just created");
    }
    fs.chownSync(folder.fixedPath, owner.uid, owner.gid);
}
/**
 * Opens the file at `filePath` for appending, and creates it if it doesn't
 * exist. Resolves to a descriptor, which the caller must close.
 *
 * /dev/stdout and other devices work too.
 */
async function openForAppend(filePath) {
    const { O_WRONLY, O_APPEND, O_CREAT, O_EXCL, O_NOCTTY } = fs.constants;
    const flags = O_WRONLY | O_APPEND | O_NOCTTY;
    // Someone else may create the file after we found it missing. Then look
    // again, but not forever.
    for (let attempt = 1;; attempt++) {
        const found = walk(filePath);
        if ("entry" in found) {
            try {
                checkAppendable(found.entry, filePath);
                return await openExisting(found.entry, flags);
            }
            finally {
                found.entry.close();
            }
        }
        try {
            return await found.folder.at_p(found.missing, (p) => fsOpen(p, flags | O_CREAT | O_EXCL, 0o666));
        }
        catch (err) {
            if (err.code !== "EEXIST" || attempt >= 5)
                throw err;
        }
        finally {
            found.folder.close();
        }
    }
}
async function openExisting(entry, flags) {
    if (entry.stat.isFIFO()) {
        // Open it for reading too, or this would wait until something else does,
        // and the server would not start until then.
        try {
            return await fsOpen(entry.fixedPath, (flags & ~fs.constants.O_WRONLY) | fs.constants.O_RDWR);
        }
        catch (err) {
            // We may only be allowed to write.
            if (err.code !== "EACCES")
                throw err;
        }
    }
    return fsOpen(entry.fixedPath, flags);
}
function checkAppendable(entry, filePath) {
    const stat = entry.stat;
    // Such as /dev/stdout. It is already open, and may well be a pipe or a
    // terminal that belongs to someone else.
    if (entry.isOwnDescriptor)
        return;
    if (stat.isDirectory())
        throw systemError("EISDIR", `${filePath} is a folder`);
    if (entry.inSafeFolder || !isRoot())
        return;
    if (stat.isFIFO() && !isRoots(stat)) {
        // Once it is full, writing to it would wait for a reader, maybe forever.
        throw systemError("EACCES", `Refused to write to ${filePath}: it is a FIFO that doesn't belong to root`);
    }
    if (stat.isFile() && stat.nlink > 1) {
        // It could be any file of root's that an app hard linked here.
        throw systemError("EACCES", `Refused to write to ${filePath}: the file has more than one hard link`);
    }
}
/** Walks along `target`. The caller must close what it returns. */
function walk(target) {
    if (!path.isAbsolute(target))
        target = `${process.cwd()}/${target}`;
    const names = target.split("/");
    let symlinks = 0;
    let current = openEntry(null, "/");
    try {
        while (names.length > 0) {
            const name = names.shift();
            if (name === "" || name === ".")
                continue;
            let next;
            try {
                next = openEntry(current, name);
            }
            catch (err) {
                const isLast = names.every((n) => n === "" || n === ".");
                if (err.code === "ENOENT" && isLast)
                    return { folder: current, missing: name };
                throw err;
            }
            if (next.stat.isSymbolicLink()) {
                const link = next;
                try {
                    if (++symlinks > MAX_SYMLINKS)
                        throw systemError("ELOOP", `Too many symlinks in ${target}`);
                    const inProc = isInProc(current);
                    const linkTarget = inProc ? null : readLink(link);
                    checkSymlink(link, linkTarget);
                    if (linkTarget !== null) {
                        names.unshift(...linkTarget.split("/"));
                        if (path.isAbsolute(linkTarget)) {
                            const root = openEntry(null, "/");
                            current.close();
                            current = root;
                        }
                        continue;
                    }
                    // What a link in /proc says isn't always a path, as in "pipe:[123]".
                    // Only the kernel can follow it.
                    next = openEntry(current, name, true);
                }
                finally {
                    link.close();
                }
            }
            current.close();
            current = next;
        }
        return { entry: current };
    }
    catch (err) {
        current.close();
        throw err;
    }
}
// Fails unless only root can have put the symlink where it is.
function checkSymlink(link, linkTarget) {
    if (link.inSafeFolder || !isRoot())
        return;
    if (isRoots(link.stat) && link.stat.nlink === 1)
        return;
    // Docker images often have access.log -> /dev/stdout, and a `chown -R` there
    // gives the link to the apps' account. An app gains nothing by making one.
    if (linkTarget !== null && SERVER_OUTPUTS.includes(linkTarget))
        return;
    throw systemError("EACCES", `Refused to follow the symlink ${link.path}: an app could have put it ` +
        "there. Use the path it leads to instead, or make the symlink as root");
}
function isRoot() {
    return process.geteuid() === 0;
}
function isRoots(stat) {
    return stat.uid === 0;
}
function isInProc(folder) {
    return (ON_LINUX && fs.statfsSync(folder.fixedPath).type === PROC_SUPER_MAGIC);
}
// Finds `name` in `folder`. Without a folder, `name` is "/". Doesn't follow a
// symlink unless `follow` is set.
function openEntry(folder, name, follow = false) {
    if (!folder)
        return holdEntry("/", "/", true, false);
    // The write bit of the group also covers ACLs: with one, it says whether
    // anyone in the list can write.
    const isSafe = isRoots(folder.stat) && (folder.stat.mode & 0o022) === 0;
    return folder.at(name, (p) => holdEntry(p, path.join(folder.path, name), isSafe, follow));
}
function holdEntry(usedPath, realPath, inSafeFolder, follow) {
    if (!ON_LINUX)
        return new Entry(realPath, fs.lstatSync(usedPath), null, inSafeFolder, false);
    const { O_DIRECTORY, O_NOFOLLOW } = fs.constants;
    const flags = O_PATH | (follow ? 0 : O_NOFOLLOW);
    let fd;
    try {
        // Ask for a folder first: with O_PATH alone, Linux doesn't mount a folder
        // that is mounted on first use (autofs).
        fd = fs.openSync(usedPath, flags | O_DIRECTORY);
    }
    catch (err) {
        if (err.code !== "ENOTDIR")
            throw err;
        fd = fs.openSync(usedPath, flags);
    }
    try {
        return new Entry(realPath, fs.fstatSync(fd), fd, inSafeFolder, follow);
    }
    catch (err) {
        fs.closeSync(fd);
        throw err;
    }
}
function readLink(link) {
    // By descriptor: by path, it could be another link by now.
    return link.fd === null
        ? fs.readlinkSync(link.path)
        : posix.readlinkFd(link.fd);
}
// Makes a system error name the real path, not one in /proc/self/fd.
function nameRealPath(err, used, realPath) {
    const error = err;
    if (error.path === used) {
        error.path = realPath;
        error.message = error.message.replace(used, () => realPath);
    }
    return error;
}
function systemError(code, message) {
    const err = new Error(message);
    err.code = code;
    return err;
}
