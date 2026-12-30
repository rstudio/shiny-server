/*
 * app-config.ts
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
import config = require('../config/config');
import fsutil = require('../core/fsutil');
import map = require('../core/map');
import permissions = require('../core/permissions');
import readAsUser = require('../core/read-as-user');
import paths = require('../core/paths');
import path = require('path');
import _ = require('underscore');
import Q = require('q');
import type { AppSpec } from '../worker/app-spec';
import type { EventEmitter } from 'events';

export class AppConfig {
  $cache: Record<string, any>;

  constructor(eventBus: EventEmitter) {
    this.$cache = map.create();
    var self = this;

    eventBus.on('vacantSched', function(appKey: string){
      delete self.$cache[appKey];
    });
  }

  readConfig_p(appSpec: AppSpec) {
    var key = appSpec.getKey();
    if (_.has(this.$cache, key)){
      // We already have this appSpec cached, just return it.
      return this.$cache[key];
    }

    var appDir = appSpec.appDir;

    var self = this;

    // In a home directory, that user. Elsewhere, the account apps run as.
    var readFilesAs = appSpec.settings.readFilesAs ||
      permissions.readFilesAs(appSpec.runAs);
    if (readFilesAs) {
      var conf = readUserConfig_p(readFilesAs, appDir);
      this.$cache[key] = conf;
      return conf;
    }

    return findConfig_p(appDir)
    .then(function(confPath){
      var schemaPath = paths.projectFile('config/shiny-server-rules.config');

      var conf = config.read_p(
        confPath, 
        schemaPath)
      .then(function(conf) { return warnIfIgnored(conf, confPath); });

      // Cache the response for later use.
      self.$cache[key] = Q.fcall(function(){ return conf;});
      return conf;
    }, function(err){
      // No app configuration file found. Return null.
      self.$cache[key] = Q.fcall(function(){ return null;});
      return null;
    });
  }
  
  /**
   * Supplement the base config with the app-specific config.
   * 
   */ 
  addLocalConfig(baseConfig: any, appConfig: any){
    if (!appConfig || _.size(appConfig) == 0){
      return baseConfig;
    }

    // Filter appConfig to only have whitelisted properties. (Don't allow a local
    // app to overwrite runAs, for instance).
    appConfig = _.pick(appConfig, 'appDefaults', 'scheduler',
        'frame_options');

    // bookmark_state_dir is an admin-scope directive (at $ server location), and
    // allow_app_override is documented as a scheduler override. Letting a
    // .shiny_app.conf set it would have root create and chown directories at an
    // app-chosen path (createBookmarkStateDirectory in app-worker.ts). Drop it
    // so an app can't relocate bookmark storage. Copy appDefaults first; it is
    // the cached parsed config and must not be mutated.
    if (appConfig.appDefaults) {
      appConfig = _.extend({}, appConfig, {
        appDefaults: _.omit(appConfig.appDefaults, 'bookmarkStateDir')
      });
    }

    baseConfig.settings = merge(appConfig, baseConfig.settings);

    return baseConfig;
  }
}


/**
 * Check to see if there's a configuration file in the given app directory,
 * if so, parse it.
 * @param appDir The base directory in which the application is hosted.
 * @return A promise resolving to the path of the application-specific
 *   configuration file
 */
function findConfig_p(appDir: string){
  var filePath = path.join(appDir, ".shiny_app.conf");
  return fsutil.safeStat_p(filePath)
  .then(function(stat: any){
    if (stat && stat.isFile()){
      return (filePath);
    }
    throw new Error('Invalid app configuration file.');
  });
}

/**
 * Reads the .shiny_app.conf in `appDir` with the permissions of the user
 * `username` (see lib/core/read-as-user.ts).
 * Resolves to null if there is no such file, or if the user may not read it.
 * The two cases are deliberately indistinguishable: otherwise a symlink here
 * would reveal whether a file the user can't see exists.
 */
function readUserConfig_p(username: string, appDir: string) {
  var filePath = path.join(appDir, ".shiny_app.conf");
  // If the lookup itself fails, so does this: the file may have settings that
  // matter.
  return Q(readAsUser.lookupFileUser(username))
  .then(function(user) {
    if (!user)
      return null;

    return Q(readAsUser.readFileAsUser(user, filePath))
    .then(function(data) {
      var schemaPath = paths.projectFile('config/shiny-server-rules.config');
      return config.readData_p(data.toString('utf8'), filePath, schemaPath)
      .then(function(conf) { return warnIfIgnored(conf, filePath); });
    }, function(err) {
      if (err.code !== 'ENOENT')
        logger.warn('Ignoring ' + filePath + ': ' + err.message);
      return null;
    });
  });
}

/**
 * Tells the admin when `conf`, read from the .shiny_app.conf at `confPath`,
 * sets something that only the server's config can. Returns `conf`.
 */
function warnIfIgnored(conf: any, confPath: string) {
  ['bookmark_state_dir', 'reconnect_timeout'].forEach(function(name) {
    if (conf.getOne(name, false)) {
      logger.warn('Ignoring ' + name + ' in ' + confPath +
        ': it can only be set in the server\'s configuration file.');
    }
  });
  return conf;
}

export function merge(src: any, target: any){
  for (var el in src){
    // if it's an object (and not an array), recurse.
    if (typeof src[el] === 'object' && 
        Object.prototype.toString.call(src[el]) !== '[object Array]') {
      if (!_.has(target, el)){
        // This object doesn't yet exist in target. Create an empty placeholder
        target[el] = map.create();
      }
      target[el] = merge(src[el], target[el]);
    } else{
      target[el] = src[el];
    }
  }
  return target;
}
