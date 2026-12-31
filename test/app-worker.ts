const assert = require("assert");
const fs = require("fs/promises");
const os = require("os");
const path = require("path");
const { StringDecoder } = require("string_decoder");

const rewire = require("rewire");
const bash = require("bash");
const sinon = require("sinon");

const app_worker = rewire("../dist/worker/app-worker");
const { AppSpec } = require("../dist/worker/app-spec");
const map = require('../dist/core/map');
const paths = require("../dist/core/paths");
const { Transport } = require("../dist/transport/tcp");
const { Stream } = require("stream");
const EventEmitter = require("events");
const permissions = require("../dist/core/permissions");

if (!global["SHINY_SERVER_VERSION"]) {
  global["SHINY_SERVER_VERSION"] = "0.0.0.0";
}

/****************************************************************
 * Infrastructure for mocking child_process.spawn               *
 ****************************************************************/

const mock_spawn = sinon.stub();

app_worker.__set__(
  "child_process",
  Object.assign(Object.create(null), app_worker.__get__("child_process"), {
    spawn: mock_spawn,
  })
);

class MockChildProcess extends EventEmitter {
  constructor(command, args, options) {
    super();
    this.command = command;
    this.args = args;
    this.options = options;
    this.pid = 9999;

    this.stdin = new Stream.PassThrough();
    this.stdout = new Stream.PassThrough();
    this.stderr = new Stream.PassThrough();

    this._keepalive = setTimeout(() => {}, 1e9);
  }

  kill(signal = "SIGTERM") {
    this.die(null, signal);
  }

  die(code, signal?) {
    clearTimeout(this._keepalive);
    this.emit("exit", code, signal);
    this.stdin.destroy();
    this.stdout.destroy();
    this.stderr.destroy();
    this.emit("close", code, signal);
  }
}

/****************************************************************
 * Helper functions                                             *
 ****************************************************************/

// Deletes the file/directory at path if it exists, otherwise no-op.
async function rmIfExists(path, isDir) {
  if (!isDir) {
    await fs.rm(path, { force: true });
  } else {
    try {
      await fs.access(path);
    } catch (err) {
      return;
    }
    await fs.rmdir(path);
  }
}

// Makes the bookmark folders with `chown` instead of fs.chownSync, and the real
// filesystem otherwise. Returns a function that undoes it.
function stubBookmarkChown(chown) {
  const rootPath = rewire("../dist/core/root-path");
  rootPath.__set__("fs",
    Object.assign({}, rootPath.__get__("fs"), { chownSync: chown }));
  return app_worker.__set__("root_path_1", rootPath);
}

// Returns a promise that resolves when `fn()` returns truthy.
// It will try calling fn() every `interval` milliseconds.
async function poll(fn, interval = 10) {
  return await new Promise((resolve, reject) => {
    const handle = setInterval(() => {
      try {
        const value = fn();
        if (value) {
          clearInterval(handle);
          resolve(value);
        }
      } catch (ex) {
        clearInterval(handle);
        reject(ex);
      }
    }, interval);
  });
}

/****************************************************************
 * Runs launchWorker_p, checking pre- and post-conditions, and  *
 * also sets up state for the mock impl of child_process.spawn  *
 ****************************************************************/

async function testLaunchWorker_p(
  appSpec,
  logFilePath,
  pw,
  endpoint,
  workerId,
  // If true, assume the launch is supposed to be successful, and run some
  // tests. If false, return the AppWorker once it's created.
  wait = true
) {
  // appSpec.logAsUser is obsolete
  assert.strictEqual(appSpec.logAsUser, undefined);
  assert.notStrictEqual(appSpec.settings.logAsUser, undefined);

  const userBookmarkStateDir = path.join(
    appSpec.settings.appDefaults.bookmarkStateDir,
    appSpec.runAs
  );

  async function cleanup() {
    // Reset state
    await rmIfExists(logFilePath, false);
    await rmIfExists(userBookmarkStateDir, true);
    await rmIfExists(appSpec.settings.appDefaults.bookmarkStateDir, true);
    // Reset both the history and behavior of spawn
    mock_spawn.reset();
  }

  await cleanup();

  try {
    // Launch R; the default behavior of the child_process.spawn stub.
    // Receive input on stdin, write some canned stuff to stdout/err,
    // then stay "alive" while waiting for someone to kill us with a
    // signal.
    mock_spawn.callsFake((command, args, options) => {
      const proc = new MockChildProcess(command, args, options);
      proc.stdout.end("==END==\n");
      proc.stderr.end("This is the contents of stderr");
      proc.on("exit", () => {
        const stdin_str = new StringDecoder().end(proc.stdin.read());
        assert.strictEqual(
          stdin_str,
          expectedRStdin({
            appSpec,
            endpoint,
            workerId,
            logFilePath: appSpec.settings.logAsUser ? logFilePath : "",
          })
        );
      });
      return proc;
    });

    if (appSpec.settings.logAsUser) {
      // Create log; the behavior of just the FIRST call to spawn.
      // (Basically just exit right away with an exit code of 0.)
      mock_spawn.onCall(0).callsFake((command, args, options) => {
        const proc = new MockChildProcess(command, args, options);
        setTimeout(() => {
          proc.die(0);
        }, 0);
        return proc;
      });
    }

    // Finally, we can call the function we're trying to test.
    const worker = await app_worker.launchWorker_p(
      appSpec,
      pw,
      endpoint,
      logFilePath,
      workerId
    );

    if (!wait) {
      // The caller just wants the worker right away
      return worker;
    }

    // Wait until worker.$proc is populated. (It feels like a flaw in launchWorker_p
    // that there's a window of time where $proc isn't populated)
    await poll(() => !!worker.$proc);

    // Ensure that calls to child_process.spawn() were exactly as expected
    assert(mock_spawn.callCount == (appSpec.settings.logAsUser ? 2 : 1));
    if (appSpec.settings.logAsUser) {
      assert.deepStrictEqual(
        mock_spawn.firstCall.args,
        expectedSpawnLogParams(logFilePath, pw)
      );
    }
    assert.deepStrictEqual(
      mock_spawn.lastCall.args,
      expectedSpawnRParams(appSpec, pw)
    );

    worker.$proc.kill();

    assert.deepEqual(await worker.getExit_p(), {
      code: null,
      signal: "SIGTERM",
    });

    if (appSpec.settings.logAsUser) {
      // If logAsUser, then the logFilePath shouldn't exist (it's the responsibility
      // of the worker process to create it)
      assert.rejects(fs.access(logFilePath));
    } else {
      const logContents = await fs.readFile(logFilePath, { encoding: "utf-8" });
      assert.deepEqual(logContents, "This is the contents of stderr\n");
    }

    const stat = await fs.stat(userBookmarkStateDir);
    assert(stat.isDirectory());
    assert.strictEqual(stat.mode & 0o777, 0o700);
    // Can't confirm ownership; chown doesn't succeed when testing as non-root
    // assert.strictEqual(stat.uid, pw.uid);
  } finally {
    await cleanup();
  }
}

/****************************************************************
 * Helper functions for creating input                          *
 ****************************************************************/

function createAppSpec() {
  const appDir = paths.projectFile("test/apps/01_hello");
  const runAs = permissions.getProcessUser();
  const prefix = "";
  const logDir = os.tmpdir();
  const settings = {
    templateDir: "",
    // restart: undefined,
    mode: "shiny",
    scheduler: { simple: { maxRequests: 100 } },
    logAsUser: false,
    gaTrackingId: "UA-blahblah-1",
    appDefaults: {
      initTimeout: 0,
      idleTimeout: 0,
      preserveLogs: false,
      reconnect: true,
      sanitizeErrors: false,
      disableProtocols: ["websocket", "xhr-streaming"],
      bookmarkStateDir: path.join(os.tmpdir(), "app-worker-test-bookmarks"),
      logFileMode: "777",
      frameOptions: undefined,
    },
  };

  return new AppSpec(appDir, runAs, prefix, logDir, settings);
}

async function createBaselineInput() {
  const appSpec = createAppSpec();
  const pw = {
    uid: process.getuid(),
    gid: process.getgid(),
    home: os.userInfo().homedir,
  };

  const endpoint = await new Transport().alloc_p();
  const logFilePath = path.join(appSpec.logDir, "app-worker-test.log");
  const workerId = "abcd1234";

  return { appSpec, pw, endpoint, logFilePath, workerId };
}

/****************************************************************
 * Helper functions for creating expected values                *
 ****************************************************************/

function expectedSpawnLogParams(logFilePath, pw) {
  return [
    paths.projectFile("scripts/create-log.sh"),
    [logFilePath, "777"],
    {
      uid: pw.uid,
      gid: pw.gid,
      // stderr is kept for the error message if the script fails.
      stdio: ["ignore", "ignore", "pipe"],
    },
  ];
}

function expectedSpawnRParams(appSpec, pw) {
  if (appSpec.runAs !== permissions.getProcessUser()) {
    const startArgs = (process.platform === 'linux') ? ["-s", "/bin/bash", "--login"] : ["-", "-m"];

    return [
      "su",
      [
        ...startArgs,
        "--",
        appSpec.runAs,
        "-c",
        `cd ${bash.escape(
          appSpec.appDir
        )} && R --no-save --slave -f ${bash.escape(
          paths.projectFile("R/SockJSAdapter.R")
        )}`,
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: appSpec.appDir,
        env: map.compact({
          HOME: pw.home,
          LANG: process.env["LANG"],
          PATH: process.env["PATH"],
        }),
        detached: true,
      },
    ];
  } else {
    return [
      "R",
      ["--no-save", "--slave", "-f", paths.projectFile("R/SockJSAdapter.R")],
      {
        cwd: appSpec.appDir,
        stdio: ["pipe", "pipe", "pipe"],
        env: map.compact({
          HOME: os.userInfo().homedir,
          LANG: process.env["LANG"],
          PATH: process.env["PATH"],
        }),
        detached: true,
      },
    ];
  }
}

function expectedRStdin({ appSpec, endpoint, workerId, logFilePath }) {
  return JSON.stringify(
    {
      appDir: appSpec.appDir,
      port: endpoint.getAppWorkerPort(),
      gaTrackingId: appSpec.settings.gaTrackingId,
      sharedSecret: endpoint.getSharedSecret(),
      shinyServerVersion: SHINY_SERVER_VERSION,
      workerId,
      mode: "shiny",
      pandocPath: paths.projectFile("ext/pandoc"),
      logFilePath,
      disableProtocols: ["websocket", "xhr-streaming"],
      reconnect: true,
      // Milliseconds here, but seconds in the settings. Not sent if unset.
      ...(appSpec.settings.appDefaults.reconnectTimeout && {
        reconnectTimeout: appSpec.settings.appDefaults.reconnectTimeout * 1000,
      }),
      sanitizeErrors: false,
      bookmarkStateDir: appSpec.settings.appDefaults.bookmarkStateDir,
    }
  ) + "\n";
}

/****************************************************************
 * The actual test cases                                        *
 ****************************************************************/

describe("app-worker", () => {
  it("works with logAsUser:false and current user", async () => {
    const { appSpec, pw, endpoint, logFilePath, workerId } =
      await createBaselineInput();

    await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
  });

  it("sends the app reconnect_timeout, in milliseconds", async () => {
    const { appSpec, pw, endpoint, logFilePath, workerId } =
      await createBaselineInput();
    appSpec.settings.appDefaults.reconnectTimeout = 60;

    await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
  });

  it("works with logAsUser:true and switching user", async () => {
    const {
      appSpec,
      pw: _,
      endpoint,
      logFilePath,
      workerId,
    } = await createBaselineInput();

    appSpec.settings.logAsUser = true;
    appSpec.runAs = "someone_else";

    const pw = {
      uid: 1111,
      gid: 1112,
      home: "/home/someone_else",
    };

    // Chowning the user's bookmark dir to someone else needs root; stub it.
    const chown = sinon.stub();
    const restore = stubBookmarkChown(chown);
    try {
      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
    } finally {
      restore();
    }
    assert(chown.calledOnceWith(sinon.match.string, 1111, 1112));
  });

  it("fails to launch when user is missing", async () => {
    const {
      appSpec,
      pw: _,
      endpoint,
      logFilePath,
      workerId,
    } = await createBaselineInput();
    const pw = null;

    try {
      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
      assert.fail("Launch was supposed to fail but didn't");
    } catch (ex) {
      assert.match(ex.message, /User .* does not exist/);
    }
  });

  it("fails to launch when user's home dir is missing", async () => {
    const { appSpec, pw, endpoint, logFilePath, workerId } =
      await createBaselineInput();
    pw.home = null;

    try {
      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
      assert.fail("Launch was supposed to fail but didn't");
    } catch (ex) {
      assert.match(ex.message, /User .* does not have a home directory/);
    }
  });

  it("fails to launch when app dir is incorrect", async () => {
    const { appSpec, pw, endpoint, logFilePath, workerId } =
      await createBaselineInput();

    appSpec.appDir = "/path/that/doesnt/exist";
    try {
      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
      assert.fail("Launch was supposed to fail but didn't");
    } catch (ex) {
      assert.match(ex.message, /App dir .* does not exist/);
    }

    appSpec.appDir = null;
    try {
      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
      assert.fail("Launch was supposed to fail but didn't");
    } catch (ex) {
      assert.strictEqual(ex.message, "No app directory specified");
    }
  });

  it("rejects a bookmark state dir that is a file, or below one", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "app-worker-test-"));
    try {
      const file = path.join(dir, "file");
      await fs.writeFile(file, "");
      // The folder for the account can be a file, too.
      await fs.writeFile(path.join(dir, os.userInfo().username), "");
      const create = app_worker.__get__("createBookmarkStateDirectory");
      for (const bookmarks of [file, path.join(file, "below"), dir]) {
        await assert.rejects(create(bookmarks, os.userInfo().username, os.userInfo()), {
          code: "ENOTDIR",
        });
      }
    } finally {
      await fs.rm(dir, { recursive: true });
    }
  });

  it("fails to launch when bookmark state dir is invalid", async () => {
    const { appSpec, pw, endpoint, logFilePath, workerId } =
      await createBaselineInput();
    appSpec.settings.appDefaults.bookmarkStateDir = "/blah";

    // This fails, but not with an unsuccessful testLaunchWorker_p(), but
    // rather by returning an AppWorker that never launched its child process

    try {
      const appWorker = await testLaunchWorker_p(
        appSpec,
        logFilePath,
        pw,
        endpoint,
        workerId,
        false // don't wait
      );
      assert.fail("Launch was supposed to fail but didn't")
    } catch (ex) {
      // Which errno you get for mkdir'ing at the filesystem root depends on the
      // platform: EACCES on Linux, EROFS on macOS, whose root volume is
      // read-only. Either way the point is that the mkdir was refused.
      assert.ok(
        /^E(ACCES|ROFS): .*, mkdir '\/blah'$/.test(ex.message),
        "unexpected error message: " + ex.message
      );
    }
  });

  describe("user bookmark state dir ownership", () => {
    // chown can't succeed for another user when testing as non-root, so stub
    // it; everything else uses the real filesystem.
    let chown;
    let restore;

    beforeEach(() => {
      chown = sinon.stub();
      restore = stubBookmarkChown(chown);
    });

    afterEach(() => {
      restore();
    });

    it("chowns it to the already-resolved user", async () => {
      const { appSpec, pw, endpoint, logFilePath, workerId } =
        await createBaselineInput();

      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);

      // On Linux the path is that of a descriptor. test/root-path-root.ts checks
      // which folder gets the owner.
      assert(chown.calledOnce, "expected exactly one chown");
      assert.deepStrictEqual(chown.firstCall.args.slice(1), [pw.uid, pw.gid]);
    });

    it("removes it and fails the launch if chown fails, so a later launch retries", async () => {
      const { appSpec, pw, endpoint, logFilePath, workerId } =
        await createBaselineInput();
      const userDir = path.join(
        appSpec.settings.appDefaults.bookmarkStateDir,
        appSpec.runAs
      );
      const err = Object.assign(new Error("EPERM: operation not permitted"),
        { code: "EPERM" });
      chown.throws(err);

      await assert.rejects(
        testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId, false),
        /EPERM/
      );
      await assert.rejects(fs.access(userDir), { code: "ENOENT" });
      assert.strictEqual(mock_spawn.callCount, 0, "R should not have been launched");

      // Once chown works again, the next launch creates and chowns the dir.
      chown.reset();
      await testLaunchWorker_p(appSpec, logFilePath, pw, endpoint, workerId);
      assert.deepStrictEqual(chown.firstCall.args.slice(1), [pw.uid, pw.gid]);
    });
  });
});

describe("kill", () => {
  let worker, clock, signals, restoreTimers;

  beforeEach(async () => {
    const { appSpec, pw, endpoint, logFilePath, workerId } =
      await createBaselineInput();
    worker = await testLaunchWorker_p(
      appSpec, logFilePath, pw, endpoint, workerId, false);
    clock = sinon.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    // rewire gave the module its own copies.
    restoreTimers = app_worker.__set__({ setTimeout, clearTimeout });
    signals = sinon.stub(process, "kill");
  });

  afterEach(() => {
    signals.restore();
    restoreTimers();
    clock.restore();
    worker.$proc.removeAllListeners("exit");
    worker.$proc.die(0);
  });

  it("asks nicely first, and insists after 20 seconds", () => {
    worker.kill();
    clock.tick(19999);
    assert.deepStrictEqual(signals.args, [[9999, "SIGINT"]]);
    clock.tick(1);
    assert.deepStrictEqual(signals.args, [
      [9999, "SIGINT"],
      [9999, "SIGTERM"],
    ]);
  });

  it("does not insist once the process is gone, since its ID may be reused", async () => {
    worker.kill();
    worker.$proc.emit("exit", 0, null);
    await worker.getExit_p();
    await new Promise((resolve) => setImmediate(resolve));
    clock.tick(30000);
    assert.deepStrictEqual(signals.args, [[9999, "SIGINT"]]);
  });

  it("does nothing after the process has exited", () => {
    worker.$proc.emit("exit", 0, null);
    worker.kill();
    worker.kill(true);
    assert.deepStrictEqual(signals.args, []);
  });
});

describe("wrapWithUserSwitch", () => {
  const wrapWithUserSwitch = app_worker.__get__("wrapWithUserSwitch");

  function suArgsOn(platform) {
    const original = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...original, value: platform });
    try {
      const spec = { command: "R", args: ["-f"], cwd: "app", env: {} };
      return wrapWithUserSwitch(spec, "shiny").args;
    } finally {
      Object.defineProperty(process, "platform", original);
    }
  }

  const command = ["--", "shiny", "-c", "cd app && R -f"];

  // Linux su warns in the app's log if --login is combined with -m.
  it("does not pass -m with --login on Linux", () => {
    assert.deepStrictEqual(
      suArgsOn("linux"), ["-s", "/bin/bash", "--login", ...command]);
  });

  it("passes -m on other platforms", () => {
    assert.deepStrictEqual(suArgsOn("darwin"), ["-", "-m", ...command]);
    assert.deepStrictEqual(suArgsOn("freebsd"), ["-", "-m", ...command]);
  });
});

describe("app-worker log file created as the user", () => {
  // The real script, run as whoever runs the tests (so no root needed).
  const createLogFileAsUser = rewire("../dist/worker/app-worker")
    .__get__("createLogFileAsUser");
  const me = os.userInfo();
  const pw = { uid: me.uid, gid: me.gid, home: me.homedir };
  let dir;

  function appSpecFor(settings) {
    return new AppSpec("/srv/app", me.username, "/", "/tmp", Object.assign({
      appDefaults: { logFileMode: "640" },
    }, settings));
  }

  before(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "log-as-user-"));
    // A log folder the run_as user may not write to. (Root may write
    // anywhere, so this can't fail as root.)
    await fs.mkdir(path.join(dir, "log"), { mode: 0o555 });
  });

  after(async () => {
    await fs.chmod(path.join(dir, "log"), 0o755);
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("creates it when the user may", async function () {
    const logFile = path.join(dir, "ok", "app.log");
    assert.strictEqual(
      await createLogFileAsUser(pw, appSpecFor({}), logFile), logFile);
    assert.strictEqual((await fs.stat(logFile)).mode & 0o777, 0o640);
  });

  it("names the user, the file and the reason when it fails", async function () {
    if (process.getuid() === 0) this.skip();
    const logFile = path.join(dir, "log", "app.log");
    await assert.rejects(
      createLogFileAsUser(pw, appSpecFor({}), logFile),
      (err) => {
        assert.ok(err instanceof Error, "rejected with " + err);
        assert.ok(err.message.includes(logFile), err.message);
        assert.ok(err.message.includes("as user " + me.username), err.message);
        assert.ok(/permission denied/i.test(err.message), err.message);
        return true;
      });
  });

  it("rejects, rather than crashing the server, when it can't be started", async () => {
    const mod = rewire("../dist/worker/app-worker");
    const script = path.join(dir, "not-executable.sh");
    await fs.writeFile(script, "", { mode: 0o644 });
    mod.__set__("paths", { projectFile: () => script });
    const logError = sinon.spy(logger, "error");
    try {
      await assert.rejects(
        mod.__get__("createLogFileAsUser")(pw, appSpecFor({}), "/x/app.log"),
        (err) => {
          assert.ok(err.message.includes("/x/app.log"), err.message);
          assert.ok(err.message.includes("EACCES"), err.message);
          return true;
        });
      // Node may also emit "close"; that isn't a second failure.
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.strictEqual(logError.callCount, 1, logError.args.join("\n"));
    } finally {
      logError.restore();
    }
  });
});

describe("app-worker log file created as the server's user", () => {
  // As root, in a folder the app's account can write to, see
  // test/app-log-root.ts.
  const createLogFile = rewire("../dist/worker/app-worker")
    .__get__("createLogFile");
  const me = os.userInfo();
  const pw = { uid: me.uid, gid: me.gid, home: me.homedir };
  const appSpec = new AppSpec("/srv/app", me.username, "/", "/tmp", {
    appDefaults: { logFileMode: "640" },
  });
  let dir, logFile;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "log-file-"));
    logFile = path.join(dir, "log", "app.log");
  });

  afterEach(() => fs.rm(dir, { recursive: true, force: true }));

  it("creates the folder and the file", async () => {
    const stream = await createLogFile(pw, appSpec, logFile);
    await new Promise((resolve) => stream.end("output\n", resolve));
    assert.strictEqual(await fs.readFile(logFile, "utf8"), "output\n");
    assert.strictEqual((await fs.stat(logFile)).mode & 0o777, 0o640);
  });

  it("refuses a name that is already there, even as a symlink", async () => {
    await fs.mkdir(path.dirname(logFile));
    const target = path.join(dir, "target");
    await fs.symlink(target, logFile);
    await assert.rejects(createLogFile(pw, appSpec, logFile), { code: "EEXIST" });
    await assert.rejects(fs.access(target), { code: "ENOENT" });

    await fs.writeFile(target, "before\n", { mode: 0o600 });
    await assert.rejects(createLogFile(pw, appSpec, logFile), { code: "EEXIST" });
    assert.strictEqual(await fs.readFile(target, "utf8"), "before\n");
    assert.strictEqual((await fs.stat(target)).mode & 0o777, 0o600);
  });

  it("discards the output when there is no log_dir", async () => {
    const stream = await createLogFile(pw, appSpec, "/dev/null");
    await new Promise((resolve) => stream.end("output\n", resolve));
  });
});
