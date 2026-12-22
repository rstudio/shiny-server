/*
 * test/support/quiet-reporter.js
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

// Mocha's spec reporter, but the server's log is shown only for tests that
// fail. Many tests make the server fail on purpose, so in a passing run its
// errors are expected, and look alarming. .mocharc.json selects this.
//
// To see the whole log as it happens, set SHINY_LOG_LEVEL, such as
// `SHINY_LOG_LEVEL=INFO npm test`.

var log4js = require('log4js');
var Spec = require('mocha').reporters.Spec;

module.exports = class QuietReporter extends Spec {
  constructor(runner, options) {
    super(runner, options);
    if (process.env.SHINY_LOG_LEVEL)
      return;

    var held = [];
    var passed = false;  // Whether `held` is from a test that has passed.
    var ended = false;

    // Reconfiguring log4js resets the level, which test/support/server.js may
    // have set.
    var level = logger.level;
    log4js.configure({
      appenders: {
        held: {
          type: {
            configure: function(config, layouts) {
              return function(event) { held.push(layouts.basicLayout(event)); };
            }
          }
        }
      },
      categories: {default: {appenders: ['held'], level: 'info'}}
    });
    logger.level = level;

    function show() {
      if (held.length)
        console.log('--- server log ---\n' + held.join('\n') + '\n------------------');
      held = [];
    }

    // Not cleared as soon as a test passes: its afterEach hook may still fail.
    function startNext() {
      if (passed)
        held = [];
      passed = false;
    }

    runner.on('suite', startNext);
    runner.on('test', startNext);
    runner.on('pass', function() { passed = true; });
    runner.on('fail', show);  // Hooks too.
    runner.on('end', function() { ended = true; });
    // The run was cut short, so whatever is held may say why.
    process.on('exit', function() {
      if (!ended)
        show();
    });
  }
};
