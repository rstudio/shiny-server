"use strict";
/*
 * user-log.ts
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
exports.createUserLog = createUserLog;
exports.deleteUserLog = deleteUserLog;
/**
 * App logs in a user's home directory, ~/ShinyApps/log (`user_dirs` and
 * `user_apps`).
 *
 * The user controls that folder, so root must not create, chown or delete
 * files there by path: a planted symlink could point it at any file on the
 * system. And the app may run as another account (`run_as shiny`), which
 * usually can't write there and shouldn't be able to: every user's apps run
 * as that account, so it could read and delete all of their logs.
 *
 * So the home directory's owner creates and deletes the logs, with the
 * kernel checking that owner's permissions, and Shiny Server writes the
 * app's stderr to it. The app never opens the log.
 *
 * As in read-as-user.ts, only Linux can act as the user. Elsewhere there is
 * a fallback for development, which acts as the server's own user after
 * checking that the user owns the folder. It has races a user could win.
 */
const fs = __importStar(require("fs"));
const fs_promises = __importStar(require("fs/promises"));
const path = __importStar(require("path"));
const util_1 = require("util");
const user_files_1 = require("./user-files");
// The helper process only works on Linux.
const ON_LINUX = process.platform === "linux";
const fsClose = (0, util_1.promisify)(fs.close);
const fsOpen = (0, util_1.promisify)(fs.open);
/**
 * Creates the log file `logFilePath`, and its folder if needed, as `owner`.
 * Resolves to a stream that appends to it, which the caller must end.
 *
 * @param runAsUid The account the app runs as. Older versions gave the log
 *   folder to that account; if it still has it, `owner` gets it back.
 */
async function createUserLog(owner, runAsUid, logFilePath, mode) {
    const logDir = path.dirname(logFilePath);
    try {
        await reclaimLogFolder(owner, runAsUid, logDir);
    }
    catch (err) {
        // Usually the folder needs nothing, and root just isn't allowed to look
        // (as on NFS with root_squash). If the owner really can't write there,
        // creating the log fails below.
        logger.warn(`Could not check who owns the log folder ${logDir}: ` +
            err.message);
    }
    try {
        await (ON_LINUX
            ? user_files_1.userFiles.mkdir(owner, logDir)
            : fallbackMkdir(owner, logDir));
    }
    catch (err) {
        if (err.code !== "EEXIST")
            throw err;
    }
    if (!ON_LINUX) {
        const fd = await fallbackCreate(owner, logFilePath, mode);
        return fs.createWriteStream(logFilePath, { fd });
    }
    const { file, identity } = await user_files_1.userFiles.createLog(owner, logFilePath, mode);
    return fs.createWriteStream(logFilePath, {
        fd: file,
        fs: heldLog(owner, logFilePath, file, identity),
    });
}
// The functions that a WriteStream needs, for a log that the helper process has
// open. If the helper is replaced, this opens the log again, as `owner`.
//
// They never report an error: the stream would then stop reading what the app
// writes, and the app would hang once the pipe is full. The output is dropped
// instead, and the server's log says so once.
function heldLog(owner, logFilePath, file, identity) {
    let warned = false;
    async function write(data) {
        try {
            await user_files_1.userFiles.write(file, data);
        }
        catch (err) {
            if (err.code !== "EBADF")
                throw err;
            // This helper doesn't have it, so nothing was written.
            ({ file } = await user_files_1.userFiles.reopenLog(owner, logFilePath, identity));
            await user_files_1.userFiles.write(file, data);
        }
    }
    return {
        // Not used, but a stream wants it.
        open: fs.open,
        write(_fd, buffer, offset, length, _position, callback) {
            write(buffer.subarray(offset, offset + length))
                .catch((err) => {
                if (warned)
                    return;
                warned = true;
                logger.warn(`Some output of the app is missing from ${logFilePath}: ${err.message}`);
            })
                .then(() => process.nextTick(callback, null, length, buffer));
        },
        close(_fd, callback) {
            // It fails if the helper was replaced since, and then it is closed.
            user_files_1.userFiles
                .close(file)
                .catch(() => { })
                .then(() => process.nextTick(callback, null));
        },
    };
}
/** Deletes the log file `logFilePath` as `owner`. */
async function deleteUserLog(owner, logFilePath) {
    if (ON_LINUX)
        return user_files_1.userFiles.unlink(owner, logFilePath);
    await checkParent(owner, logFilePath);
    return fs_promises.unlink(logFilePath);
}
/**
 * Shiny Server 1.5.25 and older made ~/ShinyApps/log as root and gave it to
 * the run_as account, so with a fixed run_as account the home directory's
 * owner can't write there. Gives such a folder to `owner`. Does nothing to
 * any other folder. Files already in it keep their owner.
 *
 * This is the one place where root changes something in a home directory, so
 * it must be sure what it changes:
 *
 * - `log` must be a real folder, not a symlink, that belongs to the run_as
 *   account.
 * - The folder that holds it must belong to `owner`, wherever the path to it
 *   led. Otherwise ~/ShinyApps could be a symlink to the run_as account's
 *   own files. A user can't move someone else's folder into their own.
 * - Both are checked, and the change is made, on open files, so
 *   swapping the paths in between achieves nothing.
 */
async function reclaimLogFolder(owner, runAsUid, logDir) {
    if (!ON_LINUX || runAsUid === owner.uid)
        return;
    if (await user_files_1.userFiles.reclaimFolder(owner, logDir, runAsUid))
        logger.info(`Gave the log folder ${logDir} to its user, ${owner.name}`);
}
async function checkParent(owner, targetPath) {
    const parent = path.dirname(targetPath);
    if ((await fs_promises.stat(parent)).uid !== owner.uid) {
        const err = new Error(`Refused ${targetPath}: ${parent} is not owned by ${owner.name}`);
        err.code = "EACCES";
        throw err;
    }
}
async function fallbackMkdir(owner, dir) {
    await checkParent(owner, dir);
    await fs_promises.mkdir(dir, 0o755);
    return fs_promises.lchown(dir, owner.uid, owner.gid);
}
async function fallbackCreate(owner, targetPath, mode) {
    await checkParent(owner, targetPath);
    const fd = await fsOpen(targetPath, "ax", 0o600);
    try {
        await (0, util_1.promisify)(fs.fchmod)(fd, mode);
        await (0, util_1.promisify)(fs.fchown)(fd, owner.uid, owner.gid);
        return fd;
    }
    catch (err) {
        await fsClose(fd);
        throw err;
    }
}
