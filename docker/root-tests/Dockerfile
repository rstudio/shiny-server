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

# `npm ci` runs these two scripts, and compile-native.mts looks at lib/native.
COPY package.json package-lock.json .npmrc ./
COPY tools/refuse-npm-install.mjs tools/compile-native.mts ./tools/
COPY lib/native ./lib/native
COPY src ./src
RUN npm ci

COPY . .
RUN npm run build

CMD ["npx", "mocha", "test/read-as-user-root.js", "test/user-log-root.js", "test/app-log-root.js", "test/root-path-root.js", "test/root-path.js", "test/site-files-root.js", "test/native.js"]
