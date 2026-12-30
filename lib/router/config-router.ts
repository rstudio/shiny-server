/*
 * config-router.ts
 *
 * Copyright (C) 2009-13 by RStudio, Inc.
 *
 * This program is licensed to you under the terms of version 3 of the
 * GNU Affero General Public License. This program is distributed WITHOUT
 * ANY EXPRESS OR IMPLIED WARRANTY, INCLUDING THOSE OF NON-INFRINGEMENT,
 * MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. Please refer to the
 * AGPL (http://www.gnu.org/licenses/agpl-3.0.txt) for more details.
 *
 */
// TODO: Drop root whenever possible
import fs = require('fs');
import util = require('util');
import assert = require('assert');
import _ = require('underscore');
import iputil = require('../core/iputil');
import map = require('../core/map');
import paths = require('../core/paths');
import permissions = require('../core/permissions');
import Q = require('q');
import router = require('./router');
import url_util = require('../core/url-util');
import UserDirsRouter = require('./user-dirs-router');
import config = require('../config/config');
import userDb = require('../core/user-db');
import DirectoryRouter = require('./directory-router');
import { throwForNode } from '../config/schema';
import configRouterUtil = require('./config-router-util');
import type SchedulerRegistry = require('../scheduler/scheduler-registry');
import type { Request, Response, Router } from '../types';

/** What createLocation makes of a location in the config. */
interface Location extends Router {
  $path: string;
  $isExactRedirect: boolean;
}

function resolveRunAsUsers(users: string[] | undefined) {
  if (!users) return users;
  return users.map(function(user) {
    return user === ':PROCESS_USER:' ? permissions.getProcessUser() : user;
  });
}

export function createRouter_p(configPath: string, schedulerRegistry: SchedulerRegistry) {
  return config.read_p(
    configPath, 
    paths.projectFile('config/shiny-server-rules.config'))
  .then(function(conf) {
    checkPermissions(conf);
    // So that a reload also applies changes to accounts and their groups.
    userDb.forget();
    return new ConfigRouter(conf, schedulerRegistry);
  });
}

function checkPermissions(conf: config.ConfigNode) {
  // run_as nodes that can't be obeyed due to permissions
  var users = _.filter(conf.search('run_as', false), function(node) {
    return _.some(node.values.users, function(user){
      return !permissions.canRunAs(user);
    });
  });

  // user_apps nodes (the mere presence of these means root is needed)
  var userapps = conf.search('user_apps', false);
  var userdirs = conf.search('user_dirs', false);

  // Listen nodes with ports under 1024. Port 0 means "pick an ephemeral port",
  // which is never privileged, so it must not be caught by this check.
  var listens = _.filter(conf.search('listen', false), function(node) {
    return node.values.port !== 0 && node.values.port < 1024;
  });

  // Array of strings representing unique users to run_as
  var uniqueUsers = _.chain(conf.search('run_as', false))
      .map(function(node) {
        return node.values.user;
      })
      .uniq()
      .value();

  if (permissions.isSuperuser()) {
    // Check if superuser is actually necessary
    if (uniqueUsers.length == 1 && (userapps.length + userdirs.length == 0)&& !listens.length) {
      logger.warn('Running as root unnecessarily is a security risk! You could be running more securely as non-root.');
    }

    return;
  }

  // If we got here, we're not running as root

  if (users.length) {
    var userLine = users[0].values.users;
    throwForNode(users[0],
        new Error("The user '" + permissions.getProcessUser() + "' does not have permissions to run applications as one of the users in '" + 
          userLine.join(',') + 
          "'. Please restart shiny-server as one of the users in  '" + 
          userLine.join(',') + "'."));
  }

  if (userapps.length) {
    throwForNode(userapps[0], 
        new Error('shiny-server must be run as root to use the user_apps directive'));
  }
  if (userdirs.length) {
    throwForNode(userdirs[0], 
        new Error('shiny-server must be run as root to use the user_dirs directive'));
  }

  if (listens.length) {
    var port = listens[0].values.port;
    throwForNode(listens[0],
        new Error("The user '" + permissions.getProcessUser() + "' does not have permission to listen on port " + port + ". Please choose a port number of 1024 or above, or restart shiny-server as root."));
  }
}

class ConfigRouter {
  servers: ServerRouter[];
  accessLogSpec: {path: string, format: string} | null;
  socketDir?: string;
  $allowAppOverride: boolean;
  $templateDir?: string;
  httpAllowCompression: boolean;
  httpKeepaliveTimeout: number;
  sockjsHeartbeatDelay: number;
  sockjsDisconnectDelay: number;
  reconnectTimeout?: number;
  sockjsTokenSecret: Buffer | null;

  constructor(conf: config.ConfigNode, schedulerRegistry: SchedulerRegistry) {
    this.servers = createServers(conf);
    this.accessLogSpec = createAccessLogSpec(conf.getOne('access_log'));
    this.socketDir = conf.getValues('socket_dir').path;

    this.$allowAppOverride = conf.getValues('allow_app_override').enabled;
    this.$templateDir = conf.getValues('template_dir').dir;

    this.httpAllowCompression = true;
    if (conf.getOne('http_allow_compression')) {
      this.httpAllowCompression = conf.getValues('http_allow_compression').enabled;
    }

    this.httpKeepaliveTimeout = 45 * 1000;
    if (conf.getOne('http_keepalive_timeout')) {
      this.httpKeepaliveTimeout = conf.getValues('http_keepalive_timeout').timeout * 1000;
    }

    this.sockjsHeartbeatDelay = 25 * 1000;
    if (conf.getOne('sockjs_heartbeat_delay')) {
      this.sockjsHeartbeatDelay = conf.getValues('sockjs_heartbeat_delay').delay * 1000;
    }

    this.sockjsDisconnectDelay = 5 * 1000;
    if (conf.getOne('sockjs_disconnect_delay')) {
      this.sockjsDisconnectDelay = conf.getValues('sockjs_disconnect_delay').delay * 1000;
    }

    // In seconds; undefined means the default.
    this.reconnectTimeout = configRouterUtil.parseReconnectTimeout(conf);

    this.sockjsTokenSecret = readTokenSecret(conf.getOne('sockjs_token_secret_file'));

    var apps = conf.search("application", true);
    if (apps && apps.length > 0){
      logger.error("The `application` configuration has been deprecated. Please "+ 
        "see http://rstudio.github.io/shiny-server/latest/#location for more " +
        "information on how to adjust your configuration file.");
      process.exit(1);
    }
  }

  get reconnect(): never {
    throw new Error("reconnect property not supported");
  }

  // Only the server that matches the request best is asked, even if it has no
  // answer: that can mean "not allowed", and another server has other settings.
  getAppSpec_p(req: Request, res?: Response): Q.Promise<any> {
    var scored = _.map(this.servers, function(server) {
      return {server: server, score: server.getScore(req)};
    });
    // The first of those with the highest score.
    var best: any = scored.length && _.max(scored, 'score');
    if (!best || best.score <= 0)
      return Q.resolve(null);
    return best.server.getAppSpec_p(req, res);
  }

  getAddresses() {
    return _.map(this.servers, function(server) {
      return { address: server.host, port: server.port };
    });
  }

  getAppOverride(){
    return this.$allowAppOverride;
  }
}

/**
 * Crawl the parsed and validated config file data to create an array of
 * ServerRouters.
 */
function createServers(conf: config.ConfigNode) {
  var seenKeys = map.create();

  var servers = _.map(conf.search('server'), function(serverNode) {
    var listenNode = serverNode.getOne('listen');
    if (!listenNode)
      throwForNode(serverNode,
          new Error('Required "listen" directive is missing'));

    var port = serverNode.getValues('listen').port;
    if (typeof port === 'undefined')
      port = 80;
    // Port 0 means "let the OS pick an ephemeral port"; ask the bound server
    // via Server#addresses() to find out which one it got. Note that servers
    // are keyed by host/port, so two `listen 0` blocks on the same host would
    // collapse into a single listener -- fine for tests, which is what this is
    // for, but not something to rely on in a real config.
    if (port < 0)
      throwForNode(listenNode, new Error('Invalid port number'));

    var host = serverNode.getValues('listen').host || '::';
    if (host === '*')
      host = '::';

    if (!iputil.isValid(host)) {
      throwForNode(listenNode,
          new Error('Invalid IP address "' + host + '"'));
    }

    if (iputil.hasZone(host)) {
      throwForNode(listenNode,
          new Error(`Invalid IP address "${host}"--zone IDs are not currently supported`))
    }

    var serverNames = serverNode.getValues('server_name').names;

    // Read all locations. Use post-order traversal so that a nested loc gets
    // priority over its parent if they have the same path.
    var locations = _.chain(serverNode.search('location', false, true))
    .map(createLocation)
    .compact()
    .value() as Location[];

    // We get the templateDir at the server level so that a global or server-
    // wide templateDir can be attached to the request directly. We may need
    // this if a page gets returns without a matching AppSpec (like a 404).
    var templateDir = serverNode.getValues('template_dir').dir;

    _.each(serverNames || [''], function(serverName) {
      var key = host + ':' + port;
      if (serverName !== '')
        key += '(' + serverName + ')';
      if (seenKeys[key])
        throwForNode(listenNode,
            new Error(key + ' combination conflicts with earlier server definition'));
      seenKeys[key] = true;
    });

    return new ServerRouter(port, host, serverNames, locations, templateDir);
  });

  return servers;
}

function createAccessLogSpec(accessLogNode: config.ConfigNode | null) {
  if (!accessLogNode)
    return null;
  return {
    path: accessLogNode.values.path,
    format: accessLogNode.values.format
  };
}

// The secret as a Buffer, or null to keep the per-process one. Whitespace
// around it is dropped, so a trailing newline on one instance's copy doesn't
// make its tokens fail on another's. latin1 maps every byte to one character
// and back, so trimming works on a file of raw random bytes too.
function readTokenSecret(secretNode: config.ConfigNode | null) {
  if (!secretNode)
    return null;
  var secretPath = secretNode.values.path;
  var text;
  try {
    text = fs.readFileSync(secretPath, 'latin1');
  } catch (err: any) {
    // A new error, without err.code: server-init reports any ENOENT as the
    // config file itself being missing.
    throwForNode(secretNode, new Error('sockjs_token_secret_file: could not ' +
      'read "' + secretPath + '": ' + err.message));
  }
  var secret = Buffer.from(text.trim(), 'latin1');
  if (secret.length < 32) {
    throwForNode(secretNode, new Error('sockjs_token_secret_file: "' +
      secretPath + '" must hold a secret of at least 32 characters; ' +
      'generate one with `openssl rand -hex 32`'));
  }
  return secret;
}

/**
 * Delegates requests to sub-routers (locations). Can indicate how well its
 * configuration matches up to a request (`getScore`).
 */
class ServerRouter {
  port: number;
  host: string;
  vhosts: string[];
  $locations: Location[];
  $templateDir?: string;

  constructor(port: number, host: string, vhosts: string[] | undefined, locations: Location[], templateDir?: string) {
    // 0 is a legal port here -- it means an ephemeral port was requested. See
    // getScore, which treats it as matching any port.
    assert(typeof port === 'number' && port >= 0);
    assert(host);
    this.port = port;
    this.host = host;
    this.vhosts = _.invoke(vhosts || [], 'toLowerCase');
    this.$locations = locations;
    this.$templateDir = templateDir;
  }

  /**
   * This score decides which server answers a given request: the one with the
   * highest score, or if two servers have the same score, the first one in the
   * configuration file.
   *
   * A score of 0 or lower means failure--the server is not able to handle
   * the request.
   *
   * - Matching local port number: 0 points
   * - Non-matching local port number: fail
   *
   * - Server has wildcard (*, ::, or 0.0.0.0) for host: 1 point
   * - Server has same local IP address as request: 2 points
   * - Non-wildcard host server and differing request host: fail
   *
   * - Server has no virtual host: 0 points
   * - Server has same virtual host: 3 points
   * - Server has differing virtual host: fail
   */
  getScore(req: Request) {
    var score = 0;

    if (!req.address && !req.connection) {
      logger.warn('Request with no address and no connection: ' + util.inspect(req));
      return 0;
    }

    var address = req.address || req.connection.address();
    var port = address.port;
    var host = address.address;
    var vhost = (req.headers.host || '').split(/:/)[0].toLowerCase();
    if (!req.headers.host) {
      logger.warn('No host header sent by user-agent ' + req.headers['user-agent']);
    }
    // `listen 0` asks the OS for an ephemeral port, so the config has no way
    // to name the port the request will arrive on; treat 0 as matching any.
    if (this.port !== 0 && port != this.port)
      return 0;

    if (iputil.isWildcard(this.host))
      score += 1;
    else if (iputil.equal(this.host, host))
      score += 2;
    else
      return 0;

    if (this.vhosts.length > 0) {
      // TODO: Support non-literal server_name values
      // http://nginx.org/en/docs/http/ngx_http_core_module.html#server_name
      var found = _.find(this.vhosts, function(vh) {
        return vh === vhost;
      });
      if (found) {
        score += 3;
      } else {
        return 0;
      }
    }

    assert(score > 0);
    return score;
  }

  getAppSpec_p(req: Request, res?: Response): Q.Promise<any> {
    assert(this.getScore(req) > 0);

    // Attach the templateDir directly to the request so that we can properly
    // generate pages without needing an AppSpec.
    req.templateDir = this.$templateDir;

    var reqUrl = url_util.parseRequestUrl(req.url);
    var pathname = reqUrl.pathname || '';
    var matches: {location: Location, rest: string, isExact: boolean}[] = [];
    _.each(this.$locations, function(location) {
      var spelled = url_util.matchLocation(pathname, location.$path);
      if (spelled === null)
        return;
      var rest = pathname.substring(spelled.length);
      if (location.$isExactRedirect && rest !== '' && rest !== '/')
        return;
      matches.push({
        location: location,
        rest: rest,
        isExact: spelled === location.$path
      });
    });
    if (!matches.length)
      return Q.resolve(null);

    // Only the innermost location is asked, even if it has no answer: that can
    // mean "not allowed", and an outer one has other settings, such as run_as.
    // If two have the same path, it is the first one.
    var innermost = (_.max as any)(matches, function(match: any) {
      return match.location.$path.split('/').length + (match.isExact ? 0.5 : 0);
    });
    if (innermost.isExact)
      return innermost.location.getAppSpec_p(req, res);

    // The URL spells the location in another way than the config. Redirect,
    // don't just route it from here: a proxy in front may restrict the location
    // by its path, and each spelling would get its own app process.
    var target = innermost.location.$path + innermost.rest + (reqUrl.search || '');
    // SockJS has no `res` to redirect. The target can be this same URL, because
    // the parser escapes some characters itself.
    if (!res || target === req.url)
      return Q.resolve(null);
    res.writeHead(301, {'Location': target});
    res.end();
    return Q.resolve(true);
  }
}

function joinUrlParts(a: string, b: string) {
  return a.replace(/\/$/, '') + '/' + b.replace(/^\//, '');
}

// The URL path of a location, in the form that browsers send it.
function deriveLocationPath(locNode: config.ConfigNode) {
  var path = locNode.values.path;
  while (locNode.parent && locNode.parent.name === 'location') {
    locNode = locNode.parent;
    path = joinUrlParts(locNode.values.path, path);
  }
  if (!/^\//.test(path))
    path = '/' + path;
  return path.replace(/\/{2,}/g, '/')
    .replace(/[^\x21-\x7e]+|["#<>?\\^`{}]/g, encodeURIComponent)
    .replace(/%[0-9a-f]{2}/gi, function(escaped: string) {
      var character = unescape(escaped);
      return /[\w\-.~]/.test(character) ? character : escaped.toUpperCase();
    });
}

/**
 * The user to read the files of a site_dir or app_dir as; see
 * permissions.readFilesAs. Warns if `runas` names no account to do that, or to
 * run apps: then every request there fails, and only this says why up front.
 */
function pickFileReader(locNode: config.ConfigNode, runas: any) {
  var username = permissions.readFilesAs(runas);
  if (username && !permissions.pickRunAs(runas)) {
    var names = runas.join(' ');
    logger.warn('The location "' + deriveLocationPath(locNode) + '" can\'t ' +
      'serve any files or apps, because its run_as names no account. ' +
      ':HOME_USER: only works with user_dirs. Add an account for other ' +
      'locations, as in "run_as ' + names + ' shiny;" (' +
      locNode.getOne('run_as').position + ')');
  }
  return username;
}

function createSiteDir(locNode: config.ConfigNode, node: config.ConfigNode, settings: any): Router {
  var locPath = deriveLocationPath(locNode);
  var rootPath = deriveLocationPath(node.parent);

  var sitedirPath = locNode.getValues('site_dir').rootPath;

  var runas = resolveRunAsUsers(locNode.getValues('run_as').users);
  if (!runas || runas.length == 0)
    throwForNode(locNode, new Error(
        'Required "run_as" directive not present or has no users.'));

  var logdir = locNode.getValues('log_dir').path;
  if (!logdir)
    throwForNode(locNode, new Error(
        'Required "log_dir" directive was not found'));

  var dirIndex = !!locNode.getValues('directory_index').enabled;
  // TODO: Filter on locPath
  var realRouter = new DirectoryRouter(sitedirPath, runas, dirIndex, rootPath,
      logdir, settings, null, pickFileReader(locNode, runas));
  if (locPath !== rootPath) {
    return new router.PrefixFilterRouter(realRouter, locPath);
  } else {
    return realRouter;
  }
}

function createAppDir(locNode: config.ConfigNode, node: config.ConfigNode, settings: any) {
  if (locNode.depth !== (node.depth - 1)) {
    throwForNode(locNode, new Error('A location node may not inherit the app_dir directive.'));
  }

  var locPath = deriveLocationPath(locNode);
  var appdirPath = locNode.getValues('app_dir').path;

  var runas = resolveRunAsUsers(locNode.getValues('run_as').users);
  if (!runas || runas.length == 0)
    throwForNode(locNode, new Error(
        'Required "run_as" directive not present or has no users.'));

  var logdir = locNode.getValues('log_dir').path;
  if (!logdir)
    throwForNode(locNode, new Error(
        'Required "log_dir" directive was not found'));

  assert(appdirPath);
  return new router.SingleAppRouter(
      appdirPath, runas, locPath, logdir, settings,
      pickFileReader(locNode, runas));
}

/**
 * @param userDirsMode A Boolean representing whether we should be operating as
 *   'user_apps' (which ignores the run_as directive), or 'user_dirs' (which 
 *   respects the run_as directive).
 **/
function createUserApps(locNode: config.ConfigNode, node: config.ConfigNode, settings: any,
    userDirsMode?: boolean): Router {
  var locPath = deriveLocationPath(locNode);
  var rootPath = deriveLocationPath(node.parent);

  var userappsNode = locNode.getOne('user_apps');
  var userappsEnabled = node.values.length == 0 || node.values.enabled;
  if (!userappsEnabled) {
    throwForNode(node, new Error('"' + node.args[0] + '" can no longer be used with the user_apps directive. Please omit the user_apps directive instead.'));
  }

  // We initially didn't require that user_apps would have a run_as setting
  // associated with it. So to maintain backwards compatibility, we need to 
  // continue to maintain these different code paths, at least for the time 
  // being. For now, we'll pass the (optional) run_as parameter into the 
  // construction of the UserDirsRouter.
  var runas = null;
  if (userDirsMode)
    runas = resolveRunAsUsers(locNode.getValues('run_as').users);

  var groupsNode = locNode.getOne('members_of');
  var groups = locNode.getValues('members_of').groups || [];
  // groups is a list of group names; map it to a list of numeric group IDs
  groups = _.map(groups, function(group: string) {
    var groupInfo;
    try {
      groupInfo = userDb.lookupGroup(group);
      if (!groupInfo) {
        throwForNode(groupsNode,
            new Error('Group "' + group + '" does not exist'));
      }
    } catch (ex) {
      throwForNode(groupsNode, ex);
    }
    return groupInfo.gid;
  });

  var dirIndex = !!locNode.getValues('directory_index').enabled;

  var realRouter = new UserDirsRouter(rootPath, groups, settings, runas, 
    dirIndex);
  if (locPath !== rootPath) {
    return new router.PrefixFilterRouter(realRouter, locPath);
  } else {
    return realRouter;
  }
}

function createRedirect(locNode: config.ConfigNode, node: config.ConfigNode): Router {
  var locPath = deriveLocationPath(locNode);
  var rootPath = deriveLocationPath(node.parent);

  var redirectArgs = node.values;
  var realRouter = new router.RedirectRouter(
      rootPath, redirectArgs.url, redirectArgs.statusCode, redirectArgs.exact);
  if (locPath !== rootPath) {
    return new router.PrefixFilterRouter(realRouter, locPath);
  } else {
    return realRouter;
  }
}

/**
 * Validates the location node, and returns the appropriate type of router
 * it represents. $path is its URL path. With $isExactRedirect, only that URL
 * is in the location, and nothing below it.
 */
function createLocation(locNode: config.ConfigNode): Location | null {
  // TODO: Include ancestor locations in path
  var path = locNode.values.path;

  var terminalLocation = !locNode.getOne('location', false);
  var node = locNode.getOne(/^site_dir|user_dirs|app_dir|user_apps|redirect$/);
  if (!node) {
    // No directives. Only allow this if child locations exist.
    if (terminalLocation)
      throwForNode(locNode, new Error('location directive must contain (or inherit) one of site_dir, user_apps, app_dir, or redirect'));
    else
      return null;
  }

  var settings = map.create();
  var gaid = locNode.getValues('google_analytics_id').gaid;
  if (gaid)
    settings.gaTrackingId = gaid;

  var logAsUser = locNode.getValues('log_as_user').enabled;
  settings.logAsUser = logAsUser;

  // Add the templateDir to the AppSpec, if we have one.
  var templateDir = locNode.getValues('template_dir').dir;
  if (templateDir){
    settings.templateDir = templateDir;
  }

  settings = configRouterUtil.parseApplication(settings, 
      locNode, true);

  var location = createLocationRouter(locNode, node, settings);
  location.$path = deriveLocationPath(locNode).replace(/\/$/, '');
  location.$isExactRedirect = node.name === 'redirect' && node.values.exact &&
    node.parent === locNode;
  return location;
}

function createLocationRouter(locNode: config.ConfigNode, node: config.ConfigNode, settings: any): any {
  switch (node.name) {
    case 'site_dir':
      return createSiteDir(locNode, node, settings);
    case 'app_dir':
      return createAppDir(locNode, node, settings);
    case 'user_apps':
      return createUserApps(locNode, node, settings);
    case 'user_dirs':
      return createUserApps(locNode, node, settings, true);
    case 'redirect':
      return createRedirect(locNode, node);
    default:
      throwForNode(locNode, new Error('Node name ' + node.name + ' was not expected here'));
  }
}
