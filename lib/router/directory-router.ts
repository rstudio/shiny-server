/*
 * directory-router.ts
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
import fs = require('fs');
import path = require('path');
import send = require('send');
import url_util = require('../core/url-util');
import regexp_quote = require('../core/re-quote');
import _ = require('underscore');
import { crashOnFailure, ignoreFailure, forEachPromise_p, map_p } from '../core/promises';
import render = require('../core/render');
import { AppSpec } from '../worker/app-spec';
import readAsUser = require('../core/read-as-user');
import type { Request, Response } from '../types';

// Serve .R files as text/R rather than letting the browser download them.
// send 1.x dropped its own `mime` re-export and delegates to the mime-types
// package, so this reaches in there instead. It works because send resolves
// the same hoisted mime-types instance we do -- which is why mime-types is a
// direct dependency rather than something we borrow transitively.
require('mime-types').types['r'] = 'text/R';

// The files that make a directory an app, or the index of one, by the names
// they usually have. (Any other .Rmd or .qmd makes it an app as well.)
var APP_FILES = ['server.R', 'server.r', 'app.R', 'app.r', 'app.py',
  'index.Rmd', 'index.qmd', 'index.html', 'index.htm'];

/**
 * @param {String} root The root directory from which to serve content/apps
 * @param {String} runas The username of the user we should impersonate when
 *   serving up apps
 * @param {Boolean} dirIndex True if directory index should be shown when
 *   index.html is not found.
 * @param {String} logdir Directory in which to create log files for apps
 * @param {Object} settings Settings to pass through to AppSpec
 * @param {RegExp} blacklist If present, will forbid any request that matches
 *   this pattern with the URL starting after the end of the prefix.
 * @param {String} readFilesAs If present, serve only what the user with this
 *   name could read. See lib/core/read-as-user.ts. In a home directory this is
 *   its user; in a site_dir, see permissions.readFilesAs.
 */
class DirectoryRouter {
  $root: string;
  $runas: any;
  $dirIndex: boolean;
  $logdir: string;
  $settings: any;
  $blacklist: RegExp | null;
  $readFilesAs: string | null;
  $rePath: RegExp;

  constructor(root: string, runas: any, dirIndex: boolean, prefix: string, logdir: string, settings: any, 
    blacklist?: RegExp | null, readFilesAs?: string | null) {
    prefix = prefix.replace(/\/$/m, ''); // strip trailing slash, if any
    this.$root = root;
    this.$runas = runas;
    this.$dirIndex = dirIndex;
    this.$logdir = logdir;
    this.$settings = settings;
    this.$blacklist = blacklist || null;
    this.$readFilesAs = readFilesAs || null;

    // ?= used for 0-width positive lookahead. So match any string starting with
    // the prefix followed by a / or one that ends after the prefix.
    this.$rePath = new RegExp('^' + regexp_quote(prefix) + '(?=/|$)');
  }

  async getAppSpec_p(req: Request, res?: Response): Promise<any> {
    var self = this;

    var reqUrl = url_util.parseRequestUrl(req.url);

    var pathname = reqUrl.pathname!;
    var m = this.$rePath.exec(pathname);
    if (!m)
      return null;
    var prefix = m[0];
    var suffix = pathname.substring(prefix.length);

    // Disallow hidden path elements, ".", and "..". The blacklist must see
    // the path the file system will be asked for, not the URL's spelling of
    // it: /%6Cog and //log both reach "log".
    if (/\/\./.test(url_util.decodePath(pathname)) ||
        (this.$blacklist &&
          this.$blacklist.exec(path.normalize(url_util.decodePath(suffix))))) {
      // A SockJS connection arrives with no `res` (see sockjs.ts), and
      // writing a 403 to it would throw and take the whole server down.
      // Refuse it the way any unroutable SockJS URL is refused.
      if (!res)
        return null;
      render.sendPage(res, 403, 'Forbidden', {
        template: 'error-403',
        templateDir: self.$settings.templateDir
      });
      return true;
    }

    var candidates = extractUnescapedDirs(suffix);
    if (!candidates || candidates.length == 0) {
      return null;
    }

    var appDir = '';
    var subpath: any;
    try {
      subpath = await this.$findShinyDir_p(candidates);
      if (subpath && subpath.res) {
        appDir = path.join(self.$root, subpath.res.path);
        if (!await self.$mayRevealApp_p(appDir, subpath.res.path))
          subpath = {isHidden: true};
      }
    } catch(err: any) {
      logger.error('Error finding Shiny dir: ' + err.message);
      subpath = {isHidden: true};
    }

    // There is, or may be, an app that we can't show. Don't serve static
    // files either: that would hand out its source.
    if (subpath && subpath.isHidden)
      return null;
    if (subpath && subpath.res) {
      // Shiny directory was found
      if (subpath.res.rawPath == suffix) {
        // Trailing slash was missing; redirect to add it. (Not expected for
        // SockJS, which has no `res` to redirect.)
        if (!res)
          return null;
        res.writeHead(301, {
          'Location': reqUrl.pathname + '/' + (reqUrl.search || '')
        });
        res.end();
        return true;
      }
      else {
        var relURL = suffix.substring(subpath.res.rawPath.length);

        if (res && subpath.indexHtml && relURL === '/'){
          logger.debug("Serving index.html in lieu of index.Rmd.");
          // This implies that we did not have an index.Rmd (in which case
          // we would just run the app normally), but that we DO have an 
          // index.html file. We want to make an exception to our general flow
          // and, if the base URL is requested, serve this index.html file as
          // rmarkdown would just return a 404.
          var indexPath = path.join(appDir, subpath.indexHtml);
          if (self.$readFilesAs) {
            var content: Buffer;
            try {
              content = await readAsUser.readFileAsUser(
                await self.$fileUser_p(), indexPath);
            } catch(err) {
              logUserReadFailure(err, indexPath);
              return null;
            }
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(content, 'utf-8');
            return true;
          }
          crashOnFailure(fs.promises.readFile(indexPath)
          .then(function(content){
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end(content, 'utf-8');
          }, function(err){
            logger.warn("Attempting to serve an index.html file for an Rmd directory, but unable to read file: " + indexPath);
            render.sendPage(res, 500, 'Error Reading Index', {
              template: 'error-500',
              templateDir: self.$settings.templateDir
            });
          })
          .catch(function(err) {
            // A mistake in a custom template, for example.
            logger.error('Error serving ' + indexPath + ': ' + err.message);
            if (!res.headersSent)
              res.statusCode = 500;
            res.end();
          }));
          return true;
        }

        // deep clone settings to avoid others updating this object
        var settings =  JSON.parse(JSON.stringify(self.$settings));

        // Specify whether we're dealing with an Rmd or a Shiny app.
        settings.mode = subpath.type;

        // Valid request in an application path
        var as = new AppSpec(appDir,
          self.$runas, prefix + subpath.res.rawPath, self.$logdir,
            settings);
        return as;
      }
    } else {
      // Not in Shiny app directory; serve statically. SockJS has no `res`
      // to serve to.
      if (!res)
        return null;
      return self.$staticServe_p(req, res, reqUrl, suffix);
    }
  }

  $staticServe_p(req: Request, res: Response, reqUrl: any, suffix: string): Promise<any> {
    var self = this;
    var deferred = Promise.withResolvers<any>();

    function onError(err: any) {
      if (err.status == 404)
        deferred.resolve(null);
      else
        deferred.reject(err);
    }

    function onStream() {
      deferred.resolve(true);
    }

    // Called when the URL requested is a directory. `dirPath` is the
    // filesystem path that send resolved the URL to.
    function onDirectory(this: any, _res: any, dirPath: string) {
      var this_SendStream = this;
      if (!self.$readFilesAs) {
        serveDirectory(this_SendStream);
        return;
      }

      // With $readFilesAs, check that the user could enter this directory
      // before revealing anything about it; even the trailing-slash redirect
      // would reveal that it exists. If not, answer exactly as for a path
      // that doesn't exist. (The user can swap the path after this check.
      // The most that reveals is that some other path is a directory: every
      // read below repeats the check.)
      self.$fileUser_p().then(function(user) {
        return readAsUser.checkDirectoryAsUser(user, dirPath);
      }).then(
        function() {
          serveDirectory(this_SendStream);
        },
        function(err) {
          logUserReadFailure(err, dirPath);
          deferred.resolve(null);
        }
      ).catch(function(err) {
        deferred.reject(err);
      });
    }

    function serveDirectory(this_SendStream: any) {
      if (!/\/$/.test(reqUrl.pathname)) {
        // No trailing slash? Redirect to add one
        res.writeHead(301, {
          'Location': reqUrl.pathname + '/' + (reqUrl.search || '')
        });
        res.end();
        deferred.resolve(true);
        return;
      }

      var indexPath = path.normalize(path.join(
        self.$root, url_util.decodePath(this_SendStream.path), 'index.html'));

      self.$indexHtmlState_p(indexPath).then(function(state) {
        if (state === 'refused') {
          // Answer as for a path that doesn't exist. Falling back to the
          // listing instead would reveal that the index.html is there, or
          // where its symlink leads.
          deferred.resolve(null);
        } else if (state === 'present') {
          // index.html exists, just serve that. This is the same as
          // the below call except without onDirectory and without
          // .index(false). The deferred is settled by onStream or onError,
          // not here: with $readFilesAs, the user may not be allowed to
          // read this index.html, and that comes back as a 404 error.
          var indexStream = send(req, suffix, {root: self.$root})
            .on('error', onError)
            .on('stream', onStream);
          self.$restrictToUser(indexStream);
          indexStream.pipe(res);
        } else {
          // Either serve up 404, or the directory auto-index
          if (!self.$dirIndex) {
            deferred.resolve(null);
          } else {
            deferred.resolve(
              self.$autoindex_p(req, res, this_SendStream.path, self.$blacklist)
            );
          }
        }
      }).catch(function(err) {
        deferred.reject(err);
      });
    }

    var fileStream = send(req, suffix, {root: this.$root, index: false})
      .on('error', onError)
      .on('directory', onDirectory)
      .on('stream', onStream);
    this.$restrictToUser(fileStream);
    fileStream.pipe(res);

    return deferred.promise;
  }

  // With $readFilesAs, makes `sendStream` serve only files the user could
  // read. Without it, does nothing.
  $restrictToUser(sendStream: any) {
    if (this.$readFilesAs)
      serveOnlyWhatUserCanRead(sendStream, this.$fileUser_p());
  }

  // With $readFilesAs, resolves to its FileUser (lib/core/read-as-user).
  // The user and group lookup happens here, only once something is about to
  // be read. user-db.ts keeps the answer, but still: requests that read
  // nothing, such as app pages and websockets, don't wait on it, except for an
  // app behind a symlink in a home directory ($mayRevealApp_p), or in a folder
  // that can't be listed. Where users come from LDAP, it is a network call.
  async $fileUser_p(): Promise<readAsUser.FileUser> {
    return readAsUser.requireFileUser(this.$readFilesAs!);
  }

  // Resolves to 'present' or 'absent' for the index.html at `indexPath`. With
  // $readFilesAs, the user opens it, and anything other than "not
  // there" resolves to 'refused'. Asking root instead (fs.exists) would let
  // the user learn whether any path on the system exists, by pointing a
  // symlink at it and seeing whether a listing comes back. On Linux the
  // kernel answers as the user, so 'absent' only comes back where the user
  // could have found that out themselves. (The owner-only fallback opens as
  // root, so there it still tells "missing" from "not yours"; it is for
  // development only.)
  async $indexHtmlState_p(indexPath: string) {
    if (!this.$readFilesAs)
      return await exists_p(indexPath) ? 'present' : 'absent';

    try {
      var opened = await readAsUser.openFileAsUser(
        await this.$fileUser_p(), indexPath);
    } catch(err: any) {
      if (err.code === 'ENOENT' || err.code === 'ENOTDIR')
        return 'absent';
      logUserReadFailure(err, indexPath);
      return 'refused';
    }
    // Only the answer is needed. Serving it opens it again, as the user.
    closeQuietly(opened.fd);
    return 'present';
  }

  async $autoindex_p(req: Request, res: Response, apath: string, filter: RegExp | null) {
    var unescapedPath = url_util.decodePath(apath);
    var dirpath = path.normalize(path.join(this.$root, unescapedPath));
    var self = this;

    function isListed(name: string) {
      // reject hidden files
      if (/^\./.test(name))
        return false;
      return !(filter && filter.test(unescapedPath + name));
    }

    var entries: any = await this.$listDirectory_p(dirpath, isListed);
    if (!entries) {
      // The user may not list this directory. Answer as if it didn't exist.
      return null;
    }

    entries.sort(function (a: any, b: any) {
      return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    });
    var files: any[] = [];
    var dirs: any[] = [];
    _.each(entries, function(entry: any) {
      if (entry.isDirectory) {
        dirs.push(entry.name);
      } else {
        files.push(entry.name);
      }
    });
    function linkifyAll(names: string[]) {
      return _.map(names, function(name) {
        return {
          name: name,
          url: encodeURIComponent(name)
        };
      });
    }
    files = linkifyAll(files);
    dirs = linkifyAll(dirs);

    render.sendPage(res, 200, 'Index of ' + unescapedPath, {
      template: 'directoryIndex',
      templateDir: self.$settings.templateDir,
      vars: {
        files: files,
        dirs: dirs,
      }
    });

    return true;
  }

  // Resolves to the entries of `dirpath` whose names pass `isListed`, as
  // {name, isDirectory} objects. With $readFilesAs, resolves to null if
  // the user may not list it.
  async $listDirectory_p(dirpath: string, isListed: (name: string) => boolean): Promise<any> {
    if (this.$readFilesAs) {
      // Entry types come from the directory listing itself, except that a
      // symlink is followed, as the user. One they can't follow is listed as a
      // file; following it as root would reveal what it points to.
      try {
        var user = await this.$fileUser_p();
        var dirents = await readAsUser.listDirectoryAsUser(user, dirpath);
        return _.compact(await map_p(_.filter(dirents, function(dirent) {
          return isListed(dirent.name);
        }), async function(dirent) {
          if (!dirent.isSymbolicLink())
            return {name: dirent.name, isDirectory: dirent.isDirectory()};
          try {
            await readAsUser.checkDirectoryAsUser(user,
              path.join(dirpath, dirent.name));
            return {name: dirent.name, isDirectory: true};
          } catch(err: any) {
            // Leave out a broken symlink, as below, or one that loops.
            return err.code === 'ENOENT' || err.code === 'ELOOP' ? null :
              {name: dirent.name, isDirectory: false};
          }
        }));
      } catch(err) {
        logUserReadFailure(err, dirpath);
        return null;
      }
    }

    var names = await fs.promises.readdir(dirpath);
    return _.compact(await map_p(_.filter(names, isListed), async function(name) {
      try {
        var stat = await fs.promises.stat(path.join(dirpath, name));
        return {name: name, isDirectory: stat.isDirectory()};
      } catch(err: any) {
        // A broken symlink, for example. One bad entry shouldn't take the
        // whole listing down.
        logger.debug('Leaving entry out of directory listing: ' + err.message);
        return null;
      }
    }));
  }

  // $findShinyDir_p looks for apps as root. In a user's home directory, a
  // symlink could lead it to a folder that the user can't enter, and the answer
  // would tell them whether an app is in there. So this resolves to false if
  // they can't enter the app's folder. (The user can swap the symlink in
  // between. That reveals no more than the presence of an app.) If they can
  // enter it but not list it, they could look for app.R there themselves.
  //
  // Without symlinks the folder is in the home directory itself, and there is
  // nothing to hide. That skips the user lookup, which most requests to apps
  // must not wait for (see $fileUser_p). `subpath` is `appDir` below $root.
  async $mayRevealApp_p(appDir: string, subpath: string): Promise<boolean> {
    if (!this.$settings.readFilesAs)
      return true;
    try {
      // ~/ShinyApps can be a symlink too, but the home directory is the admin's.
      var [home, realAppDir] = await Promise.all([
        fs.promises.realpath(path.dirname(this.$root)),
        fs.promises.realpath(appDir)
      ]);
      if (realAppDir !== path.join(home, path.basename(this.$root), subpath))
        await readAsUser.checkDirectoryAsUser(await this.$fileUser_p(), appDir);
      return true;
    } catch(err) {
      logUserReadFailure(err, appDir);
      return false;
    }
  }

  // @param candidates Return value from extractUnescapedDirs. Must not be null.
  async $findShinyDir_p(candidates: UrlDirectory[]): Promise<any> {
    var self = this;

    if (!candidates || candidates.length == 0)
      return null;

    // Returns { exists: true|false, isApp: true|false, isRmd: true|false }
    // `nextName` is what follows the directory in the URL, if anything.
    async function isAppDir_p(dirPath: string, nextName?: string): Promise<any> {
      if (!await exists_p(dirPath))
        return {exists: false};

      try {
        var entries = await list_p(dirPath, nextName);
      } catch(err: any) {
        if (err.code == 'ENOTDIR')
          return {exists: false};
        // Out of descriptors, for example. There may be an app here.
        throw err;
      }

      var app = _.find(entries, function(entry) {
        return /^server\.r$/i.test(entry);
      });
      var singleApp = _.find(entries, function(entry) {
        return /^app\.r$/i.test(entry);
      });
      var rmd = _.find(entries, function(entry) {
        return /\.[rq]md$/i.test(entry);
      });
      var pyApp = _.find(entries, function(entry) {
        return /^app\.py$/.test(entry);
      });
      var indexRmd = _.find(entries, function(entry) {
        if (/^index\.[rq]md$/i.test(entry)){
          return true;
        }
        return false;
      });
      var indexHtm = _.find(entries, function(entry) {
        if (/index\.htm(l)?$/i.test(entry)){
          return true;
        }
        return false;
      });

      // Give priority to an Rmd index, the fall back to an html index
      return {
        exists: true, 
        isApp: (!!app || !!singleApp), 
        isRmd: !!rmd, 
        isPyApp: !!pyApp, 
        indexType: indexRmd ? 'rmd' : indexHtm ? 'html' : null,
        indexPath: indexRmd || indexHtm
      };
    }

    async function list_p(dirPath: string, nextName?: string) {
      try {
        return await fs.promises.readdir(dirPath);
      } catch(err: any) {
        if (err.code !== 'EACCES' && err.code !== 'EPERM')
          throw err;
        // We may not list it, but files in it can still be found by name.
        // If the URL names an app's file, then this is an app, too.
        return self.$findNames_p(dirPath, APP_FILES.concat(nextName || []));
      }
    }

    return forEachPromise_p(
      candidates,
      async function(subpath): Promise<any> {
        var next = candidates[candidates.indexOf(subpath) + 1];
        var testDirResult = await isAppDir_p(path.join(self.$root, subpath.path),
          next && path.basename(next.path));
        if (!testDirResult.exists)
          return {res : false}; // terminate loop and return false
        else if (!testDirResult.isApp && !testDirResult.isRmd && !testDirResult.isPyApp)
          return {res: null}; // continue loop
        else{
          var type: string | undefined;
          var indexHtml: string | false = false;

          if (testDirResult.isApp){
            type = 'shiny';
          // Before documents: Quarto makes an app.py from a .qmd with Python
          // code. Keep the order in sync with SingleAppRouter.
          } else if (testDirResult.isPyApp) {
            type = 'shiny-python';
          } else if (testDirResult.isRmd){
            type = 'rmd';
            if (testDirResult.indexType === 'html'){
              indexHtml = testDirResult.indexPath;
            }
          }


          // terminate loop and return subpath
          return {
            res: subpath, 
            type: type, 
            indexHtml: indexHtml
          };
        }
      },
      function(result: any) {
        return (result.res !== null);
      },
      null
    );
  }

  // Resolves to those of `names` that exist in `dirPath`. With $readFilesAs,
  // the user looks, as root may not be allowed to (NFS with root_squash).
  async $findNames_p(dirPath: string, names: string[]) {
    var asUser = this.$readFilesAs && readAsUser.kernelCheckAvailable();
    var user = asUser ? await this.$fileUser_p() : null;
    var found = await map_p(names, async function(name) {
      var filePath = path.join(dirPath, name);
      try {
        await (user ? readAsUser.statAsUser(user, filePath) :
          fs.promises.stat(filePath));
        return name;
      } catch(err: any) {
        if (_.contains(NOT_THERE_OR_NOT_ALLOWED, err.code))
          return null;
        throw err;
      }
    });
    return _.compact(found) as string[];
  }
}

function exists_p(filePath: string) {
  return fs.promises.access(filePath).then(function() {
    return true;
  }, function() {
    return false;
  });
}

/**
 * Makes `sendStream` (a SendStream from the `send` package) serve a file
 * only if the user `user_p` resolves to could read it, and serve it from a
 * descriptor opened with the user's permissions. See
 * lib/core/read-as-user.ts for why.
 *
 * `send` stats the requested path as root and then calls its own
 * send(path, stat) method. That method writes the headers from the stat and
 * calls stream(path, options), which opens the path again and pipes it to
 * the response. We replace send() on this one instance so that it opens the
 * file as the user first, then runs send's own code with:
 *
 *   - the stat of the opened descriptor, so every header (size, mtime, ETag)
 *     describes the file the user may read; and
 *   - a stream() that reads from that descriptor instead of opening the path
 *     again.
 *
 * So nothing in the response comes from root's own stat or open of the
 * path. If the user may not read the file, the response is the same 404 as
 * for a file that doesn't exist.
 *
 * send() and stream() are private methods of `send`. If an upgrade changes
 * them, test/directory-router-user.ts fails.
 */
function serveOnlyWhatUserCanRead(sendStream: any, user_p: Promise<readAsUser.FileUser>) {
  // If the file doesn't exist, send() isn't called, and nobody asks for it.
  ignoreFailure(user_p);
  var originalSend = sendStream.send;
  var originalStream = sendStream.stream;

  sendStream.send = function(filePath: string, rootStat: any) {
    user_p.then(function(user) {
      return readAsUser.openFileAsUser(user, filePath);
    }).then(
      function(opened) {
        sendFromDescriptor(opened);
      },
      function(err: any) {
        logUserReadFailure(err, filePath);
        sendStream.error(404);
      }
    ).catch(function(err) {
      // Without this, the request would never be answered.
      logger.error('Error serving ' + filePath + ': ' + err.message);
      sendStream.error(500, err);
    });

    function sendFromDescriptor(opened: readAsUser.OpenedFile) {
      // Until stream() is called, the descriptor is ours to close.
      var streamOwnsDescriptor = false;

      sendStream.stream = function(this: any, streamPath: string, options: any) {
        streamOwnsDescriptor = true;
        // With `fd` set, fs.createReadStream reads from the descriptor and
        // ignores the path. autoClose makes the stream close the descriptor
        // when it ends, fails or is destroyed.
        var fromDescriptor = _.extend({}, options, {
          fd: opened.fd,
          autoClose: true
        });
        return originalStream.call(this, streamPath, fromDescriptor);
      };

      try {
        originalSend.call(sendStream, filePath, opened.stat);
      } finally {
        // send() calls stream() before it returns, or not at all: HEAD
        // requests and 304, 412 and 416 responses have no body.
        if (!streamOwnsDescriptor)
          closeQuietly(opened.fd);
      }
    }
  };
}

// Error codes that mean the path isn't there, or the user may not read it.
// These are the normal reasons to answer 404.
var NOT_THERE_OR_NOT_ALLOWED = [
  'ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'ENAMETOOLONG'
];

/**
 * Logs why `targetPath` couldn't be opened as the user from $readFilesAs. The
 * caller answers 404 either way, so a visitor can't tell "missing" from
 * "not allowed" from "broken"; the log is where an admin can. "Not
 * there" and "not allowed" are routine, so they go to the debug log. Anything
 * else means something is wrong with the server, not the request: the switch
 * to the user's credentials failed (EPERM, as in a container without
 * CAP_SETGID), the process is out of descriptors (EMFILE), an I/O error, or
 * the user and group lookup failed. Those are logged as errors, because
 * otherwise every file quietly becomes a 404.
 */
function logUserReadFailure(err: any, targetPath: string) {
  if (_.contains(NOT_THERE_OR_NOT_ALLOWED, err.code)) {
    logger.debug(err.message);
    return;
  }
  logger.error('Could not open ' + targetPath + ' as its user (' +
    (err.code || 'no code') + '), so answered 404: ' + err.message);
}

function closeQuietly(fd: number) {
  fs.close(fd, function(err) {
    if (err)
      logger.warn('Failed to close descriptor ' + fd + ': ' + err.message);
  });
}

/** A directory in a URL, as extractUnescapedDirs finds it. */
interface UrlDirectory {
  path: string;
  rawPath: string;
}

/**
 * Convert the given /-delimited path into a list of dirs and its original
 * representation in the escaped path. For example:
 *
 * Input: /foo/bar//./this%20that/blah
 * Output: [
 *   { path: 'foo', rawPath: '/foo' },
 *   { path: 'foo/bar', rawPath: '/foo/bar' },
 *   { path: 'foo/bar/this that', rawPath: '/foo/bar//./this%20that' }
 *
 * If .. or escaped / is detected in any of the path elements then null is
 * returned, indicating that the given path could not be safely mapped to
 * a path.
 */
function extractUnescapedDirs(p: string): UrlDirectory[] | null {
  if (p.length < 1) {
    return null;
  }
  if (p.charAt(0) != '/') {
    return null;
  }

  var re = /\/|$/g;
  var m;

  var pathAccum = '';
  var pathElements: UrlDirectory[] = [];

  // It's always possible that the root is an app dir; the regex won't
  // catch that so we add it explicitly
  pathElements.unshift({path: '', rawPath: ''});

  var lastpos = 0;
  var element;
  while (m = re.exec(p)) {
    // This can happen if p ends with /, since we match on $
    if (lastpos > p.length)
      break;
    element = url_util.decodePath(p.substring(lastpos, m.index));
    lastpos = m.index + 1;

    // empty? ignore.
    if (!element) {
      continue;
    }
    // only spaces? bail.
    if (/^\s*$/.test(element))
      return null;
    // ..? bail.
    if (element === '..')
      return null;
    if (element === '.')
      continue;
    // contains \ or / (possible if the / was escaped)? bail.
    if (/[\/\\]/.test(element))
      return null;

    if (pathAccum)
      pathAccum += path.sep;
    pathAccum += element;

    pathElements.push({path: pathAccum, rawPath: p.substring(0, m.index)});
  }
  return pathElements;
}

export = DirectoryRouter;
