/*
 * test/dev-apps.js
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
var fs = require('fs');
var path = require('path');

describe('the py-hello sample app', function() {
  it('locks meteorjson and not orjson', function() {
    // shiny still asks for orjson in the browser (Emscripten). uv locks that too,
    // unless `environments` in pyproject.toml leaves the browser out.
    var lock = fs.readFileSync(
      path.join(__dirname, '../dev/apps/py-hello/uv.lock'), 'utf8');
    var names = Array.from(lock.matchAll(/^name = "(.+)"$/gm), m => m[1]);
    assert.ok(names.includes('meteorjson'));
    assert.ok(!names.includes('orjson'));
  });
});
