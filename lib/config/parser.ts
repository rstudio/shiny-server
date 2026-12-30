/*
 * parser.ts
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
import assert = require('assert');
import _ = require('underscore');
import lexer = require('./lexer');

var TT = lexer.TT;

export class Directive {
  nameToken: lexer.Token | null;
  args: lexer.Token[];
  children: Directive[];

  constructor(nameToken: lexer.Token | null, args: lexer.Token[], parent: Directive | null, children: Directive[]) {
    this.nameToken = nameToken;
    this.args = args;
    this.children = children;
  }

  getName(): any {
    return this.nameToken ? this.nameToken.content : null;
  }
  getArgs() {
    return _.pluck(this.args, 'content');
  }
  getPosition() {
    return this.nameToken ? this.nameToken.position : null;
  }
}

export class ConfigParser {
  $tokens: lexer.Lexer;
  $lastKnownPos: any;

  constructor(data: string, pathHint?: string) {
    this.$tokens = new lexer.Lexer(data, pathHint);
  }

  parse() {
    try {
      var rootScope = new Directive(null, [], null, []);
      this.$parseChildDirectives(rootScope, true);
      return rootScope;
    } catch (err: any) {
      if (err.position) {
        err.message += ' (' + err.position.toString() + ')';
      }
      throw err;
    }
  }

  $parseChildDirectives(parent: Directive, atRoot: boolean) {
    while (true) {
      var nextDirective = this.$parseOne(parent);
      if (nextDirective === null) {
        // The data ended.
        if (atRoot)
          return;
        else {
          this.$throw(new Error('The scope was never closed'),
            parent.getPosition());
        }
      } else if (nextDirective === false) {
        // The scope closed.
        if (atRoot) {
          this.$throw(new Error('Unexpected } character encountered'));
        }
        return;
      } else {
        parent.children.push(nextDirective);
      }
    }
  }

  $parseOne(parent: Directive): Directive | null | false {
    var nameToken;
    var token;

    while (true) {
      nameToken = this.$nextToken();
      // No more data.
      if (nameToken.type === TT.EOD)
        return null;
      // Scope closed.
      if (nameToken.type === TT.CLOSEBRACE)
        return false;
      // Statement terminated (it was empty); get the next one.
      if (nameToken.type === TT.TERM)
        continue;
      if (nameToken.type !== TT.WORD) {
        this.$throw(new Error('Unexpected token encountered: ' +
            nameToken.content));
      }

      // The nameToken is TT.WORD, we're good.
      var directive = new Directive(nameToken, [], parent, []);

      // Now let's look for args (words), '{', or ';'
      while (true) {
        token = this.$nextToken();
        switch (token.type) {
          case TT.WORD:
            directive.args.push(token);
            continue;
          case TT.OPENBRACE:
            this.$parseChildDirectives(directive, false);
            return directive;
          case TT.CLOSEBRACE:
            this.$throw(
                new Error('Unexpected } character (did you leave a semicolon off the previous directive?)'));
          case TT.TERM:
            return directive;
          case TT.EOD:
            this.$throw(
                new Error('Unterminated directive; did you leave off a semicolon?'),
                    nameToken.position);
          default:
            assert(false, 'Programmer error: Forgot to handle ' + token.type);
        }
      }
    }
  }

  $nextToken() {
    while (true) {
      var t = this.$tokens.nextToken();
      switch (t.type) {
        // Filter out whitespace and comments
        case TT.WS:
        case TT.COMMENT:
          continue;
        default:
          this.$lastKnownPos = t.position;
          return t;
      }
    }
  }

  $throw(err: any, position?: any): never {
    position = position || this.$lastKnownPos;
    if (position)
      err.position = position;
    throw err;
  }
}