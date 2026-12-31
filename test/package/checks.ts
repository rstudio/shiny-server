/*
 * test/package/checks.ts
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

// Checks a running, installed Shiny Server from the outside, as a browser
// would. test/package/check.sh sets up the server and runs this with the
// Node.js that comes with the package, so it uses nothing but Node.js itself.
//
//   node checks.ts apps              everything about apps
//   node checks.ts version <version>  an app loads, from that server version

const assert = require('assert');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const fs = require('fs');

const HOST = '127.0.0.1:3838';
const BOOKMARKS = '/var/lib/shiny-server/pkg-check-bookmarks';
// Starting R on a busy CI machine is slow.
const TIMEOUT = 90000;

async function get(path) {
  const res = await fetch(`http://${HOST}${path}`,
    { signal: AbortSignal.timeout(TIMEOUT) });
  return { status: res.status, body: await res.text() };
}

async function getPage(path) {
  const page = await get(path);
  assert.strictEqual(page.status, 200, `${path} gave ${page.status}`);
  return page.body;
}

/**
 * One browser session with an app: loads the page, then opens the live
 * connection. For the message format, see test/support/sockjs-client.ts.
 */
class Session {
  values: Record<string, any>;
  problem: string | null;
  ws: WebSocket;
  isOpen?: boolean;

  static async open(path, outputs, inputs = {}) {
    await getPage(path);
    const token = (await getPage(path + '__token__')).trim();
    const id = crypto.randomBytes(8).toString('hex');
    const session = new Session();
    session.values = {};
    session.problem = null;
    session.ws = new WebSocket(
      `ws://${HOST}${path}__sockjs__/t=${token}/000/${id}/websocket`);
    session.ws.onmessage = (event) => session.receive(event.data);
    session.ws.onclose = () => { session.problem ||= 'the connection closed'; };
    await session.until(() => session.isOpen, `${path} to connect`);

    session.send('0|o|');
    const data = {
      ...inputs,
      '.clientdata_url_protocol': 'http:',
      '.clientdata_url_hostname': '127.0.0.1',
      '.clientdata_url_port': '3838',
      '.clientdata_url_pathname': path,
      '.clientdata_url_search': '',
      '.clientdata_url_hash_initial': ''
    };
    for (const name of outputs)
      data[`.clientdata_output_${name}_hidden`] = false;
    session.send('0|m|' + JSON.stringify({ method: 'init', data }));
    return session;
  }

  send(message) {
    this.ws.send(JSON.stringify([message]));
  }

  setInputs(data) {
    this.send('0|m|' + JSON.stringify({ method: 'update', data }));
  }

  receive(frame) {
    if (frame[0] === 'o')
      this.isOpen = true;
    if (frame[0] === 'c')
      this.problem = `the server closed the connection: ${frame}`;
    if (frame[0] !== 'a')
      return;
    for (const message of JSON.parse(frame.slice(1))) {
      const [, method, payload] = /^\d+\|(\w)\|([^]*)$/.exec(message);
      if (method === 'c')
        this.problem = `the app closed the connection: ${payload}`;
      if (method !== 'm')
        continue;
      const { values, errors } = JSON.parse(payload);
      Object.assign(this.values, values);
      if (errors && Object.keys(errors).length)
        this.problem = `the app gave an error: ${JSON.stringify(errors)}`;
    }
  }

  async until(done, what) {
    const deadline = Date.now() + TIMEOUT;
    while (!done()) {
      if (this.problem)
        throw new Error(`Waited for ${what}, but ${this.problem}`);
      if (Date.now() > deadline)
        throw new Error(`Gave up waiting for ${what}. Got these values: ` +
          JSON.stringify(this.values));
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  /** Waits until the app has sent an output, and returns it. */
  async output(name) {
    await this.until(() => this.values[name], `output "${name}"`);
    return this.values[name];
  }

  close() {
    this.ws.close();
  }
}

/** Opens the hello app, runs `use` with the session, and closes it. */
async function withHello(path, use) {
  const session = await Session.open(path,
    ['doubled', 'pid', 'version', 'saved'],
    { 'n:shiny.number': 1, 'save:shiny.action': 0 });
  try {
    return await use(session);
  } finally {
    session.close();
  }
}

function uidOf(user) {
  return Number(execFileSync('id', ['-u', user], { encoding: 'utf8' }));
}

/** Checks the account of the R process behind an app, by asking the system. */
async function assertRunsAs(session, user) {
  const pid = await session.output('pid');
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  assert.match(status, /^Name:\s+R$/m);
  // Real, effective, saved and file system id.
  const uids = /^Uid:\s+(.*)$/m.exec(status)[1].split(/\s+/).map(Number);
  assert.deepStrictEqual(uids, Array(4).fill(uidOf(user)),
    `the app should run as ${user}`);
}

const APP_CHECKS = {
  'an app loads and responds to a changed input': () =>
    withHello('/hello/', async (session) => {
      await session.until(() => session.values.doubled === '2', 'doubled = 2');
      session.setInputs({ 'n:shiny.number': 21 });
      await session.until(() => session.values.doubled === '42',
        'doubled = 42');
    }),

  'the app runs as shiny': () =>
    withHello('/hello/', (session) => assertRunsAs(session, 'shiny')),

  'user_dirs: an app in a home directory runs as the run_as account': () =>
    withHello('/users/pkg-alice/hello/',
      (session) => assertRunsAs(session, 'shiny')),

  'user_dirs: with :HOME_USER:, it runs as its owner': () =>
    withHello('/own/pkg-alice/hello/',
      (session) => assertRunsAs(session, 'pkg-alice')),

  'members_of: the app of a user in the group loads': () =>
    withHello('/team/pkg-alice/hello/', (session) => session.output('doubled')),

  'members_of: the app of a user who is not gets a 404': async () => {
    // Without members_of it loads, so the 404 is because of the group.
    await getPage('/users/pkg-bob/hello/');
    assert.strictEqual((await get('/team/pkg-bob/hello/')).status, 404);
  },

  'a bookmark can be saved and opened again': () =>
    withHello('/own/pkg-alice/hello/', async (session) => {
      session.setInputs({ 'n:shiny.number': 1234 });
      await session.until(() => session.values.doubled === '2468',
        'doubled = 2468');
      session.setInputs({ 'save:shiny.action': 1 });
      const url = new URL(await session.output('saved'));
      assert.match(url.search, /_state_id_=/);
      const input = /<input[^>]*id="n"[^>]*>/;
      assert.match(input.exec(await getPage(url.pathname))[0], /value="1"/);
      assert.match(input.exec(await getPage(url.pathname + url.search))[0],
        /value="1234"/);
    }),

  'the bookmark folder is private to the user': async () => {
    const stat = fs.statSync(BOOKMARKS + '/pkg-alice');
    assert.strictEqual(stat.uid, uidOf('pkg-alice'));
    assert.strictEqual((stat.mode & 0o7777).toString(8), '700');
  },

  'an R Markdown document opens, made by the pandoc in the package':
    async () => {
      const session = await Session.open('/doc/', ['__reactivedoc__']);
      try {
        // Pandoc can start a new line at any space.
        const doc = JSON.stringify(await session.output('__reactivedoc__'))
          .replaceAll('\\n', ' ');
        assert.match(doc, /Made by pandoc in/);
        assert.match(doc, /\/opt\/shiny-server\/ext\/pandoc/);
        // Pandoc turns "[@check]" into this.
        assert.match(doc, /\(Someone 2001\)/);
      } finally {
        session.close();
      }
    }
};

function versionChecks(version) {
  return {
    [`an app loads, from version ${version}`]: () =>
      withHello('/hello/', async (session) => {
        assert.strictEqual(await session.output('version'), version);
      })
  };
}

async function main([what, version]) {
  const checks = what === 'apps' ? APP_CHECKS : versionChecks(version);
  let failed = false;
  for (const [name, check] of Object.entries(checks)) {
    try {
      await check();
      console.log(`ok    ${name}`);
    } catch (err) {
      failed = true;
      console.log(`FAIL  ${name}\n      ${err.message}`);
    }
  }
  // Not process.exitCode: an open connection would keep this running.
  process.exit(failed ? 1 : 0);
}

main(process.argv.slice(2) as [string, string]);
