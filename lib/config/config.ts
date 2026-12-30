/*
 * config.ts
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
import Q = require('q');
import _ = require('underscore');
import parser = require('./parser');
import schema = require('./schema');

/**
 * Reads the given config file. The returned promise resolves to the ConfigNode
 * object at the root of the config file.
 *
 * @param {String} path File path for the config file.
 * @returns {Promise} Promise that resolves to ConfigNode.
 */
export function read_p(path: string, schemaPath: string) {
  return Q.nfcall(fs.readFile, path, 'utf8')
  .then(function(cdata: any) {
    return readData_p(cdata, path, schemaPath);
  });
}

/**
 * Like read_p, but for config text the caller has already read.
 *
 * @param {String} cdata The config text.
 * @param {String} pathHint The file it came from, for error messages.
 * @param {String} schemaPath File path for the schema.
 * @returns {Promise} Promise that resolves to ConfigNode.
 */
export function readData_p(cdata: string, pathHint: string, schemaPath: string) {
  return Q.nfcall(fs.readFile, schemaPath, 'utf8')
  .then(function(sdata: any) {
    return schema.applySchema(parse(cdata, pathHint), parse(sdata, schemaPath));
  });
}

/**
 * Reads the given config file.
 *
 * @param {String} path File path for the config file.
 * @returns {ConfigNode} The root ConfigNode.
 */
export function readSync(path: string, schemaPath: string) {
  var configData = parse(fs.readFileSync(path, 'utf8'), path);
  var schemaData = parse(fs.readFileSync(schemaPath, 'utf8'), schemaPath);
  return schema.applySchema(configData, schemaData);
}

export function parse(data: string, pathHint: string) {
  var root = new parser.ConfigParser(data, pathHint).parse();
  return directiveToConfig(root, null);
}

function directiveToConfig(directive: parser.Directive, parent: ConfigNode | null): ConfigNode {
  var depth = parent ? parent.depth + 1 : 0;
  var node = new ConfigNode(parent, directive.getName(), directive.getArgs(),
      directive.getPosition(), depth);
  node.children = _.map(directive.children, function(child) {
    return directiveToConfig(child, node);
  });
  return node;
}

/** What search() accepts. */
export type Criteria =
  string | boolean | RegExp | ((node: ConfigNode) => boolean);

/**
 * A ConfigNode object represents a node in the config tree. Each non-root node
 * has a parent node, a name, and zero or more argument strings. Each node has
 * zero or more children.
 *
 * Examples of simple nodes:
 * user jcheng;
 * autouser on;
 *
 * Examples of nodes with children:
 * location /users {
 *   autouser on;
 * }
 *
 * Nested nodes:
 * server {
 *   port 8080;
 *   location / {
 *     appdir /var/www-shiny/;
 *   }
 * }
 *
 * @constructor
 */
export class ConfigNode {
  parent: any;
  name: string;
  args: any[];
  values: any;
  position: any;
  depth: number;
  children: ConfigNode[];

  constructor(parent: ConfigNode | null, name: string, args: any[], position: any, depth: number) {
    this.parent = parent;
    this.name = name;
    this.args = args;
    this.values = null;
    this.position = position;
    this.depth = depth;
    this.children = [];
  }

  /**
   * Return a single node with the given criteria, if it exists. This node's
   * children are searched first. If no match is found and inherit is true,
   * then recurse to the parent, if any.
   *
   * @param {*} criteria The node criteria. See search().
   * @param {Boolean} [inherit] Whether to search ancestor nodes too.
   * @returns {ConfigNode} A matching ConfigNode object, or null.
   */
  getOne(criteria: Criteria, inherit?: boolean): any {
    if (arguments.length < 2 || typeof inherit === 'undefined')
      inherit = true;

    var predicate = this.$makePredicate(criteria);

    var result = _.find(this.children, predicate);
    if (result)
      return result;
    if (inherit && this.parent)
      return this.parent.getOne(predicate, true);
    else
      return null;
  }

  /**
   * Convenience function that behaves the same as
   * getOne(criteria, [inherit]).values
   * except in the case that getOne finds nothing (or its values field is
   * falsy), in which case an empty object is returned.
   */
  getValues(criteria: Criteria, inherit?: boolean): any {
    if (arguments.length < 2 || typeof inherit === 'undefined')
      inherit = true;

    var node = this.getOne(criteria, inherit);
    return (node && node.values) ? node.values : {};
  }

  /**
   * Return all the nodes that match the given criteria AND are direct children
   * of this config node.
   *
   * @param {*} criteria The node criteria. See search().
   * @returns {Array} Array of matching ConfigNode objects.
   */
  getAll(criteria: Criteria) {
    return _.filter(this.children, this.$makePredicate(criteria));
  }

  /**
   * Convenience function that finds a node using the same behavior as getOne()
   * and, if it exists and has one or more arguments, returns the first arg.
   * If no node is found or it has no arguments then the defaultValue is
   * returned.
   *
   * @param {*} criteria The node criteria. See search().
   * @param {String} [defaultValue] Value to return if no suitable match is found.
   * @param {boolean} [inherit] True if ancestor nodes should be included when
   *   finding a matching node.
   * @returns {String} The string value that was requested, or defaultValue.
   */
  getValue(criteria: Criteria, defaultValue?: any, inherit?: boolean): any {
    if (arguments.length < 3 || typeof inherit === 'undefined')
      inherit = true;
    var match = this.getOne(criteria, inherit);
    if (!match)
      return defaultValue;
    if (match.args.length < 1)
      return defaultValue;
    return match.args[0];
  }

  /**
   * Finds ALL nodes from here and all descendant nodes that match the
   * criteria. If includeSelf, then this node is itself eligible for inclusion
   * in the results (if it matches the criteria, that is).
   *
   * @param {*} criteria The criteria for searching. This can be one of several
   *   types:
   *   * true - Match all nodes
   *   * false - Match no nodes
   *   * String - Match all nodes whose name is === to this string
   *   * Function - Matches all nodes that this function maps to a truthy value
   *   * Regexp - Matches all nodes whose names test true for this regex
   * @param {boolean} includeSelf If false, this node will not be included in
   *   the results even if it matches the criteria.
   * @returns {Array} All the matching nodes (depth-first, preorder).
   */
  search(criteria: Criteria, includeSelf?: boolean, postOrder?: boolean): ConfigNode[] {
    var predicate = this.$makePredicate(criteria);

    var results: ConfigNode[] = [];
    if (includeSelf && !postOrder && predicate(this))
      results.push(this);
    results = _.flatten((results as any[]).concat(
      _.map(this.children, function(child) {
        return child.search(predicate, true, postOrder);
      })
    ));
    if (includeSelf && postOrder && predicate(this))
      results.push(this);
    return results;
  }

  $makePredicate(criteria: any): (node: ConfigNode) => boolean {
    if (criteria === true)
      return function() { return true; };
    if (criteria === false)
      return function() { return false; };

    switch (typeof criteria) {
      case 'function':
        return criteria;
      case 'string':
        return function(node: ConfigNode) { return node.name === criteria; };
      case 'object':
        return function(node: ConfigNode) { return criteria.test(node.name); };
      default:
        throw new Error('Unexpected criteria type ' + (typeof criteria));
    }
  }
}
