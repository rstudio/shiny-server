"use strict";
/*
 * user-file-helper.ts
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
/**
 * A process of its own that does file operations with another user's
 * permissions. user-files.ts starts it and talks to it. Linux only.
 *
 * Node can change its user and groups, but only for the whole process, so the
 * server can't do that in the middle of other requests. This process can, on one
 * condition: everything between the switch and the switch back is synchronous,
 * and nothing here ever starts an asynchronous file operation. So there is never
 * anything else running that could get the wrong permissions.
 *
 * Only the effective ids change. The real user stays root, so the user can't
 * send this process signals or trace it, and it can switch back.
 */
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const { O_RDONLY, O_WRONLY, O_APPEND, O_CREAT, O_EXCL } = fs.constants;
const { O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_NOCTTY } = fs.constants;
// Node doesn't export it.
const O_PATH = 0o10000000;
const PROC_SUPER_MAGIC = 0x9fa0;
const MAX_READ = 1024 * 1024;
// Files the server has open, by the number it knows them by.
const files = new Map();
const own = {
    uid: process.geteuid(),
    gid: process.getegid(),
    groups: process.getgroups(),
};
function switchTo(to) {
    process.setgroups(Array.from(to.groups));
    process.setegid(to.gid);
    process.seteuid(to.uid);
}
// Node adds the effective group to what getgroups returns.
function hasGroupsOf(user) {
    const wanted = new Set([...user.groups, user.gid]);
    const actual = new Set(process.getgroups());
    return actual.size === wanted.size && [...actual].every((g) => wanted.has(g));
}
// Fails unless the kernel now checks permissions as for `user`.
function checkSwitched(user) {
    // Leaving uid 0 normally takes away root's powers, but not if the server was
    // started with the no_setuid_fixup securebit.
    const powers = /^CapEff:\s*0+$/m;
    if (process.geteuid() !== user.uid ||
        process.getegid() !== user.gid ||
        !hasGroupsOf(user) ||
        (user.uid !== 0 &&
            !powers.test(fs.readFileSync("/proc/self/status", "latin1")))) {
        throw systemError("EPERM", "Could not switch to the user");
    }
}
function asUser(user, operation) {
    try {
        switchTo(user);
        checkSwitched(user);
        return operation();
    }
    finally {
        try {
            // The user first: only root may change the groups.
            process.seteuid(own.uid);
            process.setegid(own.gid);
            if (own.uid === 0)
                process.setgroups(own.groups);
        }
        catch (err) {
            // Don't do anything more as the wrong user. The server starts another.
            console.error(`user-file-helper can't switch back: ${err}`);
            process.exit(1);
        }
    }
}
function systemError(code, message) {
    return Object.assign(new Error(`${code}: ${message}`), { code });
}
function sameFile(a, b) {
    const [x, y] = [a, b].map((fd) => fs.fstatSync(fd, { bigint: true }));
    return x.dev === y.dev && x.ino === y.ino;
}
// Like open(target, O_PATH), but fails if any part of it is a symlink.
// `target` is absolute. A Buffer, as a name needn't be valid UTF-8.
function openWithoutSymlinks(target) {
    let dir = fs.openSync("/", O_PATH | O_DIRECTORY);
    const names = target.toString("latin1").split("/").filter(Boolean);
    names.forEach((name, i) => {
        const isLast = i === names.length - 1;
        const step = Buffer.from(`/proc/self/fd/${dir}/${name}`, "latin1");
        try {
            const flags = O_PATH | O_NOFOLLOW | (isLast ? 0 : O_DIRECTORY);
            const next = fs.openSync(step, flags);
            fs.closeSync(dir);
            dir = next;
        }
        catch (err) {
            fs.closeSync(dir);
            throw err;
        }
    });
    return dir;
}
// Like open(), but fails with EACCES unless the user could also reach the file
// by its real path, and for anything in /proc. A process may always use its own
// /proc/self, so a symlink there would lead to files that this one has open,
// whatever the permissions of the folders above them.
function openVerified(target, flags) {
    const fd = fs.openSync(target, flags);
    try {
        const link = `/proc/self/fd/${fd}`;
        const realPath = fs.readlinkSync(link, { encoding: "buffer" });
        if (realPath[0] !== "/".charCodeAt(0) ||
            fs.statfsSync(link).type === PROC_SUPER_MAGIC) {
            throw systemError("EACCES", "not a file that has a path");
        }
        const reached = openWithoutSymlinks(realPath);
        try {
            if (!sameFile(fd, reached))
                throw systemError("EACCES", "it was replaced");
        }
        finally {
            fs.closeSync(reached);
        }
        return fd;
    }
    catch (err) {
        fs.closeSync(fd);
        const { code, message } = err;
        // Not a refusal, but trouble the admin should hear about.
        if (["EMFILE", "ENFILE", "ENOMEM"].includes(code))
            throw err;
        throw systemError("EACCES", `Refused to open ${target}: ${message}`);
    }
}
// Runs `operation` on the path of `target`, inside its verified folder.
function inFolder(target, operation) {
    const folder = openVerified(path.dirname(target), O_PATH | O_DIRECTORY);
    const usedPath = `/proc/self/fd/${folder}/${path.basename(target)}`;
    try {
        return operation(usedPath);
    }
    catch (err) {
        const error = err;
        error.message = error.message.replace(usedPath, () => target);
        throw error;
    }
    finally {
        fs.closeSync(folder);
    }
}
// Holds on to an open file, under the number the server gave it.
function keep(file, fd) {
    const { dev, ino } = fs.fstatSync(fd, { bigint: true });
    files.set(file, fd);
    // Its dates don't survive the trip, but it has them as numbers, too.
    return { stat: { ...fs.fstatSync(fd) }, identity: `${dev}:${ino}` };
}
// Shiny Server 1.5.25 and older gave the log folder to the run_as account. See
// reclaimLogFolder in user-log.ts, which this is the root part of.
function reclaimFolder(user, dir, from) {
    const parent = asUser(user, () => openVerified(path.dirname(dir), O_RDONLY | O_DIRECTORY));
    try {
        if (fs.fstatSync(parent).uid !== user.uid)
            return false;
        let folder;
        try {
            folder = fs.openSync(`/proc/self/fd/${parent}/${path.basename(dir)}`, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        }
        catch (err) {
            // Not there yet, or not a real folder.
            const { code } = err;
            if (["ENOENT", "ENOTDIR", "ELOOP"].includes(code))
                return false;
            throw err;
        }
        try {
            if (fs.fstatSync(folder).uid !== from)
                return false;
            fs.fchownSync(folder, user.uid, user.gid);
            return true;
        }
        finally {
            fs.closeSync(folder);
        }
    }
    finally {
        fs.closeSync(parent);
    }
}
function list(dir) {
    const fd = openVerified(dir, O_RDONLY | O_DIRECTORY);
    try {
        // Node can't read a folder from a descriptor, but this path names exactly
        // the one it has open.
        const entries = fs.readdirSync(`/proc/self/fd/${fd}`, {
            withFileTypes: true,
        });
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
        fs.closeSync(fd);
    }
}
function descriptor(file) {
    const fd = files.get(file);
    if (fd === undefined)
        throw systemError("EBADF", "the file is not open");
    return fd;
}
function handle(request, id) {
    switch (request.op) {
        case "open":
            // O_NONBLOCK: don't wait for someone to write to a FIFO.
            return keep(id, asUser(request.user, () => openVerified(request.path, O_RDONLY | O_NONBLOCK | O_NOCTTY)));
        case "stat":
            return asUser(request.user, () => {
                // O_PATH: they must be able to reach the file, not to read it.
                const fd = openVerified(request.path, O_PATH);
                try {
                    return { ...fs.fstatSync(fd) };
                }
                finally {
                    fs.closeSync(fd);
                }
            });
        case "list":
            return asUser(request.user, () => list(request.path));
        case "createLog":
            return keep(id, asUser(request.user, () => inFolder(request.path, (p) => {
                const flags = O_WRONLY | O_APPEND | O_CREAT | O_EXCL | O_NOCTTY;
                const fd = fs.openSync(p, flags, 0o600);
                try {
                    // As the user: on NFS with root_squash, root may not.
                    fs.fchmodSync(fd, request.mode);
                    return fd;
                }
                catch (err) {
                    fs.closeSync(fd);
                    throw err;
                }
            })));
        case "reopenLog": {
            const flags = O_WRONLY | O_APPEND | O_NOFOLLOW | O_NONBLOCK | O_NOCTTY;
            const fd = asUser(request.user, () => inFolder(request.path, (p) => fs.openSync(p, flags)));
            const held = keep(id, fd);
            if (held.identity !== request.identity) {
                files.delete(id);
                fs.closeSync(fd);
                throw systemError("ESTALE", `${request.path} is another file now`);
            }
            return held;
        }
        case "mkdir":
            return asUser(request.user, () => inFolder(request.path, (p) => fs.mkdirSync(p, 0o755)));
        case "unlink":
            return asUser(request.user, () => inFolder(request.path, (p) => fs.unlinkSync(p)));
        case "reclaimFolder":
            return reclaimFolder(request.user, request.path, request.from);
        // The kernel checked these files when they were opened.
        case "read": {
            const buffer = Buffer.allocUnsafeSlow(Math.min(request.length, MAX_READ));
            const fd = descriptor(request.file);
            const count = fs.readSync(fd, buffer, 0, buffer.length, request.position);
            return buffer.subarray(0, count);
        }
        case "write":
            return fs.writeFileSync(descriptor(request.file), request.data);
        case "close":
            fs.closeSync(descriptor(request.file));
            files.delete(request.file);
            return undefined;
    }
}
process.on("message", (request) => {
    const reply = { id: request.id };
    try {
        reply.value = handle(request, request.id);
    }
    catch (err) {
        const { code, message } = err;
        reply.error = { code, message };
    }
    process.send(reply);
});
// Stop when the server does, and not before: it may still need to write logs.
process.on("disconnect", () => process.exit());
process.on("SIGINT", () => { });
process.on("SIGTERM", () => { });
