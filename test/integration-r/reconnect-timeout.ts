/*
 * test/integration-r/reconnect-timeout.ts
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

// The browser-side settings that a real R Shiny, R Markdown and Python Shiny
// app put in their page, with and without reconnect_timeout.
//
// Each kind is skipped if what it needs is missing. For Python Shiny that is
// the virtual environment of dev/apps/py-hello:
//   uv sync --project dev/apps/py-hello

var assert = require('assert');
var child_process = require('child_process');
var path = require('path');
var vm = require('vm');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');

var ROOT = testConfig.projectRoot;
var PY_HELLO = path.join(ROOT, 'dev', 'apps', 'py-hello');
var PY_VENV = path.join(PY_HELLO, '.venv');

function hasRPackages(names) {
  // With the environment a worker gets; see hasShiny in real-app.js.
  return child_process.spawnSync('Rscript', ['-e',
    'quit(status = if (all(vapply(c(' + names.map(JSON.stringify) + '), ' +
    'requireNamespace, NA, quietly = TRUE))) 0 else 1)'
  ], {
    timeout: 60000,
    env: {HOME: process.env.HOME, LANG: process.env.LANG, PATH: process.env.PATH}
  }).status === 0;
}

function hasPyShiny() {
  return child_process.spawnSync(path.join(PY_VENV, 'bin', 'python'),
    ['-c', 'import shiny, uvicorn'], {timeout: 60000}).status === 0;
}

var KINDS = [
  {
    name: 'R Shiny',
    available: function() { return hasRPackages(['shiny']); },
    files: {
      'site/app/app.R': 'shiny::shinyApp(shiny::fluidPage("hi"), function(input, output) {})\n'
    }
  },
  {
    name: 'R Markdown',
    available: function() { return hasRPackages(['shiny', 'rmarkdown']); },
    files: {
      'site/app/index.Rmd': '---\ntitle: hi\noutput: html_document\nruntime: shiny\n---\n\nhi\n'
    }
  },
  {
    name: 'Python Shiny',
    available: hasPyShiny,
    preamble: 'python ' + PY_VENV + ';',
    files: {
      'site/app/app.py': 'from shiny import App, ui\n' +
        'app = App(ui.page_fluid("hi"), lambda input, output, session: None)\n'
    }
  }
];

describe('browser settings of a real app', function() {
  this.timeout(120000);

  KINDS.forEach(function(kind) {
    describe(kind.name, function() {
      var server;

      before(function() {
        if (!kind.available()) {
          console.warn('\n  SKIPPING ' + kind.name + ': not installed.\n');
          this.skip();
        }
      });

      afterEach(function() {
        var s = server;
        server = null;
        return s && s.stop_p();
      });

      /** The text of the preShinyInit() call in the app's page. */
      function initCall_p(directives) {
        return Promise.resolve(testServer.start_p(testConfig.siteDirConfig({
          preamble: ['bookmark_state_dir $DIR/bookmarks;', kind.preamble || '',
            directives].join('\n'),
          locationBody: '    app_init_timeout 90;'
        }), {
          worker: false,
          files: Object.assign({'bookmarks/.keep': ''}, kind.files)
        })).then(function(s) {
          server = s;
          return server.get_p('/app/', {timeout: 110000});
        }).then(function(r) {
          assert.strictEqual(r.status, 200, r.body);
          var m = /preShinyInit\(.*?\);/.exec(r.body);
          assert.ok(m, 'no preShinyInit() call in the page: ' + r.body);
          return m[0];
        });
      }

      it('are the same as before when reconnect_timeout is absent', function() {
        return initCall_p('').then(function(call) {
          assert.strictEqual(call,
            'preShinyInit({reconnect:true,disableProtocols:[],token:true});');
        });
      });

      // 2147483 is the largest value allowed.
      [100, 2147483].forEach(function(seconds) {
        it('have the window from reconnect_timeout ' + seconds, function() {
          return initCall_p('reconnect_timeout ' + seconds + ';').then(function(call) {
            var options;
            vm.runInNewContext(call, {preShinyInit: function(o) { options = o; }});
            assert.strictEqual(options.reconnectTimeout, seconds * 1000);
            assert.strictEqual(options.reconnect, true);
            assert.strictEqual(options.token, true);
            assert.ok(call.includes('reconnectTimeout:' + seconds * 1000), call);
          });
        });
      });
    });
  });
});
