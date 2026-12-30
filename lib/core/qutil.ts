/*
 * qutil.ts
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
import Q = require('q');
import _ = require('underscore');

/**
 * Adds an eat() method to promises that swallows exceptions.
 */
(Q as any).makePromise.prototype.eat = function() {
  this.fail(function(err: any) {});
};

/**
 * Takes a function that returns a promise, and returns a wrapped version that
 * ensures that multiple invocations are serialized (only one at a time).
 */
export function serialized<A extends any[], T>(func: (...args: A) => Q.Promise<T>) {
  var currentPromise: Q.Promise<T> | null = null;
  var wrapped = function(this: any, ...args: A): Q.Promise<T> {
    var self = this;
    if (currentPromise) {
      return currentPromise.fin(function() {
        return wrapped.apply(self, args);
      });
    }

    currentPromise = func.apply(self, args);
    
    currentPromise
    .fin(function() {
      currentPromise = null;
    })
    .eat();
    
    return currentPromise;
  };
  return wrapped;
}

/**
 * Starting at the beginning of the array, pass an element to the iterator,
 * which should return a promise. If the promise resolves, test the value
 * using the accept function. If accepted, that value is the result. If not
 * accepted, move on to the next array element.
 *
 * If any of the iterator-produced promises fails, then reject the overall
 * promise with that error.
 *
 * If the end of the array is reached without any values being accepted,
 * defaultValue is the result.
 */
export function forEachPromise_p<T, R>(array: ArrayLike<T>,
    iterator: (el: T) => PromiseLike<R>, accept: (result: R) => any,
    defaultValue?: any): Q.Promise<any> {
  var deferred = Q.defer();
  var i = 0;
  function tryNext() {
    if (i >= array.length) {
      // We've reached the end of the list--give up
      deferred.resolve(defaultValue);
    }
    else {
      try {
        // Try the next item in the list
        iterator(array[i++])
        .then(
          function(result: any) {
            // If the promise returns a result, see if it is acceptable; if
            // so, we're done, otherwise move on to the next item in the list
            if (accept(result)) {
              deferred.resolve(result);
            } else {
              tryNext();
            }
          },
          function(err: any) {
            deferred.reject(err);
          }
        );
      } catch(ex) {
        deferred.reject(ex);
      }
    }
  }
  tryNext();
  return deferred.promise;
}

/**
 * Pass in a synchronous function, returns a promise-returning version
 */
export function wrap<A extends any[], T>(func: (...args: A) => T | PromiseLike<T>) {
  return function(this: any, ...args: A): Q.Promise<T> {
    try {
      return Q.resolve(func.apply(this, args));
    } catch(err) {
      return Q.reject(err);
    }
  }
}

/**
 * Pass in a collection and a promise-returning function, and map_p will
 * do a sequential map operation and resolve to the results.
 */
export function map_p<T, R>(collection: ArrayLike<T>, func_p: (el: T) => PromiseLike<R>): Q.Promise<R[]> {
  if (collection.length === 0)
    return Q.resolve([]);

  var results: R[] = [];

  var lastFunc: Q.Promise<any> = Q.resolve(true);

  _.each(collection, function(el: any, index: number) {
    lastFunc = lastFunc.then(function() {
      return func_p(collection[index])
      .then(function(result: any) {
	results[index] = result;
	return results;
      });
    });
  });

  return lastFunc;
}
