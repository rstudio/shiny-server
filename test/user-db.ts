/*
 * test/user-db.ts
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
var child_process = require('child_process');
var os = require('os');
var rewire = require('rewire');
var sinon = require('sinon');

// Each test that touches module state gets a fresh copy, so the caches and
// the stubbed child_process/platform never leak between tests.
function freshUserDb() {
  return rewire('../dist/core/user-db');
}

// Stubs child_process in a rewired module. `handler` is
// (command, args) -> {status, stdout} | {error}; anything with a nonzero
// status or an error is reported as a failure, matching execFile semantics.
function stubCommands(userDb, handler) {
  var calls = [];
  var fake = {
    execFile: function(command, args, options, callback) {
      calls.push({command: command, args: args});
      var result = handler(command, args);
      if (result.error) {
        callback(result.error);
      } else if (result.status) {
        var err: any = new Error('Command failed: ' + command);
        err.code = result.status;
        callback(err);
      } else {
        callback(null, result.stdout || '', result.stderr || '');
      }
    },
    execFileSync: function(command, args, options) {
      calls.push({command: command, args: args});
      var result = handler(command, args);
      if (result.error)
        throw result.error;
      if (result.status) {
        var err: any = new Error('Command failed: ' + command);
        err.status = result.status;
        err.stderr = result.stderr || '';
        throw err;
      }
      return result.stdout || '';
    }
  };
  userDb.__set__('child_process', fake);
  // Command resolution checks the real filesystem; bypass it.
  userDb.__set__('resolveCommand', function(config, spec) {
    return '/stubbed/' + spec.command;
  });
  return calls;
}

function sleep(ms) {
  return new Promise(function(resolve) { setTimeout(resolve, ms); });
}

describe('user-db', function() {
  describe('parsing', function() {
    var userDb;
    beforeEach(function() {
      userDb = freshUserDb();
    });

    it('parses a Linux passwd record', function() {
      var parse = userDb.__get__('parseLinuxPasswd');
      assert.deepStrictEqual(
        parse('shiny:x:998:997:Shiny Server:/home/shiny:/bin/bash\n'),
        {name: 'shiny', uid: 998, gid: 997, home: '/home/shiny'});
    });

    it('parses a Darwin id -P record', function() {
      var parse = userDb.__get__('parseDarwinPasswd');
      assert.deepStrictEqual(
        parse('jcheng:*:501:20::0:0:Joe Cheng:/Users/jcheng:/bin/zsh\n'),
        {name: 'jcheng', uid: 501, gid: 20, home: '/Users/jcheng'});
    });

    it('rejects passwd records with the wrong field count', function() {
      var parse = userDb.__get__('parseLinuxPasswd');
      assert.throws(function() { parse('shiny:x:998\n'); }, /7 passwd fields/);
      var parseDarwin = userDb.__get__('parseDarwinPasswd');
      assert.throws(function() { parseDarwin('a:b:c:d:e:f:g\n'); },
        /10 id -P fields/);
    });

    it('rejects nonnumeric and out-of-range IDs', function() {
      var parse = userDb.__get__('parseLinuxPasswd');
      assert.throws(function() {
        parse('shiny:x:abc:997::/home/shiny:/bin/bash');
      }, /nonnegative integer/);
      assert.throws(function() {
        parse('shiny:x:99999999999999999999:997::/home/shiny:/bin/bash');
      }, /out of range/);
    });

    it('parses a Linux group record', function() {
      var parse = userDb.__get__('parseGroupEntry');
      assert.deepStrictEqual(parse('shiny:x:997:alice,bob\n'),
        {name: 'shiny', gid: 997});
      // Members may be absent entirely.
      assert.deepStrictEqual(parse('shiny:x:997:\n'),
        {name: 'shiny', gid: 997});
    });

    it('parses a dscacheutil group record', function() {
      var parse = userDb.__get__('parseDscacheutilGroup');
      assert.deepStrictEqual(
        parse('name: staff\npassword: *\ngid: 20\nusers: root alice\n'),
        {name: 'staff', gid: 20});
    });

    it('rejects a dscacheutil record missing name or gid', function() {
      var parse = userDb.__get__('parseDscacheutilGroup');
      assert.throws(function() { parse('name: staff\n'); }, /name and gid/);
    });

    it('parses group IDs with extra whitespace and duplicates', function() {
      var parse = userDb.__get__('parseGroupIds');
      assert.deepStrictEqual(parse('  20  20 701 12\t61\n'), [20, 701, 12, 61]);
    });

    it('rejects an empty group ID list', function() {
      var parse = userDb.__get__('parseGroupIds');
      assert.throws(function() { parse('  \n'); }, /at least one group ID/);
    });
  });

  describe('command results', function() {
    it('maps getent status 2 to null for users and groups', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, function() { return {status: 2}; });
      assert.strictEqual(await userDb.lookupUser_p('nobodyxyz'), null);
      assert.strictEqual(userDb.lookupGroup('nosuchgroup'), null);
    });

    it('maps id status 1 to null on Darwin', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'darwin');
      stubCommands(userDb, function() { return {status: 1}; });
      assert.strictEqual(await userDb.lookupUser_p('nobodyxyz'), null);
      assert.strictEqual(await userDb.getGroupIds_p('nobodyxyz'), null);
    });

    it('treats empty dscacheutil output as null', function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'darwin');
      stubCommands(userDb, function() { return {status: 0, stdout: ''}; });
      assert.strictEqual(userDb.lookupGroup('nosuchgroup'), null);
    });

    it('passes the name as a single argv element after --', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      var calls = stubCommands(userDb, function() {
        return {status: 0, stdout: 'weird:x:1:2::/home/weird:/bin/sh\n'};
      });
      // A name that would be dangerous if interpolated into a shell command.
      var name = 'evil; rm -rf / #';
      var user = await userDb.lookupUser_p(name);
      assert.strictEqual(user.name, 'weird');
      assert.deepStrictEqual(calls[0].args, ['--', 'passwd', name]);
    });

    it('throws on unexpected exit statuses', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, function() {
        return {status: 3, stderr: 'boop'};
      });
      await assert.rejects(userDb.lookupUser_p('someone'), /status 3/);
    });

    it('throws when the command cannot be started', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, function() {
        var err: any = new Error('spawn /stubbed/getent ENOENT');
        err.code = 'ENOENT';
        return {error: err};
      });
      await assert.rejects(userDb.lookupUser_p('someone'), /ENOENT/);
    });

    it('throws on malformed successful output', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, function() {
        return {status: 0, stdout: 'this is not a passwd record\n'};
      });
      await assert.rejects(userDb.lookupUser_p('someone'), /malformed output/);
    });

    it('throws an actionable error when the utility is missing', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      // No resolveCommand stub: real resolution against real search paths.
      userDb.__set__('fs', {existsSync: function() { return false; }});
      await assert.rejects(userDb.lookupUser_p('someone'),
        /"getent" utility was not found/);
    });

    it('throws on unsupported platforms', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'sunos');
      await assert.rejects(userDb.lookupUser_p('someone'),
        /not supported on platform "sunos"/);
      assert.throws(function() { userDb.lookupGroup('wheel'); },
        /not supported on platform "sunos"/);
    });

    it('looks up users and groups on FreeBSD', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'freebsd');
      var calls = stubCommands(userDb, function(command, args) {
        if (args[args.length - 1] === '-ghost')
          return {status: command === '/stubbed/id' ? 1 : 2};
        if (command === '/stubbed/getent')
          return {stdout: 'www:*:80:alice\n'};
        return {stdout: args[0] === '-G' ? '80 0\n' :
          'www:*:80:81::0:0:World Wide Web Owner:/nonexistent:/usr/sbin/nologin\n'};
      });
      assert.deepStrictEqual(await userDb.lookupUser_p('www'),
        {name: 'www', uid: 80, gid: 81, home: '/nonexistent'});
      assert.deepStrictEqual(await userDb.getGroupIds_p('www'), [80, 0]);
      assert.deepStrictEqual(userDb.lookupGroup('www'), {name: 'www', gid: 80});
      // Its getent takes no options, not even `--`.
      assert.deepStrictEqual(calls.map(c => c.args),
        [['-P', '--', 'www'], ['-G', '--', 'www'], ['group', 'www']]);
      assert.strictEqual(await userDb.lookupUser_p('-ghost'), null);
      assert.strictEqual(userDb.lookupGroup('-ghost'), null);
    });

    it('finds a real group', function() {
      // Not stubbed: runs this machine's own commands.
      // `sys` has the same ID on all systems we test; `daemon` doesn't.
      var group = freshUserDb().lookupGroup('sys');
      assert.strictEqual(group.name, 'sys');
      assert.strictEqual(group.gid, 3);
    });
  });

  describe('names that look like IDs', function() {
    // An account database with one ordinary user and one whose name is a
    // number, answering the way the real commands do.
    var records = {
      1000: 'alice:x:1000:1000::/home/alice:/bin/bash\n',
      1234: '5678:x:1234:1234::/home/5678:/bin/bash\n'
    };
    function linuxCommands(command, args) {
      var key = args[args.length - 1];
      if (args[0] === '-u') {
        // `id` tries the name first, and then a user ID.
        var uid = key === '5678' ? '1234' : key.replace('+', '');
        return records[uid] ? {stdout: uid + '\n'} : {status: 1};
      }
      // `getent` takes any number as an ID, even if a user has that name.
      if (args[1] === 'passwd')
        return records[key] ? {stdout: records[key]} : {status: 2};
      return key === '1000' ? {stdout: 'staff:x:1000:\n'} : {status: 2};
    }

    it('does not find a user by user ID on Linux', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, linuxCommands);
      assert.strictEqual(await userDb.lookupUser_p('1000'), null);
      assert.strictEqual(await userDb.lookupUser_p('+1000'), null);
      assert.strictEqual(await userDb.lookupUser_p('4242'), null);
    });

    it('finds a user whose name is a number on Linux', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, linuxCommands);
      assert.deepStrictEqual(await userDb.lookupUser_p('5678'),
        {name: '5678', uid: 1234, gid: 1234, home: '/home/5678'});
    });

    it('does not find a user by user ID on Darwin', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'darwin');
      stubCommands(userDb, function() {
        return {stdout: 'alice:*:501:20::0:0:Alice:/Users/alice:/bin/zsh\n'};
      });
      assert.strictEqual(await userDb.lookupUser_p('501'), null);
    });

    it('does not find a group by group ID', function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, linuxCommands);
      assert.strictEqual(userDb.lookupGroup('1000'), null);
    });

    it('accepts another spelling of an ordinary name', async function() {
      // Directory servers often ignore case or add a domain.
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      stubCommands(userDb, function() { return {stdout: records[1000]}; });
      assert.strictEqual((await userDb.lookupUser_p('Alice')).name, 'alice');
    });

    it('does not find a real user by user ID', async function() {
      // Not stubbed: runs this machine's own commands.
      var userDb = freshUserDb();
      var daemon = await userDb.lookupUser_p('daemon');
      assert.strictEqual(daemon.name, 'daemon');
      assert.strictEqual(await userDb.lookupUser_p(String(daemon.uid)), null);
    });
  });

  describe('current-user fast path', function() {
    it('resolves the current user without running any command', async function() {
      var userDb = freshUserDb();
      var calls = stubCommands(userDb, function() {
        throw new Error('must not be called');
      });
      var info = os.userInfo();
      assert.deepStrictEqual(await userDb.lookupUser_p(info.username), {
        name: info.username,
        uid: info.uid,
        gid: info.gid,
        home: info.homedir
      });
      assert.strictEqual(calls.length, 0);
    });
  });

  describe('caching', function() {
    function countingUserDb(stdout) {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      var count = 0;
      stubCommands(userDb, function() {
        count++;
        return {status: 0, stdout: stdout};
      });
      return {userDb: userDb, calls: function() { return count; }};
    }

    var PASSWD = 'alice:x:1001:1001::/home/alice:/bin/bash\n';

    it('caches positive results', async function() {
      var ctx = countingUserDb(PASSWD);
      await ctx.userDb.lookupUser_p('alice');
      await ctx.userDb.lookupUser_p('alice');
      assert.strictEqual(ctx.calls(), 1);
    });

    it('asks again after forget(), even if a lookup was going on', async function() {
      var ctx = countingUserDb(PASSWD);
      await ctx.userDb.lookupUser_p('alice');
      ctx.userDb.forget();
      var ongoing = ctx.userDb.lookupUser_p('alice');
      ctx.userDb.forget();
      await ongoing;
      await ctx.userDb.lookupUser_p('alice');
      assert.strictEqual(ctx.calls(), 3);
    });

    it('caches negative results', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      var count = 0;
      stubCommands(userDb, function() {
        count++;
        return {status: 2};
      });
      assert.strictEqual(await userDb.lookupUser_p('ghost'), null);
      assert.strictEqual(await userDb.lookupUser_p('ghost'), null);
      assert.strictEqual(count, 1);
    });

    // Runs `check` with a clock that only moves when told to.
    async function withClock_p(check) {
      var now = 0;
      var clock = sinon.stub(performance, 'now').callsFake(function() { return now; });
      try {
        await check(function(ms) { now = ms; });
      } finally {
        clock.restore();
      }
    }

    it('keeps a user for a minute', async function() {
      var ctx = countingUserDb(PASSWD);
      await withClock_p(async function(setTime) {
        await ctx.userDb.lookupUser_p('alice');
        setTime(59 * 1000);
        await ctx.userDb.lookupUser_p('alice');
        assert.strictEqual(ctx.calls(), 1, 'after 59 seconds');
        setTime(61 * 1000);
        await ctx.userDb.lookupUser_p('alice');
        assert.strictEqual(ctx.calls(), 2, 'after 61 seconds');
      });
    });

    it('keeps the groups of a user for a minute', async function() {
      var ctx = countingUserDb('1001 27\n');
      await withClock_p(async function(setTime) {
        await ctx.userDb.getGroupIds_p('alice');
        setTime(59 * 1000);
        await ctx.userDb.getGroupIds_p('alice');
        assert.strictEqual(ctx.calls(), 1, 'after 59 seconds');
        setTime(61 * 1000);
        await ctx.userDb.getGroupIds_p('alice');
        assert.strictEqual(ctx.calls(), 2, 'after 61 seconds');
      });
    });

    it('does not keep a failed lookup', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      var fails = true;
      stubCommands(userDb, function() {
        return fails ? {status: 3} : {status: 0, stdout: PASSWD};
      });
      await assert.rejects(userDb.lookupUser_p('alice'), /status 3/);
      fails = false;
      assert.strictEqual((await userDb.lookupUser_p('alice')).name, 'alice');
    });

    it('keeps "no such user" for 10 seconds', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      var count = 0;
      stubCommands(userDb, function() {
        count++;
        return {status: 2};
      });
      await withClock_p(async function(setTime) {
        await userDb.lookupUser_p('ghost');
        setTime(9 * 1000);
        await userDb.lookupUser_p('ghost');
        assert.strictEqual(count, 1, 'after 9 seconds');
        setTime(11 * 1000);
        await userDb.lookupUser_p('ghost');
        assert.strictEqual(count, 2, 'after 11 seconds');
      });
    });

    it('drops missing users before ones that exist', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      userDb.__set__('MAX_CACHE_ENTRIES', 2);
      var asked = [];
      stubCommands(userDb, function(command, args) {
        var name = args[args.length - 1];
        asked.push(name);
        return name === 'alice' ? {status: 0, stdout: PASSWD} : {status: 2};
      });
      for (var name of ['alice', 'ghost1', 'ghost2', 'ghost3', 'alice'])
        await userDb.lookupUser_p(name);
      assert.deepStrictEqual(asked, ['alice', 'ghost1', 'ghost2', 'ghost3']);
    });

    it('evicts the oldest entry beyond the maximum size', async function() {
      var ctx = countingUserDb(PASSWD);
      ctx.userDb.__set__('MAX_CACHE_ENTRIES', 2);
      await ctx.userDb.lookupUser_p('alice');
      await ctx.userDb.lookupUser_p('bob');
      await ctx.userDb.lookupUser_p('carol');
      // alice was evicted; looking her up again re-runs the command.
      await ctx.userDb.lookupUser_p('alice');
      assert.strictEqual(ctx.calls(), 4);
    });

    it('coalesces concurrent lookups onto one command', async function() {
      var userDb = freshUserDb();
      userDb.__set__('platform', 'linux');
      var count = 0;
      var fake = {
        execFile: function(command, args, options, callback) {
          count++;
          // Resolve asynchronously so the second call arrives mid-flight.
          setImmediate(function() {
            callback(null, PASSWD, '');
          });
        }
      };
      userDb.__set__('child_process', fake);
      userDb.__set__('resolveCommand', function(config, spec) {
        return '/stubbed/' + spec.command;
      });
      var results = await Promise.all([
        userDb.lookupUser_p('alice'),
        userDb.lookupUser_p('alice'),
        userDb.lookupUser_p('alice')
      ]);
      assert.strictEqual(count, 1);
      results.forEach(function(user) {
        assert.strictEqual(user.name, 'alice');
      });
    });
  });

  describe('many lookups at once', function() {
    var userDb, running, most;

    beforeEach(function() {
      userDb = freshUserDb();
      running = most = 0;
      userDb.__set__('resolveCommand', function(config, spec) {
        return '/stubbed/' + spec.command;
      });
      userDb.__set__('child_process', {
        execFile: function(command, args, options, callback) {
          var name = args[args.length - 1];
          if (name === 'bad\0name')
            throw new TypeError('no null bytes'); // As the real one does.
          most = Math.max(most, ++running);
          setImmediate(function() {
            running--;
            var err: any = new Error('failed');
            err.code = name.startsWith('broken') ? 99 : 2;
            callback(err, '', '');
          });
        }
      });
      userDb.__set__('platform', 'linux');
    });

    it('runs at most 16 commands, and answers every lookup', async function() {
      var names = Array.from({length: 100}, function(_, i) { return 'nobody' + i; });
      var users = await Promise.all(names.map(userDb.lookupUser_p));
      assert.deepStrictEqual(users, names.map(function() { return null; }));
      assert.strictEqual(most, 16);
    });

    it('goes on after commands that fail or do not start', async function() {
      var names = Array.from({length: 40}, function(_, i) { return 'broken' + i; });
      names.push('bad\0name');
      var results = await Promise.allSettled(names.map(userDb.lookupUser_p));
      assert.ok(results.every(function(r) { return r.status === 'rejected'; }));
      assert.strictEqual(await userDb.lookupUser_p('nobody'), null);
      assert.strictEqual(userDb.__get__('runningCommands'), 0);
    });

    it('stops a command that ignores SIGTERM', async function() {
      this.timeout(10000);
      var db = freshUserDb();
      db.__set__('platform', 'linux');
      db.__set__('COMMAND_TIMEOUT_MS', 500);
      db.__set__('resolveCommand', function() { return process.execPath; });
      // Exits after 3 seconds with the status that means "no such user".
      var args = ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => process.exit(2), 3000)'];
      var commands = db.__get__('COMMANDS').linux;
      commands.user.args = commands.group.args = function() { return args; };
      await assert.rejects(db.lookupUser_p('nobodyxyz'), /did not finish within 500ms/);
      assert.strictEqual(db.__get__('runningCommands'), 0);
      assert.throws(function() { db.lookupGroup('nogroupxyz'); });
    });

    it('gives up on a lookup that waits too long, and then goes on', async function() {
      var finish = [];
      userDb.__set__('COMMAND_TIMEOUT_MS', 20);
      userDb.__set__('child_process', {
        execFile: function(command, args, options, callback) {
          finish.push(function() {
            var err: any = new Error('failed');
            err.code = 2;
            callback(err, '', '');
          });
        }
      });
      var running = Array.from({length: 16}, function(_, i) {
        return userDb.lookupUser_p('slow' + i);
      });
      await assert.rejects(userDb.lookupUser_p('late'),
        /look up user "late": it did not start within 20ms/);
      assert.strictEqual(finish.length, 16);

      finish.forEach(function(f) { f(); });
      await Promise.all(running);
      // The one that gave up must not have kept a turn.
      assert.strictEqual(userDb.__get__('runningCommands'), 0);
      var next = userDb.lookupUser_p('next');
      await sleep(0);
      finish[16]();
      assert.strictEqual(await next, null);
    });
  });

  // Live smoke tests against the real account commands for this platform.
  // Linux CI covers the Linux table; macOS developers cover the Darwin one.
  describe('live platform smoke tests', function() {
    var userDb = freshUserDb();
    var me = os.userInfo();

    it('lookupUser_p matches os.userInfo() for a non-current user path', async function() {
      // Force the command path by looking up via a rewired module whose
      // fast path is disabled.
      userDb.__set__('getCurrentUser', function() {
        return {name: '__definitely_not_me__', uid: -1, gid: -1, home: ''};
      });
      var user = await userDb.lookupUser_p(me.username);
      assert.deepStrictEqual(user, {
        name: me.username,
        uid: me.uid,
        gid: me.gid,
        home: me.homedir
      });
    });

    it('getGroupIds_p includes the current primary gid', async function() {
      var gids = await userDb.getGroupIds_p(me.username);
      assert.ok(Array.isArray(gids), 'expected an array');
      assert.ok(gids.indexOf(me.gid) >= 0,
        'expected ' + JSON.stringify(gids) + ' to include ' + me.gid);
    });

    it('lookupGroup resolves the current primary group', function() {
      var groupName = child_process.execFileSync('id', ['-gn'], {
        encoding: 'utf8'
      }).trim();
      var group = userDb.lookupGroup(groupName);
      assert.deepStrictEqual(group, {name: groupName, gid: me.gid});
    });
  });
});
