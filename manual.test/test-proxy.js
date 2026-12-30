var proxy_http = require('../dist/proxy/http');
var proxy_sockjs = require('../dist/proxy/sockjs');
var router = require('../dist/router/router')
var WorkerRegistry = require('../dist/worker/worker-registry');

var rout = new router.AutouserRouter();
var workers = new WorkerRegistry();

var shinyProxy = new proxy_http.ShinyProxy(
  rout,
  workers,
  {}
);
proxy_sockjs.createServer(rout, workers).installHandlers(shinyProxy.httpServer);
shinyProxy.httpServer.listen(8001);
