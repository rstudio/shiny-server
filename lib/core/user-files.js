"use strict";
/*
 * user-files.ts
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
exports.userFiles = exports.UserFiles = void 0;
/**
 * File operations with another user's permissions, done by helper processes
 * (user-file-helper.ts). Linux only, and the server must be root.
 *
 * A helper does one thing at a time, so there can be a few of them. Another one
 * starts when all are busy. If one hangs, as on a network drive that is down, it
 * is replaced after a while, and only the request that it was doing fails.
 *
 * A helper keeps the files it opens; there is no way in Node to hand one to
 * another process. Here they are numbers. They are not descriptors of the server,
 * so never pass one to the functions of `fs`. If its helper is gone, using one
 * fails with EBADF, as a number is never used twice.
 */
const child_process_1 = require("child_process");
const fs = __importStar(require("fs"));
function toStats(fields) {
    return Object.assign(Object.create(fs.Stats.prototype), fields);
}
class UserFiles {
    timeout;
    maxHelpers;
    helpers = [];
    // Oldest first.
    waiting = [];
    // Who has which file open.
    files = new Map();
    lastId = 0;
    /**
     * @param timeout In ms, for one request, not counting the time it waits.
     * @param maxHelpers As many as Node has threads for the files of the server.
     */
    constructor(timeout = 10 * 1000, maxHelpers = 4) {
        this.timeout = timeout;
        this.maxHelpers = maxHelpers;
    }
    /** Opens anything for reading, even a folder: check the `stat`. */
    open(user, path) {
        return this.hold({ op: "open", user, path });
    }
    /** Like fs.stat: they need not be able to read the file itself. */
    async stat(user, path) {
        return toStats(await this.request({ op: "stat", user, path }));
    }
    list(user, path) {
        return this.request({ op: "list", user, path });
    }
    /** Fails with EEXIST if anything has that name, even a symlink. */
    createLog(user, path, mode) {
        return this.hold({ op: "createLog", user, path, mode });
    }
    /** Fails with ESTALE if `path` isn't the file with this identity any more. */
    reopenLog(user, path, identity) {
        return this.hold({ op: "reopenLog", user, path, identity });
    }
    mkdir(user, path) {
        return this.request({ op: "mkdir", user, path });
    }
    /**
     * Gives the folder `path` to `user`, if it is a real folder of the account
     * `from`, inside a folder of `user`'s. Resolves to whether it did.
     */
    reclaimFolder(user, path, from) {
        return this.request({ op: "reclaimFolder", user, path, from });
    }
    unlink(user, path) {
        return this.request({ op: "unlink", user, path });
    }
    /**
     * Reads up to `length` bytes, or fewer. None means the end of the file.
     * @param position null to go on after the last read.
     */
    read(file, length, position) {
        return this.request({ op: "read", file, length, position });
    }
    write(file, data) {
        return this.request({ op: "write", file, data });
    }
    close(file) {
        return this.request({ op: "close", file });
    }
    /** Stops the helpers. The next request starts one again. */
    stop() {
        const stopped = systemError("EIO", "the helper was stopped");
        for (const job of this.waiting.splice(0))
            job.reject(stopped);
        for (const helper of [...this.helpers])
            this.drop(helper, stopped);
    }
    async hold(request) {
        const id = ++this.lastId;
        const { stat, identity } = await this.request(request, id);
        return { file: id, stat: toStats(stat), identity };
    }
    request(request, id = ++this.lastId) {
        return new Promise((resolve, reject) => {
            let helper;
            if ("file" in request) {
                helper = this.files.get(request.file);
                if (!helper)
                    return reject(notOpen());
                if (request.op === "close")
                    this.files.delete(request.file);
            }
            this.waiting.push({ id, request, helper, resolve, reject });
            this.assign();
        });
    }
    // Gives waiting requests to helpers that have nothing to do.
    assign() {
        for (let i = 0; i < this.waiting.length;) {
            const job = this.waiting[i];
            const helper = job.helper ??
                this.helpers.find((h) => !h.current) ??
                (this.helpers.length < this.maxHelpers ? this.start() : undefined);
            if (!helper || helper.current) {
                i++;
                continue;
            }
            this.waiting.splice(i, 1);
            this.run(helper, job);
        }
    }
    run(helper, job) {
        const { id, request } = job;
        helper.current = job;
        helper.timer = setTimeout(() => {
            const target = "path" in request ? ` ${request.path}` : "";
            const message = `no answer to ${request.op}${target} in ${this.timeout} ms`;
            logger.error(`Replacing a file helper: ${message}`);
            this.drop(helper, systemError("EIO", message));
        }, this.timeout);
        // If it isn't connected, it is gone or never started, and "exit" or "error"
        // follows.
        if (helper.process.connected)
            helper.process.send({ id, ...request }, () => { });
    }
    // Gives up on a helper, what it is doing, and the files it has open.
    drop(helper, reason) {
        const index = this.helpers.indexOf(helper);
        if (index === -1)
            return;
        this.helpers.splice(index, 1);
        clearTimeout(helper.timer);
        // Not SIGTERM, which it ignores.
        helper.process.kill("SIGKILL");
        for (const [file, owner] of this.files)
            if (owner === helper)
                this.files.delete(file);
        for (const job of this.waiting.filter((job) => job.helper === helper)) {
            this.waiting.splice(this.waiting.indexOf(job), 1);
            job.reject(notOpen());
        }
        helper.current?.reject(reason);
        this.assign();
    }
    start() {
        const child = (0, child_process_1.fork)(require.resolve("./user-file-helper"), [], {
            cwd: "/",
            // Nothing from the server's environment, such as NODE_OPTIONS.
            env: {},
            execArgv: [],
            serialization: "advanced",
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        const helper = { process: child, current: null };
        this.helpers.push(helper);
        child.on("message", ({ id, value, error }) => {
            const job = helper.current;
            if (job?.id !== id)
                return;
            helper.current = null;
            clearTimeout(helper.timer);
            if (error) {
                job.reject(Object.assign(new Error(error.message), { code: error.code }));
            }
            else {
                if (HOLDS_FILE.includes(job.request.op))
                    this.files.set(id, helper);
                job.resolve(value);
            }
            this.assign();
        });
        child.on("exit", (code, signal) => this.drop(helper, systemError("EIO", `the file helper stopped (${signal ?? code})`)));
        child.on("error", (err) => this.drop(helper, err));
        // An idle helper doesn't keep the server running. The timer does while there
        // is something to wait for. (No channel if it could not be started.)
        child.unref();
        child.channel?.unref();
        return helper;
    }
}
exports.UserFiles = UserFiles;
const HOLDS_FILE = ["open", "createLog", "reopenLog"];
function notOpen() {
    return systemError("EBADF", "the file is not open");
}
function systemError(code, message) {
    return Object.assign(new Error(`${code}: ${message}`), { code });
}
/** The server needs only this one. */
exports.userFiles = new UserFiles();
