// The log excerpt that error pages show when `sanitize_errors` is off. The
// app's account can often write to the log folder, so an app may have replaced
// its log with a link to a file it can't read itself. The excerpt must come
// only from a file that account owns.

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var sinon = require('sinon');
var WebSocket = require('faye-websocket');
var testServer = require('../support/server.ts');
var testConfig = require('../support/config.ts');
var userDb = require('../../dist/core/user-db');
var sockjsClient = require('../support/sockjs-client.ts');

// Owned by root, and not empty.
var ROOT_OWNED_FILE = '/etc/hosts';

describe('log excerpt on error pages', function() {
  var server, client;

  before(function() {
    if (process.getuid() === 0)
      this.skip();  // Everything here is root's, so nothing is refused.
  });

  afterEach(function() {
    sinon.restore();
    if (client)
      client.close();
    var s = server;
    client = server = null;
    return s ? s.stop_p() : null;
  });

  // Starts an app that runs `writeLog(logFilePath)` and then crashes.
  function start_p(writeLog) {
    function prepare(worker) {
      fs.mkdirSync(path.dirname(worker.logFilePath), {recursive: true});
      writeLog(worker.logFilePath);
    }
    return testServer.start_p(testConfig.siteDirConfig({
      locationBody: '    sanitize_errors false;'
    }), {
      files: {
        'site/myapp/server.R': '# not actually run\n',
        'site/myapp/ui.R': '# not actually run\n'
      },
      worker: {
        handler: function(req, res, worker) {
          prepare(worker);
          req.socket.destroy();
        },
        onUpgrade: function(req, socket, head, worker) {
          var ws = new WebSocket(req, socket, head);
          ws.on('message', function() {
            prepare(worker);
            socket.destroy();
          });
        }
      }
    }).then(function(s) { server = s; });
  }

  function ownLog(logFilePath) {
    fs.writeFileSync(logFilePath, 'excerpt from localhost\n');
  }

  function linkedLog(logFilePath) {
    fs.symlinkSync(ROOT_OWNED_FILE, logFilePath);
  }

  // A regular file that isn't the app's account's, as a hard link would be.
  // Without root, a test can't make one, so change the account's uid instead.
  function othersLog(logFilePath) {
    ownLog(logFilePath);
    var lookupUser_p = sinon.stub(userDb, 'lookupUser_p');
    lookupUser_p.callsFake(async function(name) {
      var pw = await lookupUser_p.wrappedMethod(name);
      return name !== testConfig.processUser ? pw :
        Object.assign({}, pw, {uid: pw.uid + 1});
    });
  }

  function httpError_p() {
    return server.get_p('/myapp/').then(function(r) {
      assert.strictEqual(r.status, 500);
      return r.body;
    });
  }

  // Resolves to everything the browser was sent when the app crashed.
  async function sockjsError_p() {
    client = await sockjsClient.connect_p(server.port, '/myapp/');
    client.send('0|o|');
    client.send('0|m|crash');
    var seen = [];
    do {
      seen.push(await client.next_p());
    } while (!/unexpectedly exited/.test(seen[seen.length - 1]));
    return seen.join('\n');
  }

  ([['the 500 page', httpError_p], ['a crashed session', sockjsError_p]] as
    [string, () => Promise<string>][])
  .forEach(function(pair) {
    it('shows the app\'s own log for ' + pair[0], async function() {
      await start_p(ownLog);
      assert.match(await pair[1](), /excerpt from localhost/);
    });

    it('does not show a linked root-owned file for ' + pair[0], async function() {
      assert.match(fs.readFileSync(ROOT_OWNED_FILE, 'utf8'), /localhost/);
      await start_p(linkedLog);
      assert.doesNotMatch(await pair[1](), /localhost/);
    });

    it('does not show a file of another account for ' + pair[0], async function() {
      await start_p(othersLog);
      assert.doesNotMatch(await pair[1](), /localhost/);
    });
  });
});
