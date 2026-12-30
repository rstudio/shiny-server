/*
 * test/launcher.ts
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


// bin/shiny-server, the script that starts the server, in a copy of the
// installed layout with a stand-in for dist/main.js.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const project = path.join(__dirname, '..');

describe('bin/shiny-server', function() {
  let dir, root;

  beforeEach(function() {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-')));
    root = path.join(dir, 'opt dir/shiny-server');
    for (const d of ['bin', 'dist', 'ext/node/bin'])
      fs.mkdirSync(path.join(root, d), {recursive: true});
    fs.copyFileSync(path.join(project, 'bin/shiny-server'),
      path.join(root, 'bin/shiny-server'));
    fs.symlinkSync(process.execPath, path.join(root, 'ext/node/bin/shiny-server'));
    fs.writeFileSync(path.join(root, 'dist/main.js'), `console.log(JSON.stringify({
      pid: process.pid, node: process.argv0, args: process.argv.slice(1)}));`);
  });

  afterEach(function() {
    fs.rmSync(dir, {recursive: true});
  });

  function launch(command, args, options?) {
    const result = child_process.spawnSync(command, args,
      Object.assign({encoding: 'utf8'}, options));
    assert.strictEqual(result.status, 0, result.stderr);
    return Object.assign(JSON.parse(result.stdout), {startedPid: result.pid});
  }

  it('starts dist/main.js with the bundled Node, in the same process, with all arguments', function() {
    const args = ['--pidfile', '/a b', '', '$(id)', '*'];
    const got = launch(path.join(root, 'bin/shiny-server'), args);
    assert.strictEqual(got.node, path.join(root, 'ext/node/bin/shiny-server'));
    assert.deepStrictEqual(got.args, [path.join(root, 'dist/main.js')].concat(args));
    // The init system signals the process it started.
    assert.strictEqual(got.pid, got.startedPid);
  });

  it('finds the server through a symlink on PATH, like /usr/bin/shiny-server', function() {
    fs.mkdirSync(path.join(dir, 'usr-bin'));
    fs.symlinkSync(path.join(root, 'bin/shiny-server'), path.join(dir, 'usr-bin/shiny-server'));
    const env = {PATH: path.join(dir, 'usr-bin') + ':/usr/bin:/bin'};
    const got = launch('sh', ['-c', 'exec shiny-server'], {env, cwd: '/'});
    assert.deepStrictEqual(got.args, [path.join(root, 'dist/main.js')]);
  });
});

describe('the process name', function() {
  it('is shiny-server, and the command line stays the same', function() {
    if (process.platform !== 'linux') this.skip();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'process-name-'));
    try {
      const hook = path.join(dir, 'hook.js');
      const out = path.join(dir, 'out.json');
      fs.writeFileSync(hook, `process.on('exit', () => {
        const read = f => require('fs').readFileSync('/proc/self/' + f, 'utf8');
        require('fs').writeFileSync(${JSON.stringify(out)},
          JSON.stringify({name: read('comm'), commandLine: read('cmdline')}));
      });`);
      // The missing config makes the server stop by itself.
      const args = ['--require', hook, path.join(project, 'dist/main.js'),
        path.join(dir, 'missing.conf')];
      child_process.spawnSync(process.execPath, args);
      const got = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.strictEqual(got.name, 'shiny-server\n');
      assert.deepStrictEqual(got.commandLine.split('\0').slice(0, -1),
        [process.execPath].concat(args));
    } finally {
      fs.rmSync(dir, {recursive: true});
    }
  });
});

describe('installing the dependencies', function() {
  it('compiles no dependency', function() {
    // npm builds a package that has a binding.gyp, even without a script.
    assert.ok(!fs.existsSync(path.join(project, 'binding.gyp')));
    const packages = require('../package-lock.json').packages;
    // Shiny Server's own, tools/compile-native.mts. Without this line in the file,
    // `npm install` adds it, and CI refuses to build with a changed file.
    assert.strictEqual(packages[''].hasInstallScript, true);
    const withScripts = Object.keys(packages)
      .filter(p => p !== '' && packages[p].hasInstallScript);
    // Only for development on macOS, and package.json tells npm to skip its script.
    assert.deepStrictEqual(withScripts, ['node_modules/fsevents']);
    assert.strictEqual(require('../package.json').allowScripts.fsevents, false);
  });

  it('stops with an explanation in the node_modules of another project', function() {
    // npm runs this first, before Node.js refuses the TypeScript in `install`.
    const command = require('../package.json').scripts.preinstall;
    const script = command.replace(/^node /, '');
    const run = cwd => child_process.spawnSync(process.execPath, [script],
      {cwd, encoding: 'utf8'});
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-install-'));
    try {
      const installed = path.join(dir, 'node_modules/shiny-server');
      const clone = path.join(dir, 'shiny-server');
      for (const root of [installed, clone]) {
        fs.mkdirSync(path.join(root, 'tools'), {recursive: true});
        fs.copyFileSync(path.join(project, script), path.join(root, script));
      }
      const refused = run(installed);
      assert.strictEqual(refused.status, 1);
      assert.match(refused.stderr, /can't be installed as an npm package/);
      assert.match(refused.stderr, /https:\/\/docs\.posit\.co\/shiny-server/);

      const allowed = run(clone);
      assert.strictEqual(allowed.stderr, '');
      assert.strictEqual(allowed.status, 0);
    } finally {
      fs.rmSync(dir, {recursive: true});
    }
  });

  it('works with npm 12, which reads one lockfile and refuses git', function() {
    // npm 11 prefers this file, and npm 12 ignores it.
    assert.ok(!fs.existsSync(path.join(project, 'npm-shrinkwrap.json')));
    // Allows the git dependencies in our package.json, but no others.
    assert.match(fs.readFileSync(path.join(project, '.npmrc'), 'utf8'), /^allow-git=root$/m);
    const packages = require('../package-lock.json').packages;
    const fromGit = Object.keys(packages)
      .filter(p => /^git/.test(packages[p].resolved || ''))
      .map(p => p.replace(/^node_modules\//, ''));
    const ours = Object.keys(packages[''].dependencies);
    assert.deepStrictEqual(fromGit.filter(p => !ours.includes(p)), []);
  });
});
