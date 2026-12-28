import * as fs_promises from "fs/promises";
import * as fs from "fs";
import * as path from "path";

import fsutil = require("./fsutil");
import { FileUser, statAsUser } from "./read-as-user";

interface PythonEnv {
  exec?: string;
  command?: string;
  path_prepend?: string;
  env?: Record<string, string | null>;
}

// Whether `user` may run the file with this `stat`. The answer is yes if that
// can't be ruled out: with an ACL, the bits of the group say what anyone in the
// list may do at most. Then a mistake shows up when the app starts. (Not
// fs.access, which would ask about root, and look at the path a second time.)
function mayExecute(user: FileUser, stat: fs.Stats): boolean {
  if (user.uid === 0) return (stat.mode & 0o111) !== 0;
  if (user.uid === stat.uid) return (stat.mode & 0o100) !== 0;
  return (stat.mode & 0o011) !== 0;
}

// Whether `binPath` exists, as far as `user` can tell. Rejects if something else
// is wrong. Often it is a symlink to a program that only root can reach, because
// root created the virtual environment.
async function canReach(user: FileUser, binPath: string): Promise<boolean> {
  try {
    await statAsUser(user, binPath);
    return true;
  } catch (err) {
    const { code, message } = err as NodeJS.ErrnoException;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw new Error(
      `Can't read '${binPath}': ${message}. The account that runs the app ` +
        `(${user.name}) must be able to reach it, and the program it links to.`
    );
  }
}

/**
 * @param user If given, look at `pythonPath` with this user's permissions, not
 *   root's. An app can choose the path in its .shiny_app.conf, and visitors see
 *   the errors from here, so they would tell what exists where only root can
 *   look. This is the account that will run it. Linux only.
 */
export async function resolvePython_p(
  pythonPath: string,
  baseDir?: string,
  user?: FileUser
): Promise<PythonEnv> {
  if (path.isAbsolute(pythonPath)) {
    let stat: fs.Stats;
    try {
      stat = user
        ? await statAsUser(user, pythonPath)
        : await fs_promises.stat(pythonPath);
    } catch (err) {
      // Without this, a missing path escapes as a bare
      // "ENOENT: no such file or directory, stat '...'", which doesn't say what
      // the path was supposed to be. Every other failure mode below explains
      // itself; this one should too.
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(
          `The python path '${pythonPath}' does not exist. It must be a Python ` +
            `executable, or a virtual environment directory that has already ` +
            `been created (this setting does not create one).`
        );
      }
      throw new Error(
        `Can't read the python path '${pythonPath}': ${(err as Error).message}`
      );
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
    } else if (stat.isFile()) {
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
    } else {
      // Make compiler happy
      throw new Error(`The python path '${pythonPath}' is not a file, directory, or symbolic link`);
    }
  } else if (!pythonPath.includes(path.sep)) {
    // Ideally, we would search the path now, but I think we have to wait until
    // we've switched to the runAs user, in case their path is different
    return {
      command: pythonPath,
    };
  } else if (baseDir && path.isAbsolute(baseDir ?? "")) {
    return await resolvePython_p(path.resolve(baseDir, pythonPath), undefined, user);
  } else {
    throw new Error(`Invalid python path specified: ${pythonPath}`);
  }
}
