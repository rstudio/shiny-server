#!/usr/bin/env node

// `npm install` runs this. Where a ready-built file in lib/native works, or
// outside Linux, it does nothing. Elsewhere, such as on other processors, it
// compiles src/posix.cc for this machine.
//
// Uses the compiler in $CXX, or else c++.
//
// Why not node-gyp: src/posix.cc is one file, only for Linux, with no other
// libraries, so one compiler command is enough. node-gyp would need that same
// compiler, and also Python, make and a binding.gyp.

import child_process from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.join(import.meta.dirname, '..');
const output = path.join(root, 'lib/native/posix-compiled-here.node');

if (process.platform === 'linux' && !works(`posix-linux-${process.arch}.node`))
  compile();

function works(name: string) {
  try {
    createRequire(import.meta.url)(path.join(root, 'lib/native', name));
    return true;
  } catch (err) {
    return false;
  }
}

function compile() {
  // Node comes with its headers. The package is for a Node that doesn't, and is
  // only there in a development install.
  const headers = [
    path.join(path.dirname(process.execPath), '../include/node'),
    path.join(root, 'node_modules/node-api-headers/include')
  ].find(dir => fs.existsSync(path.join(dir, 'node_api.h')));
  if (!headers)
    fail('Could not find node_api.h, which comes with Node.js.',
      'install Node.js from nodejs.org, or the development package of your Node.js.');

  const compiler = process.env.CXX || 'c++';
  console.log(`No ready-built file works here, so compiling src/posix.cc with ${compiler}.`);
  // To another name first, so that a failure doesn't leave half a file.
  const unfinished = output + '.tmp';
  const result = child_process.spawnSync(compiler, [
    '-std=c++17', '-O2', '-DNAPI_VERSION=8',
    '-D_FILE_OFFSET_BITS=64', // For files over 2 GB on 32-bit machines.
    '-fPIC', '-fvisibility=hidden', '-shared', '-pthread', '-I', headers, '-o', unfinished,
    path.join(root, 'src/posix.cc')
  ], {stdio: 'inherit'});
  if (result.error || result.status !== 0)
    fail(result.error ? result.error.message : `${compiler} failed.`,
      'install a C++ compiler, such as g++, and the Linux headers, or set CXX to the compiler to use.');
  fs.renameSync(unfinished, output);
}

function fail(message: string, fix: string): never {
  console.error(`Could not compile the native part of Shiny Server. ${message} Fix: ${fix}`);
  process.exit(1);
}
