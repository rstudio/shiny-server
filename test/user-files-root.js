/*
 * test/user-files-root.js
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

// What the helper process of lib/core/user-files.ts can open as another user.
// Needs root on Linux; skipped anywhere else. `npm run test:root` runs it in
// Docker.

const assert = require('assert');
const child_process = require('child_process');
const fs = require('fs');
const path = require('path');
const { UserFiles } = require('../lib/core/user-files');
const support = require('./support/read-as-user');

const EXTRA_GID = 4242;  // Nobody is in this group.

describe('user-files (Linux, as root)', function() {
  let files, nobody, dir;

  before(function() {
    if (process.platform !== 'linux' || process.getuid() !== 0)
      this.skip();
    const id = flag => Number(child_process.execFileSync('id', [flag, 'nobody']));
    nobody = {uid: id('-u'), gid: id('-g'), groups: [id('-g')]};
    files = new UserFiles();
  });

  after(function() {
    if (files) files.stop();
  });

  beforeEach(function() {
    dir = support.makeFixture(d => fs.chmodSync(d, 0o755));
  });

  afterEach(function() {
    support.removeFixture(dir);
  });

  function make(name, mode, uid, gid) {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, 'content');
    fs.chownSync(p, uid, gid);
    fs.chmodSync(p, mode);
    return p;
  }

  async function read(p, user) {
    const { file, stat } = await files.open(user || nobody, p);
    const data = await files.read(file, stat.size + 1, 0);
    await files.close(file);
    return Buffer.from(data).toString();
  }

  function refuses(p, user) {
    return assert.rejects(read(p, user), {code: 'EACCES'});
  }

  it("reads the user's own file", async function() {
    assert.strictEqual(await read(make('own', 0o600, nobody.uid, 0)), 'content');
  });

  it('refuses a file only root can read, also through links', async function() {
    const secret = make('secret', 0o600, 0, 0);
    fs.symlinkSync(secret, path.join(dir, 'symlink'));
    fs.linkSync(secret, path.join(dir, 'hardlink'));
    for (const name of ['secret', 'symlink', 'hardlink'])
      await refuses(path.join(dir, name));
    await refuses('/etc/shadow');
  });

  it('refuses a public file in a folder the user cannot enter', async function() {
    const p = make('closed/public', 0o644, 0, 0);
    fs.chmodSync(path.dirname(p), 0o700);
    await refuses(p);
  });

  it('applies the groups it is given, and only for that request', async function() {
    const p = make('group', 0o640, 0, EXTRA_GID);
    const member = Object.assign({}, nobody, {groups: [nobody.gid, EXTRA_GID]});
    await refuses(p);
    assert.strictEqual(await read(p, member), 'content');
    await refuses(p);
    // As the primary group, too.
    assert.strictEqual(await read(p, {uid: nobody.uid, gid: EXTRA_GID, groups: []}), 'content');
  });

  it('does not mix up users in requests made at once', async function() {
    const users = [nobody, {uid: 1, gid: 1, groups: [1]}, {uid: 0, gid: 0, groups: [0]}];
    const own = users.map(({uid}) => make('of-' + uid, 0o600, uid, 0));
    const jobs = [];
    for (let i = 0; i < 300; i++) {
      const [who, whose] = [i % 3, Math.floor(i / 3) % 3];
      jobs.push(read(own[whose], users[who]).then(() => true, () => false)
        .then(allowed => assert.strictEqual(allowed, who === whose || users[who].uid === 0)));
    }
    await Promise.all(jobs);
  });

  it('is root again after a request, and never changes the server', async function() {
    await refuses('/etc/shadow');
    const ids = pid => fs.readFileSync(`/proc/${pid}/status`, 'utf8')
      .split('\n').filter(line => /^(Uid|Gid|Groups|CapEff):/.test(line));
    assert.deepStrictEqual(ids(files.helpers[0].process.pid), ids('self'));
    assert.strictEqual(process.geteuid(), 0);
  });

  it('refuses files that the helper itself has open', async function() {
    // Only one, so that the next requests go to the one with the file.
    files.stop();
    files = new UserFiles(10000, 1);
    const p = make('closed/open', 0o644, 0, 0);
    fs.chmodSync(path.dirname(p), 0o700);
    const { file } = await files.open({uid: 0, gid: 0, groups: [0]}, p);
    // Whether one of the helper's descriptors gives `user` that file.
    async function finds(user) {
      for (let fd = 0; fd < 64; fd++) {
        const text = await read(`/proc/self/fd/${fd}`, user).catch(() => null);
        if (text === 'content') return true;
      }
      return false;
    }
    assert.strictEqual(await finds({uid: 0, gid: 0, groups: [0]}), true);
    assert.strictEqual(await finds(nobody), false);
    await refuses('/proc/self/maps');
    await files.close(file);
  });

  it("refuses to work if the kernel is told to keep root's powers", function() {
    const p = make('secret', 0o600, 0, 0);
    const script = `const { UserFiles } = require(process.argv[1]);
      const files = new UserFiles();
      files.open(JSON.parse(process.argv[2]), process.argv[3])
        .then(() => 'opened', err => err.code)
        .then(result => { console.log(result); files.stop(); });`;
    const result = child_process.spawnSync('setpriv',
      ['--securebits', '+no_setuid_fixup', process.execPath, '-e', script,
        require.resolve('../lib/core/user-files'), JSON.stringify(nobody), p],
      {encoding: 'utf8', timeout: 15000});
    assert.strictEqual(result.stdout, 'EPERM\n', result.stderr);
  });

  it("does not wait for a writer to the user's FIFO", async function() {
    const p = path.join(dir, 'fifo');
    support.mkfifo(p);
    fs.chownSync(p, nobody.uid, 0);
    const { file } = await files.open(nobody, p);
    await files.close(file);
  });

  it('opens names that are not valid UTF-8 on the way', async function() {
    const odd = Buffer.concat([Buffer.from(dir + '/'), Buffer.from([0xe9])]);
    fs.mkdirSync(odd);
    fs.writeFileSync(Buffer.concat([odd, Buffer.from('/a')]), 'content');
    fs.symlinkSync(odd, path.join(dir, 'link'));
    assert.strictEqual(await read(path.join(dir, 'link/a')), 'content');
  });

  it('forgets the files of a helper that was replaced', async function() {
    const p = make('own', 0o600, nobody.uid, 0);
    const { file } = await files.open(nobody, p);
    files.stop();
    await assert.rejects(files.read(file, 10, 0), {code: 'EBADF'});
    const next = await files.open(nobody, p);
    assert.notStrictEqual(next.file, file);
    await files.close(next.file);
  });

  it('creates, writes and deletes a log as the user', async function() {
    fs.mkdirSync(path.join(dir, 'log'));
    const p = path.join(dir, 'log', 'app.log');
    const user = {uid: nobody.uid, gid: nobody.gid, groups: nobody.groups};
    await assert.rejects(files.createLog(user, p, 0o640), {code: 'EACCES'});
    fs.chownSync(path.dirname(p), nobody.uid, nobody.gid);

    const { file } = await files.createLog(user, p, 0o640);
    await files.write(file, Buffer.from('one\n'));
    await files.write(file, Buffer.from('two\n'));
    await files.close(file);
    assert.strictEqual(fs.readFileSync(p, 'utf8'), 'one\ntwo\n');
    const stat = fs.statSync(p);
    assert.deepStrictEqual([stat.uid, stat.gid, stat.mode & 0o777],
      [nobody.uid, nobody.gid, 0o640]);

    await assert.rejects(files.createLog(user, p, 0o640), {code: 'EEXIST'});
    await files.unlink(user, p);
    assert.ok(!fs.existsSync(p));
  });

  it("does not delete root's file through a linked folder", async function() {
    const p = make('roots/file', 0o644, 0, 0);
    fs.symlinkSync(path.dirname(p), path.join(dir, 'link'));
    await assert.rejects(files.unlink(nobody, path.join(dir, 'link/file')), {code: 'EACCES'});
    assert.ok(fs.existsSync(p));
  });
});
