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

import { ChildProcess, fork } from "child_process";
import * as fs from "fs";

export interface Identity {
  uid: number;
  gid: number;
  /** All of the user's groups. */
  groups: ReadonlyArray<number>;
}

export type Request =
  | { op: "open"; user: Identity; path: string }
  | { op: "stat"; user: Identity; path: string }
  | { op: "list"; user: Identity; path: string }
  | { op: "createLog"; user: Identity; path: string; mode: number }
  | { op: "reopenLog"; user: Identity; path: string; identity: string }
  | { op: "mkdir"; user: Identity; path: string }
  | { op: "unlink"; user: Identity; path: string }
  | { op: "reclaimFolder"; user: Identity; path: string; from: number }
  | { op: "read"; file: number; length: number; position: number | null }
  | { op: "write"; file: number; data: Uint8Array }
  | { op: "close"; file: number };

export interface Reply {
  id: number;
  value?: unknown;
  error?: { code?: string; message: string };
}

/** What the helper says about a file it holds open. */
export interface HeldFile {
  stat: object;
  /** Tells whether two open files are the same one. */
  identity: string;
}

export interface UserFile {
  file: number;
  stat: fs.Stats;
  identity: string;
}

export interface ListedEntry {
  name: string;
  /** Of the entry itself: a symlink is not followed. */
  type: "file" | "directory" | "symlink" | "other";
}

interface Job {
  id: number;
  request: Request;
  /** The only one that can do it, because it has the file open. */
  helper?: Helper;
  resolve(value: any): void;
  reject(err: Error): void;
}

interface Helper {
  process: ChildProcess;
  current: Job | null;
  timer?: NodeJS.Timeout;
}

function toStats(fields: object): fs.Stats {
  return Object.assign(Object.create(fs.Stats.prototype), fields);
}

export class UserFiles {
  private readonly helpers: Helper[] = [];
  // Oldest first.
  private readonly waiting: Job[] = [];
  // Who has which file open.
  private readonly files = new Map<number, Helper>();
  private lastId = 0;

  /**
   * @param timeout In ms, for one request, not counting the time it waits.
   * @param maxHelpers As many as Node has threads for the files of the server.
   */
  constructor(
    private readonly timeout = 10 * 1000,
    private readonly maxHelpers = 4
  ) {}

  /** Opens anything for reading, even a folder: check the `stat`. */
  open(user: Identity, path: string): Promise<UserFile> {
    return this.hold({ op: "open", user, path });
  }

  /** Like fs.stat: they need not be able to read the file itself. */
  async stat(user: Identity, path: string): Promise<fs.Stats> {
    return toStats(await this.request({ op: "stat", user, path }));
  }

  list(user: Identity, path: string): Promise<ListedEntry[]> {
    return this.request({ op: "list", user, path });
  }

  /** Fails with EEXIST if anything has that name, even a symlink. */
  createLog(user: Identity, path: string, mode: number): Promise<UserFile> {
    return this.hold({ op: "createLog", user, path, mode });
  }

  /** Fails with ESTALE if `path` isn't the file with this identity any more. */
  reopenLog(user: Identity, path: string, identity: string): Promise<UserFile> {
    return this.hold({ op: "reopenLog", user, path, identity });
  }

  mkdir(user: Identity, path: string): Promise<void> {
    return this.request({ op: "mkdir", user, path });
  }

  /**
   * Gives the folder `path` to `user`, if it is a real folder of the account
   * `from`, inside a folder of `user`'s. Resolves to whether it did.
   */
  reclaimFolder(user: Identity, path: string, from: number): Promise<boolean> {
    return this.request({ op: "reclaimFolder", user, path, from });
  }

  unlink(user: Identity, path: string): Promise<void> {
    return this.request({ op: "unlink", user, path });
  }

  /**
   * Reads up to `length` bytes, or fewer. None means the end of the file.
   * @param position null to go on after the last read.
   */
  read(
    file: number,
    length: number,
    position: number | null
  ): Promise<Uint8Array> {
    return this.request({ op: "read", file, length, position });
  }

  write(file: number, data: Uint8Array): Promise<void> {
    return this.request({ op: "write", file, data });
  }

  close(file: number): Promise<void> {
    return this.request({ op: "close", file });
  }

  /** Stops the helpers. The next request starts one again. */
  stop(): void {
    const stopped = systemError("EIO", "the helper was stopped");
    for (const job of this.waiting.splice(0)) job.reject(stopped);
    for (const helper of [...this.helpers]) this.drop(helper, stopped);
  }

  private async hold(request: Request): Promise<UserFile> {
    const id = ++this.lastId;
    const { stat, identity }: HeldFile = await this.request(request, id);
    return { file: id, stat: toStats(stat), identity };
  }

  private request(request: Request, id = ++this.lastId): Promise<any> {
    return new Promise((resolve, reject) => {
      let helper: Helper | undefined;
      if ("file" in request) {
        helper = this.files.get(request.file);
        if (!helper) return reject(notOpen());
        if (request.op === "close") this.files.delete(request.file);
      }
      this.waiting.push({ id, request, helper, resolve, reject });
      this.assign();
    });
  }

  // Gives waiting requests to helpers that have nothing to do.
  private assign(): void {
    for (let i = 0; i < this.waiting.length; ) {
      const job = this.waiting[i];
      const helper =
        job.helper ??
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

  private run(helper: Helper, job: Job): void {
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
      helper.process.send({ id, ...request }, () => {});
  }

  // Gives up on a helper, what it is doing, and the files it has open.
  private drop(helper: Helper, reason: Error): void {
    const index = this.helpers.indexOf(helper);
    if (index === -1) return;
    this.helpers.splice(index, 1);
    clearTimeout(helper.timer);
    // Not SIGTERM, which it ignores.
    helper.process.kill("SIGKILL");
    for (const [file, owner] of this.files)
      if (owner === helper) this.files.delete(file);
    for (const job of this.waiting.filter((job) => job.helper === helper)) {
      this.waiting.splice(this.waiting.indexOf(job), 1);
      job.reject(notOpen());
    }
    helper.current?.reject(reason);
    this.assign();
  }

  private start(): Helper {
    const child = fork(require.resolve("./user-file-helper"), [], {
      cwd: "/",
      // Nothing from the server's environment, such as NODE_OPTIONS.
      env: {},
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const helper: Helper = { process: child, current: null };
    this.helpers.push(helper);
    child.on("message", ({ id, value, error }: Reply) => {
      const job = helper.current;
      if (job?.id !== id) return;
      helper.current = null;
      clearTimeout(helper.timer);
      if (error) {
        job.reject(Object.assign(new Error(error.message), { code: error.code }));
      } else {
        if (HOLDS_FILE.includes(job.request.op)) this.files.set(id, helper);
        job.resolve(value);
      }
      this.assign();
    });
    child.on("exit", (code, signal) =>
      this.drop(
        helper,
        systemError("EIO", `the file helper stopped (${signal ?? code})`)
      )
    );
    child.on("error", (err) => this.drop(helper, err));
    // An idle helper doesn't keep the server running. The timer does while there
    // is something to wait for. (No channel if it could not be started.)
    child.unref();
    child.channel?.unref();
    return helper;
  }
}

const HOLDS_FILE = ["open", "createLog", "reopenLog"];

function notOpen(): Error {
  return systemError("EBADF", "the file is not open");
}

function systemError(code: string, message: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: ${message}`), { code });
}

/** The server needs only this one. */
export const userFiles = new UserFiles();
