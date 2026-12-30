/*
 * test/permissions.ts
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
var rewire = require('rewire');

describe('permissions', function() {
  describe('when the process user has no account', function() {
    // As with `docker run --user 12345`: os.userInfo() throws.
    var permissions;

    beforeEach(function() {
      permissions = rewire('../dist/core/permissions');
      permissions.__set__('userDb', {
        getCurrentUser: function() {
          throw new Error('ENOENT: no such file or directory, uv_os_get_passwd');
        }
      });
      permissions.__set__('isSuperuser', function() { return false; });
    });

    it('has no process user name', function() {
      assert.strictEqual(permissions.getProcessUser(), undefined);
    });

    it('cannot run apps as another account', function() {
      assert.strictEqual(permissions.canRunAs('shiny'), false);
    });
  });
});
