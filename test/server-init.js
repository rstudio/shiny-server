/*
 * test/server-init.js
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
const assert = require('assert');
const sinon = require('sinon');
const rewire = require('rewire');

describe('createServer_p', function() {
  it('hangs up on a WebSocket that arrives before the config is read', async function() {
    const server_init = rewire('../dist/server-init');
    const Server = server_init.__get__('Server');
    let server;
    server_init.__set__('Server', function() {
      return server = new Server();
    });

    const started = server_init.createServer_p('/no/such/file.conf');
    const socket = {end: sinon.spy()};
    server.emit('upgrade', {}, socket, Buffer.alloc(0));
    sinon.assert.calledOnce(socket.end);
    await assert.rejects(Promise.resolve(started), {code: 'ENOENT'});
  });
});
