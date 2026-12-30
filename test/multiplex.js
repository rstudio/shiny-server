/*
 * test/multiplex.js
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

var assert = require('assert');
var EventEmitter = require('events').EventEmitter;
var MultiplexSocket = require('../dist/proxy/multiplex');

describe('MultiplexSocket', function() {
  it('keeps channels in a table with no inherited properties', function() {
    var conn = new EventEmitter();
    var socket = new MultiplexSocket(conn);
    assert.strictEqual('constructor' in socket.$channels, false);

    // The table is replaced when the physical connection closes.
    conn.emit('close');
    assert.strictEqual('constructor' in socket.$channels, false);
  });
});
