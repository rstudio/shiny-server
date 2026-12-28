/*
 * test/fonts.js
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

// The fonts in assets/fonts are cut-down copies of Adobe's Source Sans Pro and
// Source Code Pro. Their license (assets/fonts/LICENSE.txt) lets us ship them if
// they don't use the name "Source", and keep their copyright and license.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');

var ROOT = path.join(__dirname, '..');
var FONT_DIR = path.join(ROOT, 'assets/fonts');

// The files that Google's stylesheets gave for these pages.
var FONTS = {
  'shiny-server-text-regular.woff2': ['Shiny Server Text', 'Regular'],
  'shiny-server-text-italic.woff2': ['Shiny Server Text', 'Italic'],
  'shiny-server-text-bold.woff2': ['Shiny Server Text', 'Bold'],
  'shiny-server-text-bold-italic.woff2': ['Shiny Server Text', 'Bold Italic'],
  'shiny-server-code-regular.woff2': ['Shiny Server Code', 'Regular']
};

// Reads the names inside a WOFF2 file: https://www.w3.org/TR/WOFF2/
// Returns a list of {id, text}.
function readNames(file) {
  var buf = fs.readFileSync(file);
  assert.strictEqual(buf.toString('latin1', 0, 4), 'wOF2');
  var numTables = buf.readUInt16BE(12);
  var compressedSize = buf.readUInt32BE(20);
  var pos = 48;

  function base128() {
    var value = 0, byte;
    do {
      byte = buf[pos++];
      value = value * 128 + (byte & 0x7f);
    } while (byte & 0x80);
    return value;
  }

  var NAME = 5, GLYF = 10, LOCA = 11; // places in the format's list of tables
  var offset = 0, nameAt = null;
  for (var i = 0; i < numTables; i++) {
    var flags = buf[pos++];
    var tag = flags & 0x3f;
    var transform = flags >> 6;
    if (tag === 0x3f)
      pos += 4;
    var length = base128();
    var isGlyphs = tag === GLYF || tag === LOCA;
    if (isGlyphs ? transform !== 3 : transform !== 0)
      length = base128();
    if (tag === NAME)
      nameAt = offset;
    offset += length;
  }
  assert.notStrictEqual(nameAt, null, 'no name table in ' + file);

  var table = zlib.brotliDecompressSync(
    buf.subarray(pos, pos + compressedSize)).subarray(nameAt);
  var strings = table.readUInt16BE(4);
  var names = [];
  for (var j = 0; j < table.readUInt16BE(2); j++) {
    var rec = 6 + j * 12;
    assert.strictEqual(table.readUInt16BE(rec), 3, 'expected Windows names only');
    var start = strings + table.readUInt16BE(rec + 10);
    var utf16 = Buffer.from(
      table.subarray(start, start + table.readUInt16BE(rec + 8))).swap16();
    names.push({id: table.readUInt16BE(rec + 6), text: utf16.toString('utf16le')});
  }
  return names;
}

describe('bundled fonts', function() {
  it('are the ones this test knows', function() {
    var found = fs.readdirSync(FONT_DIR).filter(function(name) {
      return /\.(woff2?|ttf|otf)$/.test(name);
    });
    assert.deepStrictEqual(found.sort(), Object.keys(FONTS).sort());
  });

  Object.keys(FONTS).forEach(function(file) {
    describe(file, function() {
      var names;
      function name(id) {
        var match = names.filter(function(n) { return n.id === id; });
        assert.strictEqual(match.length, 1, 'expected one name with id ' + id);
        return match[0].text;
      }

      before(function() { names = readNames(path.join(FONT_DIR, file)); });

      it('has our name, not the reserved name "Source"', function() {
        assert.strictEqual(name(1), FONTS[file][0]);
        assert.strictEqual(name(2), FONTS[file][1]);
        // Only these may say "Source": the copyright, the trademark notice, and
        // the description, which says what the font was made from.
        var MAY_SAY_SOURCE = [0, 7, 10];
        names.forEach(function(n) {
          if (MAY_SAY_SOURCE.indexOf(n.id) === -1)
            assert.ok(!/source/i.test(n.text), 'name ' + n.id + ': ' + n.text);
        });
      });

      it('keeps the copyright and the license, and says it was changed', function() {
        assert.match(name(0), /Adobe.*Reserved Font Name .Source/);
        assert.match(name(13), /SIL Open Font License, Version 1\.1/);
        assert.match(name(10), /^Modified version of Source (Sans|Code) Pro/);
      });
    });
  });

  it('ship with their license', function() {
    [path.join(FONT_DIR, 'LICENSE.txt'), path.join(ROOT, 'NOTICE.md')]
    .forEach(function(file) {
      var text = fs.readFileSync(file, 'utf8');
      assert.match(text, /Adobe.*with Reserved Font Name 'Source'/);
      assert.match(text, /SIL OPEN FONT LICENSE Version 1\.1/);
      assert.match(text, /must be distributed entirely under this license/);
    });
  });
});
