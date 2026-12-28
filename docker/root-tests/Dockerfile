# Runs the tests that need Linux and root: acting as another user when reading
# files and writing logs in user_dirs/user_apps home directories, reading files
# in site_dir and app_dir as the run_as account, and opening bookmark folders,
# app logs and the access log as root. Use it through `npm run test:root`, which picks
# the Node version from .nvmrc.
ARG NODE_VERSION
FROM node:${NODE_VERSION}-bookworm

# setfacl, for the ACL test.
RUN apt-get update && apt-get install -y --no-install-recommends acl \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /shiny-server

# Installs the dependencies and compiles src/posix.cc. nodedir: use the
# headers that come with the image, rather than downloading them.
COPY package.json npm-shrinkwrap.json .npmrc binding.gyp ./
COPY src ./src
RUN npm_config_nodedir=/usr/local npm ci

COPY . .

CMD ["npx", "mocha", "test/read-as-user-root.js", "test/user-log-root.js", "test/app-log-root.js", "test/root-path-root.js", "test/root-path.js", "test/site-files-root.js", "test/user-files-root.js"]
