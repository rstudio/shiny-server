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
Object.defineProperty(exports, "__esModule", { value: true });
exports.UserFiles = void 0;
/**
 * File operations with another user's permissions, done by a helper process
 * (user-file-helper.ts). Linux only, and the server must be root.
 *
 * The helper keeps the files it opens; there is no way in Node to hand one to
 * another process. Here they are numbers, which are no good once the helper has
 * stopped.
 */
const child_process_1 = require("child_process");
class UserFiles {
    timeout;
    helper = null;
    pending = new Map();
    lastId = 0;
    /**
     * @param timeout In ms. The helper does one thing at a time, so when a network
     *   drive hangs, everyone waits. After this long it is replaced.
     */
    constructor(timeout = 10 * 1000) {
        this.timeout = timeout;
    }
    open(user, path) {
        return this.request({ op: "open", user, path });
    }
    /** Fails with EEXIST if anything has that name, even a symlink. */
    createLog(user, path, mode) {
        return this.request({ op: "createLog", user, path, mode });
    }
    unlink(user, path) {
        return this.request({ op: "unlink", user, path });
    }
    /** Resolves to fewer bytes at the end of the file, and to none after it. */
    read(file, length, position) {
        return this.request({ op: "read", file, length, position });
    }
    write(file, data) {
        return this.request({ op: "write", file, data });
    }
    close(file) {
        return this.request({ op: "close", file });
    }
    /** Stops the helper. The next request starts another. */
    stop(reason = "the helper was stopped") {
        const helper = this.helper;
        this.helper = null;
        // Not SIGTERM, which it ignores.
        helper?.kill("SIGKILL");
        for (const { reject, timer } of this.pending.values()) {
            clearTimeout(timer);
            reject(Object.assign(new Error(`EIO: ${reason}`), { code: "EIO" }));
        }
        this.pending.clear();
    }
    request(request) {
        return new Promise((resolve, reject) => {
            const helper = (this.helper ??= this.start());
            const id = ++this.lastId;
            const timer = setTimeout(() => this.stop(`no answer within ${this.timeout} ms`), this.timeout);
            this.pending.set(id, { resolve, reject, timer });
            // If this fails, the helper is gone, and "exit" or "error" follows.
            helper.send({ id, ...request }, () => { });
        });
    }
    start() {
        const helper = (0, child_process_1.fork)(require.resolve("./user-file-helper"), [], {
            cwd: "/",
            // Nothing from the server's environment, such as NODE_OPTIONS.
            env: {},
            execArgv: [],
            serialization: "advanced",
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        helper.on("message", ({ id, value, error }) => {
            const pending = this.pending.get(id);
            if (!pending)
                return;
            this.pending.delete(id);
            clearTimeout(pending.timer);
            if (error) {
                const err = new Error(error.message);
                pending.reject(Object.assign(err, { code: error.code }));
            }
            else {
                pending.resolve(value);
            }
        });
        const gone = (reason) => {
            if (this.helper === helper)
                this.stop(reason);
        };
        helper.on("exit", (code, signal) => gone(`the helper stopped (${signal ?? code})`));
        helper.on("error", (err) => gone(err.message));
        // An idle helper doesn't keep the server running. The timers do while there
        // is something to wait for.
        helper.unref();
        helper.channel.unref();
        return helper;
    }
}
exports.UserFiles = UserFiles;
