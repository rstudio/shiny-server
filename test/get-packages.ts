/*
 * test/get-packages.ts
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



// How Jenkins gets the packages from GitHub Actions. Run on a copy of the
// script, with a small stand-in for GitHub.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const script = path.join(__dirname, '../docker/jenkins/get-packages.sh');
const DEB = 'shiny-server-1.2.3.45-amd64.deb';
const RPM = 'shiny-server-1.2.3.45-x86_64.rpm';
const ARM_DEB = 'shiny-server-1.2.3.45-arm64.deb';
const ARM_RPM = 'shiny-server-1.2.3.45-aarch64.rpm';

function run(command, args, options) {
  return new Promise<{status: number, stdout: string, stderr: string}>((resolve, reject) => {
    child_process.execFile(command, args, options, (err, stdout, stderr) => {
      if (err && typeof err.code !== 'number') reject(err);
      else resolve({status: err ? err.code as number : 0, stdout, stderr});
    });
  });
}

describe('docker/jenkins/get-packages.sh', function() {
  this.timeout(20000);
  let dir, project, commit, api, storage, requests, github;

  before(function() {
    // Only needed on Jenkins, and for making the downloads here.
    for (const [tool, arg] of [['curl', '-V'], ['jq', '-V'], ['unzip', '-v'], ['zip', '-v'], ['git', '--version']])
      if (child_process.spawnSync(tool, [arg]).error) this.skip();
    // --json is from curl 7.82.
    if (child_process.spawnSync('curl', ['--json', '{}', '-V']).status !== 0) this.skip();
  });

  function zip(name, files) {
    const folder = fs.mkdtempSync(path.join(dir, 'zip-'));
    for (const [file, content] of Object.entries(files))
      fs.writeFileSync(path.join(folder, file), content);
    child_process.execFileSync('zip', ['-q', `../${name}.zip`, ...Object.keys(files)], {cwd: folder});
    return fs.readFileSync(path.join(dir, `${name}.zip`));
  }

  beforeEach(async function() {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'get-packages-'));
    project = path.join(dir, 'project');
    fs.mkdirSync(path.join(project, 'docker/jenkins'), {recursive: true});
    fs.copyFileSync(script, path.join(project, 'docker/jenkins/get-packages.sh'));
    fs.writeFileSync(path.join(project, 'package.json'), '{"version": "1.2.3"}');
    const git = (...args) => child_process.execFileSync('git',
      ['-c', 'user.name=x', '-c', 'user.email=x', '-c', 'commit.gpgsign=false', ...args],
      {cwd: project, encoding: 'utf8'}).trim();
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'x');
    commit = git('rev-parse', 'HEAD');

    requests = [];
    github = {
      sha: commit,
      // What each look at the run finds.
      states: [['queued', null], ['in_progress', null], ['completed', 'success']],
      artifacts: {
        'deb-x64': zip('deb', {[DEB]: 'the deb', VERSION: '1.2.3.45\n'}),
        'rpm-x64': zip('rpm', {[RPM]: 'the rpm', VERSION: '1.2.3.45\n'}),
        'deb-arm64': zip('deb-arm64', {[ARM_DEB]: 'the arm64 deb', VERSION: '1.2.3.45\n'}),
        'rpm-arm64': zip('rpm-arm64', {[ARM_RPM]: 'the arm64 rpm', VERSION: '1.2.3.45\n'})
      }
    };

    // GitHub sends downloads to another host.
    storage = http.createServer((req, res) => {
      requests.push({storage: true, url: req.url, auth: req.headers.authorization});
      res.end(github.artifacts[req.url.slice(1)]);
    });
    await new Promise(resolve => storage.listen(0, '127.0.0.1', resolve));
    api = http.createServer((req, res) => {
      let body = '';
      req.on('data', data => { body += data; });
      req.on('end', () => {
        const url = req.url.replace('/repos/rstudio/shiny-server/actions', '');
        requests.push({method: req.method, url, body, auth: req.headers.authorization});
        const json = value => res.end(JSON.stringify(value));
        const base = `http://127.0.0.1:${api.address().port}${req.url.slice(0, -url.length)}`;
        if (url === '/workflows/ci.yml/dispatches') return json({workflow_run_id: 7});
        if (url === '/runs/7/cancel') return json({});
        if (url === '/runs/7') {
          const [status, conclusion] = github.states.length > 1 ? github.states.shift() : github.states[0];
          return json({head_sha: github.sha, html_url: 'the run', status, conclusion});
        }
        if (url.startsWith('/runs/7/artifacts'))
          return json({artifacts: Object.keys(github.artifacts).map(name =>
            ({name, archive_download_url: `${base}/artifacts/${name}/zip`}))});
        const download = /^\/artifacts\/([\w-]+)\/zip$/.exec(url);
        if (download)
          res.writeHead(302, {Location: `http://localhost:${storage.address().port}/${download[1]}`});
        else
          res.writeHead(404);
        res.end();
      });
    });
    await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  });

  afterEach(function() {
    if (api) api.close();
    if (storage) storage.close();
    if (dir) fs.rmSync(dir, {recursive: true});
    api = storage = dir = null;
  });

  function getPackages() {
    return run('bash', [path.join(project, 'docker/jenkins/get-packages.sh')], {
      env: Object.assign({}, process.env, {
        BRANCH_NAME: 'some-branch', BUILD_NUMBER: '45', GITHUB_PAT: 'the-token',
        GITHUB_API_URL: `http://127.0.0.1:${api.address().port}`, POLL_SECONDS: '0'
      })
    });
  }
  const built = () => {
    const folder = path.join(project, 'packaging/build');
    return fs.existsSync(folder) ? fs.readdirSync(folder).sort() : [];
  };

  it('starts a run with the build number, waits, and gets the packages', async function() {
    fs.mkdirSync(path.join(project, 'packaging/build'), {recursive: true});
    fs.writeFileSync(path.join(project, 'packaging/build/old.deb'), '');
    const result = await getPackages();
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(JSON.parse(requests[0].body),
      {ref: 'some-branch', inputs: {build_number: '45'}});
    assert.strictEqual(requests.filter(r => r.method === 'POST').length, 1);
    assert.strictEqual(requests.filter(r => r.url === '/runs/7').length, 3);
    assert.deepStrictEqual(built(), ['VERSION', DEB, RPM, ARM_DEB, ARM_RPM].sort());
    assert.strictEqual(fs.readFileSync(path.join(project, 'packaging/build', DEB), 'utf8'), 'the deb');
  });

  it('gives the token only to GitHub, and does not print it', async function() {
    const result = await getPackages();
    assert.strictEqual(result.status, 0, result.stderr);
    for (const request of requests)
      assert.strictEqual(request.auth, request.storage ? undefined : 'Bearer the-token');
    assert.strictEqual(requests.filter(r => r.storage).length, 4);
    assert.ok(!(result.stdout + result.stderr).includes('the-token'));
  });

  for (const conclusion of ['failure', 'cancelled', 'timed_out']) {
    it(`gets nothing if the run ends with ${conclusion}`, async function() {
      github.states = [['completed', conclusion]];
      const result = await getPackages();
      assert.notStrictEqual(result.status, 0);
      assert.ok(result.stdout.includes(conclusion));
      assert.deepStrictEqual(built(), []);
    });
  }

  it('cancels the run and stops if the branch has a newer commit', async function() {
    github.sha = 'f'.repeat(40);
    const result = await getPackages();
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /has moved on/);
    assert.ok(requests.some(r => r.method === 'POST' && r.url === '/runs/7/cancel'));
    assert.deepStrictEqual(built(), []);
  });

  it('stops if a package has another version', async function() {
    github.artifacts['rpm-x64'] = zip('rpm2', {'shiny-server-1.2.3.0-x86_64.rpm': '', VERSION: '1.2.3.0\n'});
    const result = await getPackages();
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /Expected shiny-server-1\.2\.3\.45-x86_64\.rpm/);
  });

  it('stops if a package is missing', async function() {
    delete github.artifacts['rpm-x64'];
    assert.notStrictEqual((await getPackages()).status, 0);
  });
});
