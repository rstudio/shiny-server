"use strict";
/*
 * app-worker.js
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
exports.launchWorker_p = launchWorker_p;
/**
 * An AppWorker is responsible for:
 *
 * - Launching a Shiny application with the proper user/group permissions
 * - Ensuring that stderr is written to the specified path
 * - Returning a promise that resolves when the worker process exits
 */
const child_process = __importStar(require("child_process"));
const fs = __importStar(require("fs"));
const fs_promises = __importStar(require("fs/promises"));
var path = require("path");
var bash = require("bash");
const Q = require("q");
const split = require("split");
var map = require("../core/map");
var paths = require("../core/paths");
var permissions = require("../core/permissions");
const read_as_user_1 = require("../core/read-as-user");
const user_log_1 = require("../core/user-log");
const root_path_1 = require("../core/root-path");
const python = __importStar(require("../core/python"));
var rprog = process.env.R || "R";
const shinyScriptPath = paths.projectFile("R/SockJSAdapter.R");
const pythonScriptPath = paths.projectFile("python/SockJSAdapter.py");
const STDERR_PASSTHROUGH = !!process.env["SHINY_LOG_STDERR"];
async function exists(path) {
    try {
        await fs_promises.access(path);
        return true;
    }
    catch (ex) {
        return false;
    }
}
/**
 * Begins launching the worker; returns a promise that resolves when
 * the worker is constructed (doesn't necessarily mean the process has
 * actually begun running though).
 *
 * @param {AppSpec} appSpec - Contains the basic details about the app to
 *   launch
 * @param pw - the user info, a result of `userDb.lookupUser_p()`
 * @param {Endpoint} endpoint - The endpoint that the Shiny app should
 *   listen on.
 * @param {String} logFilePath - The file path to write stderr to.
 */
function launchWorker_p(appSpec, pw, endpoint, logFilePath, workerId) {
    if (!pw)
        return Q.reject(new Error("User " + appSpec.runAs + " does not exist"));
    if (!pw.home)
        return Q.reject(new Error("User " + appSpec.runAs + " does not have a home directory"));
    if (!appSpec.appDir)
        return Q.reject(new Error("No app directory specified"));
    return Q.resolve(exists(appSpec.appDir)).then(async function (exists) {
        // TODO: does this need to be as user?
        if (!exists) {
            var err = new Error("App dir " + appSpec.appDir + " does not exist");
            err.code = "ENOTFOUND";
            throw err;
        }
        let logStream;
        if (appSpec.settings.readFilesAs) {
            // In a home directory. This also returns a WriteStream.
            logStream = await createHomeLogFile(pw, appSpec, appSpec.settings.readFilesAs, logFilePath);
        }
        else if (!appSpec.settings.logAsUser) {
            logStream = await createLogFile(pw, appSpec, logFilePath);
            // logStream is now a WriteStream; it is the responsibility of the
            // AppWorker to close it, either on failure in the constructor or
            // (if construction succeeds) when the worker process exits.
        }
        else {
            logStream = await createLogFileAsUser(pw, appSpec, logFilePath);
        }
        var worker = await createAppWorker(appSpec, endpoint, logStream, workerId, pw);
        return worker;
    });
}
/**
 * Creates the log file of an app in `owner`'s home directory. The log is
 * `owner`'s, whichever account the app runs as; see lib/core/user-log.ts.
 *
 * If it can't be created, the app runs without a log and the server's log
 * says why. The folder is the user's to break, and a user's app going down
 * would be a worse result than a missing log.
 */
async function createHomeLogFile(pw, appSpec, owner, logFilePath) {
    try {
        const user = (0, read_as_user_1.lookupFileUser)(owner);
        if (!user)
            throw new Error(`No such user: ${owner}`);
        const mode = parseInt(appSpec.settings.appDefaults.logFileMode, 8);
        const fd = await (0, user_log_1.createUserLog)(user, pw.uid, logFilePath, mode);
        return warnOnWriteError(fs.createWriteStream(logFilePath, { fd }));
    }
    catch (ex) {
        logger.error(`Running ${appSpec.appDir} without a log file, because ${logFilePath} ` +
            `could not be created as user ${owner}: ${ex.message}. Check that ` +
            `${owner} can write to ${path.dirname(logFilePath)}.`);
        return warnOnWriteError(fs.createWriteStream("/dev/null"));
    }
}
async function createLogFileAsUser(pw, appSpec, logFilePath) {
    logger.trace(`Creating ${logFilePath} as user`);
    return new Promise((resolve, reject) => {
        let mode = appSpec.settings.appDefaults.logFileMode;
        // Create the log file (and directory if needed)
        var child = child_process.spawn(paths.projectFile("scripts/create-log.sh"), [logFilePath, mode], { uid: pw.uid, gid: pw.gid, stdio: ["ignore", "ignore", "pipe"] });
        let failed = false;
        function fail(reason) {
            // A failed start can emit both "error" and "close".
            if (failed)
                return;
            failed = true;
            var err = new Error(`Could not create the log file ${logFilePath} as user ` +
                `${appSpec.runAs}: ${reason}`);
            logger.error(err.message);
            reject(err);
        }
        // The script couldn't be started at all. Without a listener, this would
        // be an uncaught exception, which shuts the server down.
        child.on("error", (err) => fail(err.message));
        // Keep the script's complaint (such as "Permission denied") for the
        // error message.
        var stderr = "";
        // (There is no stderr if the server is out of descriptors.)
        child.stderr?.on("data", function (chunk) {
            if (stderr.length < 4096)
                stderr += chunk.toString();
        });
        child.on("close", function (code) {
            if (code != 0) {
                fail(stderr.trim() || `exit code ${code}`);
            }
            else {
                resolve(logFilePath);
            }
        });
    });
}
/**
 * Creates the log file of an app in `log_dir`, as the server's own user
 * (usually root), and gives it to the account the app runs as.
 *
 * That account can often write to the folder: the packages give it
 * /var/log/shiny-server. So any app could plant a link where a log is about
 * to be created, and get whatever file root opens, chowns and chmods through
 * it. The file must therefore be new (which also refuses a symlink), and
 * everything after that happens on the open file.
 *
 * If the account can write to a parent of log_dir, it could also replace the
 * folder with a symlink. openOrCreateFolder refuses that, and the log is
 * created in the folder it opened. See lib/core/root-path.ts.
 */
async function createLogFile(pw, appSpec, logFilePath) {
    if (logFilePath === "/dev/null") {
        // There is no log_dir. This is the system's device, so leave its owner
        // and permissions alone.
        return warnOnWriteError(fs.createWriteStream(logFilePath));
    }
    logger.trace(`Creating ${logFilePath}`);
    let mode = appSpec.settings.appDefaults.logFileMode;
    const folder = (0, root_path_1.openOrCreateFolder)(path.dirname(logFilePath), pw);
    let fileHandle;
    try {
        fileHandle = await folder.createFile(path.basename(logFilePath), mode);
    }
    finally {
        folder.close();
    }
    try {
        await fileHandle.chown(pw.uid, pw.gid);
    }
    catch (ex) {
        logger.error(`Error attempting to change ownership of log file at ${logFilePath}: ${ex.message}. ` +
            "Error pages will not show an excerpt of this log. If the app's " +
            "account can write to the folder, consider log_as_user.");
    }
    try {
        await fileHandle.chmod(mode);
    }
    catch (ex) {
        logger.error(`Error attempting to change permissions on log file at ${logFilePath}: ${ex.message}`);
    }
    // We got a file descriptor and have chowned the file which is great, but
    // we actually want a writeStream for this file so we can handle async
    // writes more cleanly.
    return warnOnWriteError(fileHandle.createWriteStream());
}
// If we have problems writing to writeStream, report it at most once.
function warnOnWriteError(writeStream) {
    var warned = false;
    writeStream.on("error", function (err) {
        if (!warned) {
            warned = true;
            logger.warn("Error writing to log stream: ", err);
        }
    });
    return writeStream;
}
/**
 * Creates the top-level (system) bookmark state directory, then the user's
 * bookmark state directory, owned by `pw`.
 */
async function createBookmarkStateDirectory(bookmarkStateDir, username, pw) {
    if (bookmarkStateDir === null || bookmarkStateDir === "") {
        return;
    }
    async function createDir(dir, mode, owner, label) {
        if (label) {
            label = label + " ";
        }
        else {
            label = "";
        }
        try {
            await fs_promises.mkdir(dir, mode);
        }
        catch (ex) {
            if (ex.code === "EEXIST") {
                // We couldn't create it because it already existed--that's fine.
                try {
                    const stat = await fs_promises.stat(dir);
                    if (!stat.isDirectory()) {
                        logger.error(`${label}bookmark state directory existed, was a file: ${dir}`);
                    }
                }
                catch { }
                return;
            }
            logger.error(`Failed to create ${label}bookmark state directory: ${dir}`);
            throw ex;
        }
        logger.info(`created ${label}bookmark state directory: ${dir}`);
        if (owner) {
            try {
                await fs_promises.chown(dir, owner.uid, owner.gid);
            }
            catch (ex) {
                logger.error(`Failed to set owner of ${label}bookmark state directory: ${dir}`);
                // Don't leave the directory behind with the wrong owner: later
                // launches would see EEXIST and never retry the chown, leaving it
                // permanently inaccessible to the user.
                await fs_promises.rmdir(dir).catch(() => { });
                throw ex;
            }
        }
    }
    var userBookmarkStateDir = path.join(bookmarkStateDir, username);
    await createDir(bookmarkStateDir, "711");
    await createDir(userBookmarkStateDir, "700", pw, "user");
}
async function createAppWorker(appSpec, endpoint, logStream, workerId, pw) {
    const home = pw.home;
    // Spawn worker process via su, to ensure proper setgid, initgroups, setuid,
    // etc. are called correctly.
    //
    // We use stdin to tell SockJSAdapter what app dir, port, etc. to use, so
    // that non-root users on the system can't use ps to discover what apps are
    // available and on what ports.
    logger.trace("Starting worker");
    // Any failure from here on must close logStream; see the catch below.
    try {
        // Run R
        var executable, args;
        var switchUser = appSpec.runAs !== null && permissions.getProcessUser() !== appSpec.runAs;
        if (typeof appSpec.runAs === "object") {
            throw new Error("Assertion error: appSpec.runAs should be a string or null at this point");
        }
        if (!switchUser && permissions.isSuperuser())
            throw new Error("Aborting attempt to launch worker process as root");
        // The file where worker should send stderr, or empty if it should leave it alone.
        var logFile = "";
        if (typeof logStream === "string") {
            logFile = logStream;
            logStream = "ignore"; // Tell the child process to drop stderr
            logger.trace("Asking worker to send stderr to " + logFile);
        }
        let spawnSpec;
        switch (appSpec.settings.mode) {
            case "shiny":
            case "rmd":
                spawnSpec = createShinySpawnSpec(appSpec, endpoint, workerId, logFile, home);
                break;
            case "shiny-python":
                spawnSpec = await createPyShinySpawnSpec(appSpec, endpoint, workerId, logFile, home);
                break;
            default:
                throw new Error(`Tried to launch worker process with unknown mode: ${appSpec.settings.mode}`);
        }
        if (switchUser) {
            spawnSpec = wrapWithUserSwitch(spawnSpec, appSpec.runAs);
        }
        const stat = await fs_promises.stat(appSpec.appDir);
        if (!stat.isDirectory()) {
            throw new Error("Trying to launch an application that is not a directory: " +
                appSpec.appDir);
        }
        await createBookmarkStateDirectory(appSpec.settings.appDefaults.bookmarkStateDir, appSpec.runAs, pw);
        const proc = child_process.spawn(spawnSpec.command, spawnSpec.args, {
            stdio: ["pipe", "pipe", "pipe"],
            cwd: spawnSpec.cwd,
            env: spawnSpec.env,
            detached: true, // So that we can send SIGINT not just to su but to the
            // worker process that it spawns as well
        });
        const dfEnd = Q.defer();
        const appWorker = new AppWorker(dfEnd.promise, proc);
        try {
            proc.on("exit", function (code, signal) {
                appWorker.exited = true;
                dfEnd.resolve({ code: code, signal: signal });
            });
            proc.stdin.on("error", function () {
                logger.warn("Unable to write to Shiny process. Attempting to kill it.");
                proc.kill();
            });
            proc.stdin.end(spawnSpec.stdinInput);
            var stdoutSplit = proc.stdout.pipe(split());
            stdoutSplit.on("data", function stdoutSplitListener(line) {
                const match = line.match(/^shiny_launch_info: (.*)$/);
                if (match) {
                    const shinyOutput = JSON.parse(match[1]);
                    appWorker.pid = shinyOutput.pid;
                    logger.trace(`Worker process spawned with pid ${shinyOutput.pid}`);
                    for (const [key, value] of Object.entries(shinyOutput.versions)) {
                        logger.trace(`${key} version: ${value}`);
                    }
                }
                else if (line.match(/^==END==$/)) {
                    stdoutSplit.off("data", stdoutSplitListener);
                    logger.trace("Closing backchannel");
                }
            });
            proc.stderr
                .on("error", function (e) {
                logger.error("Error on proc stderr: " + e);
            })
                .pipe(split())
                .on("data", function (line) {
                if (STDERR_PASSTHROUGH) {
                    logger.info(`[${appSpec.appDir}:${appWorker.pid ?? "?"}] ${line}`);
                }
                // Ensure that we, not R, are supposed to be handling logging.
                if (typeof logStream !== "string") {
                    logStream.write(line + "\n");
                }
            })
                .on("end", function () {
                if (typeof logStream !== "string") {
                    logStream.end();
                }
            });
            return appWorker;
        }
        catch (ex2) {
            try {
                if (appWorker.pid) {
                    // If app initialization got far enough that we know the grandchild
                    // process, kill that one.
                    appWorker.kill();
                }
                else {
                    // If not, kill the direct child process.
                    proc.kill();
                }
            }
            catch (ex3) {
                logger.debug(`Failed to cleanup after failure to launch child process: ${ex3.message}`);
            }
            throw ex2;
        }
    }
    catch (ex) {
        // We never got around to starting the process, so the normal code path
        // that closes logStream won't run.
        if (typeof logStream !== "string") {
            logStream.end();
        }
        throw ex;
    }
}
/**
 * An AppWorker models a single worker process that is running a Shiny app.
 *
 * @constructor
 * @param {AppSpec} appSpec - Contains the basic details about the app to
 *   launch
 * @param {String} endpoint - The transport endpoint the app should listen on
 * @param {Stream} logStream - The stream to dump stderr to, or the path to
 *   the file where the logging should happen. If just the path, pass it in
 *   to the worker proc to have it handle the logging itself.
 */
class AppWorker {
    $end;
    $proc;
    exited;
    pid;
    constructor(end, proc) {
        this.$end = end;
        this.$proc = proc;
        this.exited = false;
        this.pid = null;
    }
    /**
     * Returns a promise that is resolved when the process exits.
     * If the process terminated normally, code is the final exit
     * code of the process, otherwise null. If the process
     * terminated due to receipt of a signal, signal is the string
     * name of the signal, otherwise null.
     */
    getExit_p() {
        return this.$end;
    }
    isRunning() {
        return !this.exited;
    }
    /**
     * Attempts to kill the process using the signal provided by
     * sending a SIGINT signal to the R process; if the process
     * is still alive after a few seconds, we send SIGTERM.
     */
    kill(force = false) {
        var exitPromise = this.getExit_p();
        if (!exitPromise.isPending())
            return;
        const signal = force ? "SIGTERM" : "SIGINT";
        const pid = this.pid || this.$proc.pid;
        if (!pid) {
            return;
        }
        logger.trace(`Sending ${signal} to ${pid}`);
        try {
            process.kill(pid, signal);
            if (!force) {
                var timerId = setTimeout(function () {
                    logger.debug(`Process ${pid} did not exit on ${signal}; sending SIGTERM`);
                    try {
                        process.kill(pid, "SIGTERM");
                    }
                    catch (e) {
                        logger.trace("Failure sending SIGTERM: " + e);
                    }
                }, 20000); // TODO: Should this be configurable?
            }
            exitPromise
                .then(function () {
                clearTimeout(timerId);
            })
                .eat();
        }
        catch (e) {
            logger.trace(`Failure sending ${signal}: ` + e);
        }
    }
}
function createShinyInput(appSpec, endpoint, workerId, logFile) {
    return {
        appDir: appSpec.appDir,
        port: endpoint.getAppWorkerPort(),
        gaTrackingId: appSpec.settings.gaTrackingId ?? "",
        sharedSecret: endpoint.getSharedSecret(),
        shinyServerVersion: SHINY_SERVER_VERSION,
        workerId,
        mode: appSpec.settings.mode,
        pandocPath: paths.projectFile("ext/pandoc"),
        logFilePath: logFile ?? "",
        disableProtocols: appSpec.settings.appDefaults.disableProtocols,
        reconnect: appSpec.settings.appDefaults.reconnect,
        sanitizeErrors: appSpec.settings.appDefaults.sanitizeErrors,
        bookmarkStateDir: appSpec.settings.appDefaults.bookmarkStateDir,
    };
}
function createShinySpawnSpec(appSpec, endpoint, workerId, logFile, home) {
    const shinyInput = JSON.stringify(createShinyInput(appSpec, endpoint, workerId, logFile)) +
        "\n";
    let spawnSpec = {
        command: rprog,
        args: ["--no-save", "--slave", "-f", shinyScriptPath],
        cwd: appSpec.appDir,
        env: map.compact({
            HOME: home,
            LANG: process.env["LANG"],
            PATH: process.env["PATH"],
        }),
        stdinInput: shinyInput,
    };
    return spawnSpec;
}
async function createPyShinySpawnSpec(appSpec, endpoint, workerId, logFile, home) {
    const shinyInput = JSON.stringify(createShinyInput(appSpec, endpoint, workerId, logFile)) +
        "\n";
    const pythonPath = appSpec.settings.appDefaults.python ?? "python3";
    const pythonResult = await python.resolvePython_p(pythonPath, appSpec.appDir);
    const env = map.compact(Object.assign({
        HOME: home,
        LANG: process.env["LANG"],
        PATH: process.env["PATH"],
    }, pythonResult.env ?? {}));
    if (pythonResult.path_prepend) {
        env["PATH"] = pythonResult.path_prepend + ":" + env["PATH"];
    }
    // Turn off buffering in sys.stdout/sys.stderr. This is necessary because
    // SockJSAdapter.py redirects stdout to stderr, and if those objects buffer
    // then you can get incorrect line ordering.
    env["PYTHONUNBUFFERED"] = "1";
    let spawnSpec = {
        command: pythonResult.command ?? pythonResult.exec,
        args: [pythonScriptPath],
        cwd: appSpec.appDir,
        env,
        stdinInput: shinyInput,
    };
    return spawnSpec;
}
function wrapWithUserSwitch(spec, user) {
    const command = "su";
    let args = [
        "--",
        user,
        "-c",
        "cd " +
            bash.escape(spec.cwd) +
            " && " +
            [spec.command, ...spec.args].map((arg) => bash.escape(arg)).join(" "),
    ];
    if (process.platform === "linux") {
        // -s option not supported by OS X (or FreeBSD, or Sun)
        // No -m here: --login overrides it, and su warns about it in the app's log
        args = ["-s", "/bin/bash", "--login"].concat(args);
    }
    else {
        // Other platforms don't clear out env vars, so simulate user env
        args.unshift("-", "-m");
    }
    return {
        command,
        args,
        cwd: spec.cwd,
        env: spec.env,
        stdinInput: spec.stdinInput,
    };
}
