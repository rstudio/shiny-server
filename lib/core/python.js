"use strict";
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
exports.resolvePython_p = resolvePython_p;
const fs_promises = __importStar(require("fs/promises"));
const fs = __importStar(require("fs"));
const path = __importStar(require("path"));
const fsutil = require("./fsutil");
const read_as_user_1 = require("./read-as-user");
// Whether `user` may run the file with this `stat`. The answer is yes if that
// can't be ruled out: with an ACL, the bits of the group say what anyone in the
// list may do at most. Then a mistake shows up when the app starts. (Not
// fs.access, which would ask about root, and look at the path a second time.)
function mayExecute(user, stat) {
    if (user.uid === 0)
        return (stat.mode & 0o111) !== 0;
    if (user.uid === stat.uid)
        return (stat.mode & 0o100) !== 0;
    return (stat.mode & 0o011) !== 0;
}
// Whether `binPath` exists, as far as `user` can tell. Rejects if something else
// is wrong. Often it is a symlink to a program that only root can reach, because
// root created the virtual environment.
async function canReach(user, binPath) {
    try {
        await (0, read_as_user_1.statAsUser)(user, binPath);
        return true;
    }
    catch (err) {
        const { code, message } = err;
        if (code === "ENOENT" || code === "ENOTDIR")
            return false;
        throw new Error(`Can't read '${binPath}': ${message}. The account that runs the app ` +
            `(${user.name}) must be able to reach it, and the program it links to.`);
    }
}
/**
 * @param user If given, look at `pythonPath` with this user's permissions, not
 *   root's. An app can choose the path in its .shiny_app.conf, and visitors see
 *   the errors from here, so they would tell what exists where only root can
 *   look. This is the account that will run it. Linux only.
 */
async function resolvePython_p(pythonPath, baseDir, user) {
    if (path.isAbsolute(pythonPath)) {
        let stat;
        try {
            stat = user
                ? await (0, read_as_user_1.statAsUser)(user, pythonPath)
                : await fs_promises.stat(pythonPath);
        }
        catch (err) {
            // Without this, a missing path escapes as a bare
            // "ENOENT: no such file or directory, stat '...'", which doesn't say what
            // the path was supposed to be. Every other failure mode below explains
            // itself; this one should too.
            if (err.code === "ENOENT") {
                throw new Error(`The python path '${pythonPath}' does not exist. It must be a Python ` +
                    `executable, or a virtual environment directory that has already ` +
                    `been created (this setting does not create one).`);
            }
            throw new Error(`Can't read the python path '${pythonPath}': ${err.message}`);
        }
        if (stat.isDirectory()) {
            // virtualenv/venv support. Assume that the directory is a virtual
            // environment directory. Add its bin directory to the path, clear
            // $PYTHONHOME, and add $VIRTUAL_ENV.
            // https://github.com/python/cpython/blob/d7a5aca982def155a9255893cefcc1493c127c9c/Lib/venv/scripts/common/activate#L38-L54
            const binPath = path.join(pythonPath, "bin", "python");
            const found = user
                ? await canReach(user, binPath)
                : await fsutil.exists_p(binPath);
            if (!found) {
                throw new Error(`The python path '${pythonPath}' does not contain bin/python`);
            }
            return {
                exec: binPath,
                path_prepend: path.join(pythonPath, "bin"),
                env: {
                    virtual_env: pythonPath,
                    pythonhome: null,
                },
            };
        }
        else if (stat.isFile()) {
            const canExecute = user
                ? mayExecute(user, stat)
                : await fs_promises.access(pythonPath, fs.constants.X_OK)
                    .then(() => true, () => false);
            if (!canExecute) {
                throw new Error(`Can't execute the specified python binary: '${pythonPath}'`);
            }
            // Assume that a direct path to a "real" python was provided.
            return {
                exec: pythonPath,
            };
        }
        else {
            // Make compiler happy
            throw new Error(`The python path '${pythonPath}' is not a file, directory, or symbolic link`);
        }
    }
    else if (!pythonPath.includes(path.sep)) {
        // Ideally, we would search the path now, but I think we have to wait until
        // we've switched to the runAs user, in case their path is different
        return {
            command: pythonPath,
        };
    }
    else if (baseDir && path.isAbsolute(baseDir ?? "")) {
        return await resolvePython_p(path.resolve(baseDir, pythonPath), undefined, user);
    }
    else {
        throw new Error(`Invalid python path specified: ${pythonPath}`);
    }
}
