/*
 * test/integration-r/app-folders.ts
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

// What Shiny Server runs for a folder, by the files in it: the tables of
// docs/app-folders.md. Keep them in sync. (Most Python rows are in
// test/router.ts.) The routers make part of the choice, and R/SockJSAdapter.R,
// shiny::runApp() and rmarkdown::run() the rest, so only real R processes can
// test it. Like real-app.js, this is part of `npm run test:r` only. It also
// needs the `rmarkdown` package and pandoc.

var assert = require('assert');
var child_process = require('child_process');
var fs = require('fs');
var os = require('os');
var path = require('path');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');
var sockjsClient = require('../support/sockjs-client.ts');

/** True if a worker, which gets only these variables, could render an Rmd. */
function canRender() {
  var result = child_process.spawnSync('Rscript', ['-e',
    'quit(status = if (requireNamespace("shiny", quietly = TRUE) && ' +
    'requireNamespace("rmarkdown", quietly = TRUE) && ' +
    'rmarkdown::pandoc_available()) 0 else 1)'
  ], {
    timeout: 60000,
    env: {
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      PATH: process.env.PATH,
      RSTUDIO_PANDOC: path.join(testConfig.projectRoot, 'ext', 'pandoc')
    }
  });
  return result.status === 0;
}

function lines(...text: string[]) {
  return text.join('\n') + '\n';
}

var SERVER_R = lines(
  'function(input, output) {',
  '  output$t <- renderText("from server.R")',
  '}');

/** A document with the output that SERVER_R fills in. */
function doc(marker, header) {
  return lines('---', 'title: Test', header, '---', '', marker, '',
    '```{r, echo=FALSE}', 'textOutput("t")', '```');
}

/** A Quarto document with Python code. */
function pyDoc(header) {
  return lines('---', 'title: Test', header, '---', '', '```{python}',
    'from shiny import ui', '```');
}

// What rendering a prerendered document leaves behind, cut down to what
// rmarkdown reads.
var RENDERED = lines(
  '<!DOCTYPE html>', '<html><head><title>Test</title></head><body>',
  '<p>doc-rendered</p><div id="t" class="shiny-text-output"></div>',
  '<script type="application/shiny-prerendered" data-context="dependencies">',
  '{"type":"list","attributes":{},"value":[]}',
  '</script>', '</body></html>');

var RENDERED_WITH_SERVER = RENDERED +
  '<script type="application/shiny-prerendered" data-context="server">\n1\n' +
  '</script>\n';

var NO_APP_PY = /foo\.qmd looks like a Shiny document with Python code[^]*Error/;

var NO_UI = /No UI defined/;

// The connection to a document that isn't prerendered sends its content.
var FROM_SERVER_R = /"t":"from server\.R"/;

var APP_R = 'shinyApp(fluidPage("from app.R"), function(input, output) {})\n';

// `page` is what the page must have. `live` is what the app must send once
// connected, if anything. `log` is what the app's log must have, if anything, and
// `notLog` what it must not have.
// Without `noServer`, the folder also has SERVER_R, unless `files` has its own
// server.R.
var APPS = [
  {
    name: 'runs app.R', dir: 'only-app-r', noServer: true,
    page: /from app\.R/, files: {'app.R': APP_R}
  },
  {
    // These two only show something where file names are case-sensitive, as on
    // Linux.
    name: 'runs app.r', dir: 'only-app-r-lower', noServer: true,
    page: /from app\.R/, files: {'app.r': APP_R}
  },
  {
    name: 'runs server.r with ui.r', dir: 'server-ui-lower', noServer: true,
    page: /from ui\.R/, live: FROM_SERVER_R,
    files: {
      'server.r': SERVER_R,
      'ui.r': 'fluidPage(h1("from ui.R"), textOutput("t"))\n'
    }
  },
  {
    name: 'prefers server.R to app.R', dir: 'server-ui-app',
    page: /from ui\.R/, live: FROM_SERVER_R,
    files: {
      'app.R': APP_R,
      'ui.R': 'fluidPage(h1("from ui.R"), textOutput("t"))\n'
    }
  },
  {
    name: 'prefers ui.R to www/index.html', dir: 'ui-r-www',
    page: /from ui\.R/, live: FROM_SERVER_R,
    files: {
      'ui.R': 'fluidPage(h1("from ui.R"), textOutput("t"))\n',
      'www/index.html': '<html><head></head><body>from www</body></html>\n'
    }
  },
  {
    name: 'prefers www/index.html to app.R', dir: 'www-app-r',
    page: /from www/,
    files: {
      'app.R': APP_R,
      'www/index.html': '<html><head></head><body>from www</body></html>\n'
    }
  },
  {
    name: 'prefers app.R to app.py', dir: 'app-r-app-py', noServer: true,
    page: /from app\.R/, files: {'app.R': APP_R, 'app.py': ''}
  },
  {
    name: 'runs a prerendered document with its own server code',
    dir: 'own-server', noServer: true,
    page: /doc-own/, live: FROM_SERVER_R,
    files: {
      'foo.Rmd': doc('doc-own', 'runtime: shinyrmd') + lines('',
        '```{r, context="server"}',
        'output$t <- renderText("from server.R")', '```')
    }
  },
  {
    name: 'renders a "runtime: shiny" document',
    dir: 'runtime-shiny', noServer: true,
    page: /__reactivedoc__/, live: /doc-foo/,
    files: {'foo.Rmd': doc('doc-foo', 'runtime: shiny')}
  },
  {
    name: 'renders a plain .Rmd', dir: 'plain-rmd', noServer: true,
    page: /__reactivedoc__/, live: /doc-foo/,
    files: {'foo.Rmd': doc('doc-foo', 'author: me')}
  },
  {
    name: 'renders a plain .qmd, not using the rendered page',
    dir: 'plain-qmd', noServer: true,
    page: /__reactivedoc__/, live: /doc-foo/,
    files: {
      'index.qmd': doc('doc-foo', 'author: me'),
      'index.html': '<html>rendered by quarto</html>'
    }
  },
  {
    name: 'opens index.Rmd if there are several documents', dir: 'index-rmd',
    noServer: true, page: /__reactivedoc__/, live: /doc-index/,
    files: {
      'a.Rmd': doc('doc-a', 'runtime: shiny'),
      'index.Rmd': doc('doc-index', 'author: me'),
      'index.html': '<html>static page</html>'
    }
  },
  {
    name: 'opens the other documents at their own URL', dir: 'by-name',
    url: 'a.Rmd', noServer: true, page: /__reactivedoc__/, live: /doc-a/,
    files: {
      'a.Rmd': doc('doc-a', 'author: me'),
      'index.Rmd': doc('doc-index', 'author: me')
    }
  },
  {
    name: 'opens a prerendered main document at the URL of the others, too',
    dir: 'by-name-prerendered', url: 'a.Rmd', noServer: true,
    page: /doc-rendered/,
    files: {
      'a.Rmd': doc('doc-a', 'author: me'),
      'index.qmd': doc('not rendered', 'server: shiny'),
      'index.html': RENDERED_WITH_SERVER
    }
  },
  {
    name: 'opens index.html if documents have other names', dir: 'index-html',
    noServer: true, page: /static page/,
    files: {
      'foo.Rmd': doc('doc-foo', 'author: me'),
      'index.html': '<html>static page</html>'
    }
  },
  {
    name: 'fails for a Shiny .qmd that is not rendered', dir: 'not-rendered',
    noServer: true, page: /The application failed to start/,
    files: {'foo.qmd': doc('doc-foo', 'server: shiny')}
  },
  {
    name: 'says how to get the missing app.py of a Quarto document',
    dir: 'python-qmd', noServer: true, page: /The application failed to start/,
    log: NO_APP_PY,
    files: {'foo.qmd': pyDoc('server: shiny')}
  },
  {
    name: 'says so if only the .html file was copied',
    dir: 'python-qmd-html', noServer: true, page: /The application failed to start/,
    log: NO_APP_PY,
    files: {
      'foo.qmd': pyDoc('server:\n  type: shiny'),
      'foo.html': '<html>rendered by quarto</html>'
    }
  },
  {
    name: 'says so for the Shiny document among several',
    dir: 'python-qmd-several', noServer: true, page: /The application failed to start/,
    log: NO_APP_PY,
    files: {
      'a.qmd': doc('doc-a', 'author: me'), 'foo.qmd': pyDoc('server: shiny')
    }
  },
  {
    name: 'runs a rendered Quarto document with R and Python code',
    dir: 'r-python-qmd', noServer: true, page: /doc-rendered/,
    files: {
      'index.qmd': pyDoc('server: shiny') + lines('', '```{r}', '1', '```'),
      'index.html': RENDERED_WITH_SERVER
    }
  },
  {
    // Quarto uses R for it if, for example, an included file has R code.
    name: 'runs a document with Python code that Quarto rendered with R',
    dir: 'python-by-r-qmd', noServer: true, page: /doc-rendered/,
    files: {
      'index.qmd': pyDoc('server: shiny'), 'index.html': RENDERED_WITH_SERVER
    }
  },
  {
    name: 'does not ask for app.py if the header has "engine: knitr"',
    dir: 'python-knitr-1', noServer: true,
    page: /The application failed to start/, log: /Error/, notLog: /app\.py/,
    files: {'foo.qmd': pyDoc('server: shiny\nengine: knitr')}
  },
  {
    name: 'does not ask for app.py if the header has "execute: engine: knitr"',
    dir: 'python-knitr-2', noServer: true,
    page: /The application failed to start/, log: /Error/, notLog: /app\.py/,
    files: {'foo.qmd': pyDoc('server: shiny\nexecute:\n  engine: knitr')}
  },
  {
    name: 'does not ask for app.py if the header has "knitr: true"',
    dir: 'python-knitr-3', noServer: true,
    page: /The application failed to start/, log: /Error/, notLog: /app\.py/,
    files: {'foo.qmd': pyDoc('server: shiny\nknitr: true')}
  },
  {
    name: 'says so for a main .qmd beside an .Rmd', dir: 'python-qmd-rmd',
    noServer: true, page: /The application failed to start/,
    log: /index\.qmd looks like a Shiny document with Python code/,
    files: {
      'index.qmd': pyDoc('server: shiny'), 'notes.Rmd': doc('notes', 'author: me')
    }
  },
  {
    name: 'does not ask for app.py for an .Rmd with Python code',
    dir: 'python-rmd', noServer: true,
    page: /The application failed to start/, log: /Error/, notLog: /app\.py/,
    files: {
      'foo.Rmd': pyDoc('server: shiny'), 'global.R': 'stop("no")\n'
    }
  },
  {
    name: 'logs the calls that failed in a document', dir: 'failed-calls',
    noServer: true, page: /The application failed to start/,
    log: /Calls:.*fails_here/,
    files: {
      'foo.Rmd': doc('doc-foo', 'runtime: shiny'),
      'global.R': 'fails_here <- function() stop("no")\nfails_here()\n'
    }
  },
  {
    name: 'runs a "runtime: shiny" document before one with Python code',
    dir: 'runtime-python-qmd', noServer: true, page: /__reactivedoc__/,
    files: {
      'a.qmd': doc('doc-a', 'runtime: shiny'), 'b.qmd': pyDoc('server: shiny')
    }
  },
  {
    name: 'renders a .qmd with Python code that is not for Shiny',
    dir: 'python-plain-qmd', noServer: true, page: /__reactivedoc__/,
    files: {'index.qmd': pyDoc('author: me')}
  },
  {
    name: 'serves a folder without an app as files', dir: 'files',
    noServer: true, page: /static page/,
    files: {'index.html': '<html>static page</html>'}
  },
  {
    name: 'does not run ui.R alone, or an app.R with another name',
    dir: 'not-an-app', noServer: true, page: /Index of/,
    files: {'ui.R': 'fluidPage()\n', 'myapp.R': APP_R, 'myapp.py': ''}
  },
  {
    name: 'uses ui.Rmd', dir: 'ui-rmd', page: /doc-ui/, live: FROM_SERVER_R,
    files: {'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd')}
  },
  {
    name: 'uses a rendered .Rmd in a folder that the app cannot change',
    dir: 'read-only', readOnly: true, page: /doc-rendered/, live: FROM_SERVER_R,
    files: {
      'ui.Rmd': doc('not rendered', 'runtime: shinyrmd'),
      'ui.html': RENDERED
    }
  },
  {
    name: 'fails there if the .Rmd is not rendered',
    dir: 'read-only-not-rendered', readOnly: true,
    page: /The application failed to start/,
    files: {'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd')}
  },
  {
    name: 'renders ui.Rmd even if there is a .qmd as well', dir: 'ui-rmd-qmd',
    page: /doc-ui/, live: FROM_SERVER_R,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd'),
      'notes.qmd': doc('doc-notes', 'author: me')
    }
  },
  {
    name: 'prefers index.Rmd to index.qmd', dir: 'rmd-and-qmd',
    page: /doc-rmd/, live: FROM_SERVER_R,
    files: {
      'index.qmd': doc('doc-qmd', 'server: shiny'),
      'index.Rmd': doc('doc-rmd', 'runtime: shinyrmd')
    }
  },
  {
    // This and the next five are how rmarkdown::run() does it.
    name: 'ignores server.R if the document has a setup chunk',
    dir: 'setup-chunk', page: /doc-ui/, live: /"values":\{\}/,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd') +
        lines('', '```{r setup, include=FALSE}', 'x <- 1', '```')
    }
  },
  {
    name: 'needs the server function at the end of server.R for a document',
    dir: 'server-not-last', page: /The application failed to start/,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd'),
      'server.R': 'shinyServer(' + SERVER_R.trim() + ')\nmessage("done")\n'
    }
  },
  {
    name: 'loads global.R for a document, which can source() others', dir: 'doc-global',
    page: /doc-ui/, live: /"t":"from global\.R"/,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd'),
      'global.R': 'source("R/helper.R")\n',
      'R/helper.R': 'g <- "from global.R"\n',
      'server.R': SERVER_R.replace('"from server.R"', 'g')
    }
  },
  {
    name: 'loads global.R after server.R for a document',
    dir: 'doc-global-late', page: /The application failed to start/,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd'),
      'global.R': 'g <- "from global.R"\n',
      'server.R': 'y <- g\n' + SERVER_R
    }
  },
  {
    name: 'does not load the R folder for a document', dir: 'doc-r-folder',
    page: /doc-ui/, live: /"errors":\{"t":/,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd'),
      'R/helper.R': 'helper <- function() "from R/"\n',
      'server.R': SERVER_R.replace('"from server.R"', 'helper()')
    }
  },
  {
    name: 'keeps www/ in the address for a document', dir: 'doc-www',
    url: 'www/a.txt', page: /^a file$/,
    files: {
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd'), 'www/a.txt': 'a file'
    }
  },
  {
    name: 'uses a document with another name', dir: 'other-name',
    page: /doc-foo/, live: FROM_SERVER_R,
    files: {'foo.Rmd': doc('doc-foo', 'runtime: shiny_prerendered')}
  },
  {
    name: 'uses "server: type: shiny"', dir: 'server-type',
    page: /doc-type/, live: FROM_SERVER_R,
    files: {'ui.Rmd': doc('doc-type', 'server:\n  type: shiny')}
  },
  {
    name: 'uses a rendered Quarto document', dir: 'quarto',
    page: /doc-rendered/, live: FROM_SERVER_R,
    files: {
      'index.qmd': doc('not rendered', 'server: shiny'),
      'index.html': RENDERED
    }
  },
  {
    name: 'uses the Shiny document when index.Rmd is not one', dir: 'two-docs',
    page: /doc-foo/, live: FROM_SERVER_R,
    files: {
      'index.Rmd': doc('doc-index', 'author: me'),
      'foo.Rmd': doc('doc-foo', 'runtime: shinyrmd')
    }
  },
  {
    name: 'prefers ui.Rmd to other Shiny documents', dir: 'prefers-ui',
    page: /doc-ui/, live: FROM_SERVER_R,
    files: {
      'a.Rmd': doc('doc-a', 'runtime: shinyrmd'),
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd')
    }
  },
  {
    name: 'skips a document with a broken header', dir: 'broken-header',
    page: /doc-foo/, live: FROM_SERVER_R,
    files: {
      'a.Rmd': doc('doc-a', 'runtime: [shinyrmd'),
      'foo.Rmd': doc('doc-foo', 'runtime: shinyrmd')
    }
  },
  {
    name: 'keeps using ui.R if there is one', dir: 'ui-r',
    page: /from ui\.R/, live: FROM_SERVER_R,
    files: {
      'ui.R': 'fluidPage(h1("from ui.R"), textOutput("t"))\n',
      'foo.Rmd': doc('doc-foo', 'runtime: shinyrmd')
    }
  },
  {
    name: 'keeps using www/index.html if there is one', dir: 'www',
    page: /from www/,
    files: {
      'www/index.html': '<html><head></head><body>from www</body></html>\n',
      'foo.Rmd': doc('doc-foo', 'runtime: shinyrmd')
    }
  },
  {
    name: 'keeps using app.R if there is one', dir: 'app-r',
    page: /from app\.R/, noServer: true,
    files: {
      'app.R': APP_R,
      'foo.Rmd': doc('doc-foo', 'runtime: shinyrmd')
    }
  },
  {
    // runApp() ignores app.R here, so this is the same as without the document.
    name: 'leaves server.R with app.R to Shiny', dir: 'server-and-app',
    page: NO_UI,
    files: {
      'app.R': APP_R,
      'foo.Rmd': doc('doc-foo', 'runtime: shinyrmd')
    }
  },
  {
    name: 'does not use a document that is not for prerendered Shiny', dir: 'plain-doc',
    page: NO_UI,
    files: {
      'notes.Rmd': doc('doc-notes', 'author: me'),
      'report.Rmd': doc('doc-report', 'runtime: shiny')
    }
  },
  {
    name: 'does not use a document beside a server.r', dir: 'lower-case',
    noServer: true, page: NO_UI,
    files: {
      'server.r': SERVER_R,
      'ui.Rmd': doc('doc-ui', 'runtime: shinyrmd')
    }
  },
  {
    name: 'does not use a document whose name starts with _', dir: 'underscore',
    page: NO_UI,
    files: {'_part.Rmd': doc('doc-part', 'runtime: shinyrmd')}
  }
];

/** Opens a Shiny session and resolves once a message matches `pattern`. */
function receives_p(port, appPath, page, pattern) {
  return sockjsClient.connect_p(port, appPath).then(function(conn) {
    conn.send('0|o|' + (page || ''));
    conn.send('0|m|' + JSON.stringify({
      method: 'init', data: {
        '.clientdata_output_t_hidden': false,
        '.clientdata_output___reactivedoc___hidden': false
      }
    }));
    return (function next() {
      return conn.next_p(20000).then(function(msg) {
        return pattern.test(msg) ? null : next();
      });
    })().finally(function() { conn.close(); });
  });
}

/**
 * Runs R/SockJSAdapter.R for a server.R beside a ui.Rmd, with a stand-in for
 * the rmarkdown package, until what it prints matches `pattern`.
 */
function adapterPrints_p(dir, rmarkdown, pattern) {
  var pkg = path.join(dir, 'rmarkdown');
  var lib = path.join(dir, 'lib');
  var app = path.join(dir, 'app');
  [path.join(pkg, 'R'), lib, app].forEach(function(d) {
    fs.mkdirSync(d, {recursive: true});
  });
  fs.writeFileSync(path.join(pkg, 'DESCRIPTION'), lines('Package: rmarkdown',
    'Version: ' + rmarkdown.version, 'Title: Stand-in', 'Description: None.',
    'License: GPL-3', 'Author: Test', 'Maintainer: Test <test@example.com>'));
  fs.writeFileSync(path.join(pkg, 'NAMESPACE'), 'export(yaml_front_matter)\n');
  fs.writeFileSync(path.join(pkg, 'R', 'code.R'), rmarkdown.code);
  fs.writeFileSync(path.join(app, 'server.R'), SERVER_R);
  fs.writeFileSync(path.join(app, 'ui.Rmd'), doc('doc-ui', 'runtime: shinyrmd'));
  child_process.execFileSync('R', ['CMD', 'INSTALL', '--no-test-load',
    '--library=' + lib, pkg], {stdio: 'pipe'});
  return runAdapter_p(dir, app, 'shiny', {R_LIBS: lib}, pattern);
}

/** Runs R/SockJSAdapter.R for `app` until what it prints matches `pattern`. */
function runAdapter_p(dir, app, mode, env, pattern) {
  return new Promise<void>(function(resolve, reject) {
    var output = '';
    var r = child_process.spawn('R', ['--no-save', '--slave', '-f',
      path.join(testConfig.projectRoot, 'R', 'SockJSAdapter.R')], {
      env: Object.assign({}, process.env, env)
    });
    function onData(data) {
      output += data;
      if (pattern.test(output)) {
        resolve();
        r.kill();
      }
    }
    r.stdout.on('data', onData);
    r.stderr.on('data', onData);
    r.on('error', reject);
    r.on('close', function() {
      // Does nothing if the pattern was found.
      reject(new Error('expected ' + pattern + ', got:\n' + output));
    });
    r.stdin.end(JSON.stringify({
      appDir: app, port: path.join(dir, 'sock'), gaTrackingId: '',
      sharedSecret: '', shinyServerVersion: '', workerId: '', mode: mode,
      pandocPath: '', logFilePath: '', disableProtocols: [],
      reconnect: 'true', sanitizeErrors: 'false', bookmarkStateDir: ''
    }) + '\n');
  });
}

describe('app folders', function() {
  // Each test starts R, and most render a document.
  this.timeout(120000);

  var server;

  before(function() {
    if (!canRender()) {
      console.warn(
        '\n  SKIPPING the app folder tests: they need Rscript, the "shiny" ' +
        'and "rmarkdown"\n  packages, and pandoc.\n');
      this.skip();
    }

    var files = {'bookmarks/.keep': ''};
    APPS.forEach(function(app) {
      if (!app.noServer && !app.files['server.R'])
        files['site/' + app.dir + '/server.R'] = SERVER_R;
      Object.keys(app.files).forEach(function(name) {
        files['site/' + app.dir + '/' + name] = app.files[name];
      });
    });

    return testServer.start_p(testConfig.siteDirConfig({
      siteDir: '$DIR/site',
      preamble: 'bookmark_state_dir $DIR/bookmarks;',
      locationBody: '    app_init_timeout 90;\n    app_idle_timeout 5;'
    }), {worker: false, files: files})
    .then(function(s) {
      server = s;
      chmodReadOnlyApps(0o555);
    });
  });

  function chmodReadOnlyApps(mode) {
    APPS.forEach(function(app) {
      if (app.readOnly)
        fs.chmodSync(path.join(server.config.dir, 'site', app.dir), mode);
    });
  }

  after(function() {
    // So that the folders can be removed.
    if (server)
      chmodReadOnlyApps(0o755);
    return server ? server.stop_p() : null;
  });

  /** What the apps in site/<dir> logged. */
  function appLog(dir) {
    var logs = path.join(server.config.dir, 'logs');
    return fs.readdirSync(logs).filter(function(name) {
      // <dir>-<user>-<date>-<time>-<port>.log; `dir` can start another one's name.
      return name.startsWith(dir + '-' + os.userInfo().username + '-');
    }).map(function(name) {
      return fs.readFileSync(path.join(logs, name), 'utf8');
    }).join('');
  }

  APPS.forEach(function(app) {
    it(app.name, function() {
      // Root can write to any folder.
      if (app.readOnly && process.getuid() === 0)
        this.skip();
      var url = '/' + app.dir + '/';
      return server.get_p(url + (app.url || ''), {timeout: 110000}).then(function(r) {
        assert.ok(app.page.test(r.body),
          'expected ' + app.page + ', got ' + r.status + ':\n' + r.body);
        if (app.log)
          assert.match(appLog(app.dir), app.log);
        if (app.notLog)
          assert.doesNotMatch(appLog(app.dir), app.notLog);
        return app.live ?
          receives_p(server.port, url, app.url, app.live) : null;
      });
    });
  });

  describe('with another rmarkdown package', function() {
    var dir;

    beforeEach(function() {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shiny-server-test-'));
    });

    afterEach(function() {
      fs.rmSync(dir, {recursive: true, force: true});
    });

    it('says that it is too old for a document as the UI', function() {
      return adapterPrints_p(dir, {
        version: '2.9',
        code: 'yaml_front_matter <- function(...) list(runtime = "shinyrmd")\n'
      }, /rmarkdown version ' 2\.9 ' found\. Shiny Server requires at least ' 2\.10 '/);
    });

    it('says that a document as the UI needs it if it cannot load', function() {
      return adapterPrints_p(dir, {
        version: '2.32',
        code: '.onLoad <- function(...) stop("no")\nyaml_front_matter <- 1\n'
      }, /install the rmarkdown package/);
    });

    it('says that a Quarto document with Python code needs app.py if there is none', function() {
      var app = path.join(dir, 'app');
      var profile = path.join(dir, 'profile.R');
      fs.mkdirSync(app);
      fs.writeFileSync(path.join(app, 'foo.qmd'), pyDoc('server: shiny'));
      // As if rmarkdown weren't installed: the adapter looks for its version.
      fs.writeFileSync(profile, lines('packageVersion <- function(pkg) {',
        '  if (pkg == "rmarkdown") stop("not found")',
        '  utils::packageVersion(pkg)', '}'));
      return runAdapter_p(dir, app, 'rmd', {R_PROFILE_USER: profile},
        /Quarto document with Python code[^]*app\.py[^]*package was not found/);
    });
  });

  it('logs why a document is not used', function() {
    return server.get_p('/plain-doc/', {timeout: 110000}).then(function() {
      assert.match(appLog('plain-doc'), /no document here can be the UI/);
    });
  });
});

// Needs the virtual environment of dev/apps/py-hello:
//   uv sync --project dev/apps/py-hello
describe('app folders with app.py', function() {
  this.timeout(120000);

  var venv = path.join(testConfig.projectRoot, 'dev', 'apps', 'py-hello', '.venv');
  var server;

  before(function() {
    var hasPyShiny = child_process.spawnSync(path.join(venv, 'bin', 'python'),
      ['-c', 'import shiny, uvicorn'], {timeout: 60000}).status === 0;
    if (!hasPyShiny) {
      console.warn('\n  SKIPPING the app.py folder test: Python Shiny is not ' +
        'installed.\n');
      this.skip();
    }
    return testServer.start_p(testConfig.siteDirConfig({
      siteDir: '$DIR/site',
      preamble: 'bookmark_state_dir $DIR/bookmarks;\npython ' + venv + ';',
      locationBody: '    app_init_timeout 90;'
    }), {
      worker: false,
      files: {
        'bookmarks/.keep': '',
        // The files that `quarto render` leaves, cut down.
        'site/quarto/app.py': lines('from shiny import App, ui',
          'app = App(ui.page_fluid("from app.py"), lambda input: None)'),
        'site/quarto/index.qmd': doc('from the document', 'server: shiny'),
        'site/quarto/index.html': '<html>static page</html>'
      }
    }).then(function(s) { server = s; });
  });

  after(function() {
    return server ? server.stop_p() : null;
  });

  it('runs the app.py that Quarto made, not the .qmd', function() {
    return server.get_p('/quarto/', {timeout: 110000}).then(function(r) {
      assert.strictEqual(r.status, 200, r.body);
      assert.match(r.body, /from app\.py/);
    });
  });
});
