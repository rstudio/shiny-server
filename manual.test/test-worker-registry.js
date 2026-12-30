var util = require('util');
require('../dist/core/log')
var { AppSpec } = require('../dist/worker/app-spec');
var WorkerRegistry = require('../dist/worker/worker-registry');

var registry = new WorkerRegistry();
registry.getWorker_p(new AppSpec(
  '/Users/jcheng/ShinyApps/diamonds', 'jcheng', '', null, {}))
.then(function(info) {
  logger.info(util.inspect(info));
})
.done();

registry.getWorker_p(new AppSpec(
  '/Users/jcheng/ShinyApps/diamonds', 'jcheng', '', null, {}))
.then(function(info) {
  logger.info(util.inspect(info));
})
.done();
