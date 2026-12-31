#!/usr/bin/env node

import http from 'node:http';
import { parse } from 'node:url';
import WebSocket from 'faye-websocket';

// Set SOCKET_PATH to a full path to force all HTTP and WS requests
// to go to a Unix domain socket rather than over TCP/IP.
var SOCKET_PATH: string | null = null;

// Set to true if the target URL is a Shiny Server instance; set it
// to false if the target URL is running on a bare Shiny instance.
var SHINY_SERVER = true;

// Loads the page, everything the page links to, and a session.
// The appUrl should end with a slash.
class AppLoader {
  _urlLoader: UrlLoader;
  _wsLoader: WebSocketLoader;

  constructor(appUrl: string, urls: string[], initMsg: object) {
    this._urlLoader = new UrlLoader(appUrl, urls, function(data) {
      return data.replace(/"entropy":\d+/, '"entropy":[redacted]');
    });
    this._wsLoader = new WebSocketLoader(appUrl, initMsg);
  }

  run_p() {
    return Promise.all([
      this._urlLoader.run_p(),
      this._wsLoader.run_p()
    ]);
  }
}

function get_p(url: string): Promise<{status: number, body: string}> {
  var options: http.RequestOptions = parse(url);

  if (typeof(SOCKET_PATH) === 'string') {
    options.host = null;
    options.hostname = null;
    options.port = null;
    options.socketPath = SOCKET_PATH;
  }

  return new Promise((resolve, reject) => {
    http.get(options, res => {
      var body = '';
      res.setEncoding('utf8');
      res.on('data', function(chunk) { body += chunk; });
      res.on('end', function() { resolve({status: res.statusCode!, body}); });
      res.on('error', reject);
    })
    .on('error', reject);
  });
}

// The scripts and stylesheets that the app's page loads from the same server.
async function findAssets_p(appUrl: string) {
  const {status, body} = await get_p(appUrl);
  if (status !== 200)
    throw new Error('Status code ' + status + ' for URL ' + appUrl);
  return Array.from(body.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+)"/g),
    match => match[1].replace(/&amp;/g, '&')).filter(url => !/^(\w+:|\/)/.test(url));
}

class WebSocketLoader {
  _appUrl: string;
  _initMsg: object;

  constructor(appUrl: string, initMsg: object) {
    this._appUrl = appUrl;
    this._initMsg = initMsg;
  }

  async run_p() {
    var options: {socketPath?: string} = {};
    if (typeof(SOCKET_PATH) === 'string')
      options.socketPath = SOCKET_PATH;
    var ws = new WebSocket.Client(await this._url_p(), undefined, options);
    try {
      await this._waitForOutput_p(ws);
    } finally {
      ws.close();
    }
  }

  async _url_p() {
    const wsUrl = this._appUrl.replace(/^http/, 'ws');
    if (!SHINY_SERVER)
      return wsUrl + 'websocket/';
    // Shiny Server only accepts a session with a token for this app.
    const token = await get_p(this._appUrl + '__token__');
    if (token.status !== 200)
      throw new Error('Status code ' + token.status + ' for __token__');
    var ent1 = Math.floor(100 + Math.random() * 899);
    var ent2 = Math.floor(100000000 + Math.random() * 900000000);
    return wsUrl + '__sockjs__/t=' + token.body + '/' + ent1 + '/' + ent2 + '/websocket';
  }

  _waitForOutput_p(ws: any) {
    return new Promise<void>((resolve, reject) => {
      var outputReceived = false;

      const onOpen = () => {
        var initMsg = JSON.stringify(this._initMsg);

        // Shiny Server puts sessions in numbered channels ("0|o|" opens one,
        // "0|m|" is a message), and SockJS expects an array of messages.
        if (SHINY_SERVER)
          initMsg = JSON.stringify(['0|o|', '0|m|' + initMsg]);
        ws.send(initMsg);
      };
      ws.on('open', function() {
        if (!SHINY_SERVER)
          onOpen();
      });
      ws.on('message', function(event: {data: string}) {
        try {
          var messages: any[];
          // Check for SockJS framing; see "Protocol and framing" at
          // http://sockjs.github.io/sockjs-protocol/sockjs-protocol-0.3.3.html
          if (event.data === 'o') {
            if (SHINY_SERVER)
              onOpen();
            return;
          } else if (event.data === 'h' || event.data[0] === 'c') {
            return;
          } else if (event.data[0] === 'a') {
            messages = JSON.parse(event.data.substring(1)).map(function(msg: string) {
              var frame = /^0\|([mc])\|([^]*)$/.exec(msg);
              if (!frame || frame[1] === 'c')
                throw new Error('The session was closed: ' + msg);
              return JSON.parse(frame[2]);
            });
          } else {
            // Raw WebSocket
            messages = [JSON.parse(event.data)];
          }

          messages.forEach(function(msg) {
            if (msg.values) {
              outputReceived = true;
              ws.close();
            }
          })
        } catch (e) {
          console.log(event.data);
          reject(e);
        }
      });
      ws.on('close', function() {
        if (!outputReceived) {
          reject(new Error('Websocket closed without receiving output'));
        } else {
          resolve();
        }
      });
      ws.on('error', function() {
        reject(new Error('ws error event fired'));
      });
    });
  }
}

class UrlLoader {
  _results: Record<string, string>;
  _urls: string[];
  _filter: (data: string) => string;

  constructor(baseUrl: string, urls: string[], filter: (data: string) => string) {
    this._results = {};
    this._urls = urls.map(function(url) { return baseUrl + url; });
    this._filter = filter;
  }

  run_p() {
    return Promise.all(this._urls.map(url => this._load_p(url)));
  }

  async _load_p(url: string) {
    const {status, body} = await get_p(url);
    if (status !== 200) {
      console.log(body);
      throw new Error('Status code ' + status + ' for URL ' + url);
    }

    const respdata = this._filter(body);
    if (typeof(this._results[url]) === 'undefined') {
      this._results[url] = respdata;
    } else if (this._results[url] !== respdata) {
      console.log(
        '\n\n\nEXPECTED: =================\n\n' +
        this._results[url] +
        '\n\n\nACTUAL: ===================\n\n' +
        respdata +
        '\n\n'
      );
      throw new Error('Unexpected results for URL ' + url);
    }
  }
}

var argv = process.argv;

if (argv.length < 3) {
  console.error('\nUsage: loadtest.mts <shiny-url> [session-count]\n');
  console.error('where <shiny-url> points to a shiny-server-hosted 01_hello.');
  console.error('The default value for session-count is 200.');
  console.error();
  console.error('To change to a different app, capture the "init" websocket');
  console.error('message using the Network tab in Chrome Developer Tools and');
  console.error('modify the end of this script.');
  console.error();
  console.error('To use a raw Shiny app instead of shiny-server, modify the');
  console.error('SHINY_SERVER variable at the top of this script.')
  console.error();
  process.exit(1);
}

// Make sure we can open a whole lot of concurrent HTTP connections
http.globalAgent.maxSockets = 750;
var url = process.argv[2];
var sessionCount = +(argv[3] || 200);
console.log('URL:        ' + url);
console.log('Sessions:   ' + sessionCount);

// The second parameter is the message that will be sent to the server upon
// websocket connection. This needs to be tailored for each application; this 
// one is for the Shiny 01_hello example app.
const urls = ['', ...await findAssets_p(url)];
if (SHINY_SERVER)
  urls.push('__sockjs__/info');
var appLoader = new AppLoader(url, urls, {
  "method":"init",
  "data":{
    "obs":500,
    ".clientdata_output_distPlot_width":910,
    ".clientdata_output_distPlot_height":400,
    ".clientdata_output_distPlot_hidden":false,
    ".clientdata_pixelratio":1,
    ".clientdata_url_protocol":"http:",
    ".clientdata_url_hostname":"localhost",
    ".clientdata_url_port":"8100",
    ".clientdata_url_pathname":"/",
    ".clientdata_url_search":"",
    ".clientdata_url_hash_initial":"",
    ".clientdata_singletons":"d9824d41b9a6aefe883ba073d83925ecd8434247",
    ".clientdata_allowDataUriScheme":true,

  }
});

var promises: Promise<unknown>[] = [];
for (var i = 0; i < sessionCount; i++)
  promises.push(appLoader.run_p());
await Promise.all(promises);
console.log('All sessions received output.');
