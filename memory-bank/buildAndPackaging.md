---
title: Build And Packaging
description: How Shiny Server is vendored and shipped — CMake/CPack orchestration, the vendored Node runtime (ext/node, install-node.sh, bin/node and bin/npm shims, .nvmrc), the vendored pandoc, the launcher script, .deb/.rpm construction with their postinst/posttrans/prerm scripts, the installed /opt/shiny-server layout, systemd service registration, how GitHub Actions builds and Jenkins publishes, developer setup on Linux vs macOS, and the gotchas that break builds.
---

# Build And Packaging

## The shape of the problem

Shiny Server ships as a **self-contained tree under `/opt/shiny-server`** that
carries its own Node.js runtime, its own pandoc, and a full
`node_modules`. It deliberately depends on almost nothing from the host distro
(`CPACK_DEBIAN_PACKAGE_DEPENDS` lists only `libc6 >= 2.7` for Debian;
`CPACK_RPM_PACKAGE_REQUIRES` sets *no* RPM requires at all, and
`CPACK_RPM_PACKAGE_AUTOREQPROV` turns off RPM auto-dependency generation entirely).

The reason is the target audience: sysadmins on long-lived, conservative Linux
boxes (RHEL/CentOS, Ubuntu LTS, SLES) who may have an ancient system Node or
none at all. The price is that the build must *fetch and stage* those runtimes,
and the packaging must stop the distro tooling from mangling bundled binaries.

## Pipeline overview

`packaging/make-package.sh` is the single entry point; everything else is
called from it. The order matters and is non-obvious:

1. Pick the CPack generator: `DEB` if `/etc/debian_version` exists, `RPM` if
   `/etc/redhat-release` does. Can be overridden by `$1`. Also probes for
   `cmake3`/`cpack3` (EL7-era naming).
2. Puts `bin/` on `PATH` so that the vendored `node` shim wins over any system
   Node for the rest of the script.
3. `cmake -DCMAKE_INSTALL_PREFIX=/opt -DPACKAGE_ARCHITECTURE=<arch> ../..` then
   `make`, out of `packaging/build/`. **Configure time** is when pandoc is
   downloaded and when `VERSION`/`GIT_VERSION` are written; **build time** does
   nothing.
4. `./external/node/install-node.sh` — downloads and unpacks the runtime into
   `ext/node/`.
5. `./bin/npm install` (all deps, including dev) → `./bin/npm run build`
   (`tsc`, `lib/` → `dist/`)
   → `./bin/npm install --only=production` to strip dev deps back out before
   the package is assembled.
6. `cpack -G DEB|RPM` — *this* is what actually copies the tree into the
   package, which is why steps 4-5 must precede it.
7. Re-installs devDependencies afterwards so the workspace is usable for tests.

So: nothing is compiled, and no compiler is needed (`project(... NONE)`). The one
piece of C++, `src/posix.cc`, comes ready-built in `lib/native`: run
`tools/build-native.sh` after changing it, and commit the result. That script
downloads a fixed version of Zig, whose C++ compiler makes the same files on any
machine, for x64 and arm64 and for glibc 2.28 (what the bundled Node needs). The
`native` CI job builds them again and compares. On other Linux machines,
`npm install` compiles it (`tools/compile-native.mts`). CMake
is used only as a **staging and packaging engine**. The `package` CI job builds
the .deb in a container without a compiler, installs it, and gets a page from it.

### The launcher

`bin/shiny-server` is a committed shell script that starts the vendored node with
`dist/main.js`; see "The launcher" in `nativePrivileges.md`. It resolves its own
real path, so the `/usr/bin/shiny-server` symlink created by postinst works.
`ext/node/bin/shiny-server` is a **copy of the node binary under a different
name** (`external/node/install-node.sh:106`), so that the command line in `ps`
shows `shiny-server`. `lib/main.ts` sets the short process name, which Node 24
changes to `MainThread`.

## The vendored Node runtime

`external/node/install-node.sh` reads the desired version from `.nvmrc`
(including the leading `v`), maps `uname -s`/`uname -m`
to Node's own platform/arch tuples (`external/node/install-node.sh:63-84`),
downloads `https://nodejs.org/dist/<ver>/node-<ver>-<os>-<arch>.tar.xz` with
`wget`, and untars it into `ext/node/` with `--strip-components=1`
(`external/node/install-node.sh:86-101`).

Notes and invariants:

- **The download is checked against `SHASUMS256.txt`** from the same nodejs.org
  folder (`verify_checksum`), before `ext/node` is touched. That finds damaged
  downloads, not a file replaced on nodejs.org together with its checksum. No
  checksum is kept in this repo, so a Node bump still only changes `.nvmrc`.
  Tested in `test/install-node.ts`.
- **Idempotence is version-based**: if `ext/node/bin/node --version` already
  equals the `.nvmrc` string, the script exits early
  (`external/node/install-node.sh:10-20`). The comparison only works because
  `.nvmrc` carries the `v` prefix — dropping it would silently cause a
  re-download on every build.
- It **deletes `ext/node/bin/npm`** (`external/node/install-node.sh:107`). npm
  is still present under `ext/node/lib/node_modules/npm`; only the convenience
  symlink is removed. The rationale is not documented in the source.
- The download requires `wget` and `xz`-capable `tar`.

- **FreeBSD** has no downloads on nodejs.org, so there the script links
  `ext/node` to the node and npm packages in `/usr/local`, and only the major
  version must match `.nvmrc`.

### The `bin/node` / `bin/npm` shims

Both are three-line `sh` scripts that resolve relative to their own directory
(`bin/node:4`, `bin/npm:4`), so they work identically in a source checkout
(`bin/` → `../ext/node`) and in the installed tree (`/opt/shiny-server/bin` →
`/opt/shiny-server/ext/node`). `bin/npm` invokes `npm-cli.js` directly under
the vendored node, bypassing the deleted symlink.

**This is the contract for all project tooling.** `tools/preflight.sh:9` runs
`bin/node tools/check-licenses.mts`; the `test-oldest`
CI job runs mocha with it. Using your own `node`/`npm` from `nvm` or Homebrew is
means testing with another runtime than the one that ships. `.nvmrc` exists mostly so
`install-node.sh` has a single source of truth; a developer who `nvm use`s it
gets the same Node as a bonus, not as the supported path.

**`bin/npm` alone does not isolate scripts.** npm itself runs under the
vendored node, but whatever it launches (`npm test`'s mocha, lifecycle
scripts) resolves `node` from `PATH`. With a different nvm Node first on
`PATH`, `bin/npm test` runs the suite under it, which fails in
confusing ways (e.g. `test/url-util.ts` depends on a deprecation that differs
between Node majors). Either put `ext/node/bin` first on `PATH` as well, or `nvm use` (the
maintainer's habit for console work), which gives the same Node and the same
bundled npm.

## Vendored pandoc

`external/pandoc/CMakeLists.txt` downloads pandoc's own release from GitHub, for
x64 or arm64 to match the machine, checks it against a SHA256 written in that
file, and puts the `pandoc` binary in `ext/pandoc/` with 0755. A download that is
already there and has the right hash is used again.

Why it's here: R Markdown documents rendered by Shiny Server need pandoc, and
the host may not have one. `lib/worker/app-worker.ts:574` passes
`paths.projectFile("ext/pandoc")` to the worker, which
`R/SockJSAdapter.R:97` and `python/SockJSAdapter.py:220-221` turn into the
`RSTUDIO_PANDOC` environment variable for the app process.

Gotchas:

- It always gets the Linux binary, so on macOS it is there but doesn't run.
- It is one static binary of about 170 MB. That is why
  `CPACK_RPM_SPEC_INSTALL_POST` is neutered to `/bin/true` in `CMakeLists.txt`:
  rpmbuild's default post-install scripts strip binaries and would corrupt it.
- **`rmarkdown` raises the pandoc version it needs from time to time**, and then
  every R Markdown document fails on a machine without a newer pandoc of its own.
  Version 2.32 did that to pandoc 1.19.2.1, by asking for 2.8. `rmarkdown` uses
  the newest one it finds, so a machine that has another pandoc hides this.
- `pandoc-citeproc` is gone: since 2.11 pandoc does that itself. `rmarkdown` 2.1
  and older ask for it by name, so their documents with a bibliography fail;
  2.6 is fine (versions between those weren't tried). Documents without one were
  tried with 1.10 to 2.33.

## What lands on disk

`CPACK_SET_DESTDIR` is on and the prefix is `/opt` (`CMakeLists.txt`,
`packaging/make-package.sh`), so everything installs under
**`/opt/shiny-server/`**:

- `bin/` — `shiny-server` (the launcher), `node`, `npm`,
  `deploy-example` (`CMakeLists.txt:54-59`; `deploy-example` is generated from
  `bin/deploy-example.in` so the prefix can be substituted).
- `ext/node/`, `ext/pandoc/` — the vendored runtimes.
- `lib/`, `node_modules/` — the server itself.
- `config/` (the systemd unit + default configs), `samples/`, `R/`, `python/`,
  `templates/`, `assets/`, `scripts/`, `tools/`, and also `test/` and
  `manual.test/` — the install list at `CMakeLists.txt:36-50` is broad, and
  dev/test material genuinely ships in the product.
- Top-level `VERSION`, `GIT_VERSION`, `NOTICE`, `COPYING`, `NEWS`,
  `package.json`, `config.html`, `README.md`
  (`CMakeLists.txt:66-75`).

Outside the prefix, created by the postinst scripts: `/usr/bin/shiny-server`
(symlink), `/etc/shiny-server/shiny-server.conf` (copied from
`config/default.config` only if absent), `/srv/shiny-server` (seeded with
symlinks to the bundled welcome page and sample apps, only if absent),
`/var/log/shiny-server` (chowned to `shiny`), `/var/lib/shiny-server`, and
`/etc/logrotate.d/shiny-server`.

## Versioning

`CMakeLists.txt:12-14` reads the `version` field of `package.json`,
splits it into major/minor/patch (`CMakeLists.txt:17-22`), and appends
`$BUILD_NUMBER` from the environment — defaulting to `0` when unset
(`CMakeLists.txt:7-11`). So a package version is `1.5.24.0` locally and
`1.5.24.<jenkins build>` in CI. Two files are also written into the build dir:
`VERSION` (that four-part string) and `GIT_VERSION` (`git describe --tags
--dirty`) — `CMakeLists.txt:26-31`. Jenkins uploads `VERSION` next to the package
so downstream tooling can discover the latest build.

Final filename is lowercased `shiny-server-<version>-<arch>.<ext>`
(`CPACK_PACKAGE_FILE_NAME` in `CMakeLists.txt`). `make-package.sh` passes the arch,
because each kind of package has its own names: `amd64` for a .deb is `x86_64` for
an .rpm.

## Package scripts

All four/five maintainer scripts are `.in` templates run through
`configure_file` so `${CMAKE_INSTALL_PREFIX}` is substituted
(`CMakeLists.txt`).

**Debian** (`packaging/debian-control/`) attaches postinst, prerm, postrm via
`CPACK_DEBIAN_PACKAGE_CONTROL_EXTRA`. `postinst.in`
does user creation (`useradd -r -m shiny`, relying on Debian's
useradd creating the group), directory seeding, logrotate placement, LANG
inference, and service registration.

**RPM** (`packaging/rpm-script/`) is stranger. CMake reads the *rendered*
`posttrans.sh` into a variable and then
`postinst.sh.in` ends with a literal `%posttrans` line followed by
`${RPM_POSTTRANS_SCRIPT}` (`packaging/rpm-script/postinst.sh.in:49-51`) —
i.e. it **smuggles an entire extra spec section into the generated spec file
through the `%post` script body**, because CPack has no `%posttrans` support.
The service is started from `%posttrans` rather than `%post` so that on
upgrade it starts *after* the old package's files have been removed. This hack
is fragile against CMake versions: avoid CMake 3.18-3.20 "due to `%posttrans` issue".

Also note, in `CMakeLists.txt`: `%define ignore #` plus
`CPACK_RPM_USER_FILELIST "%ignore /opt"` — a workaround so the RPM does not
claim ownership of `/opt` itself.

`packaging/rpm-script/prerm.sh.in` stops the server when the package is removed
(`$1 = 0`), but not on an upgrade: `%posttrans` restarts it then. RPM users
differ from Debian users here: `packaging/rpm-script/postinst.sh.in:14-19`
explicitly `groupadd`s and sets `-s /bin/sh`.

## Service integration

systemd only. The packages used to have Upstart and SysV scripts too, but the
systems that use those are too old for the bundled Node (glibc 2.28).

- **How systemd is detected:** Debian's `postinst` and `prerm` check that
  `/proc/1/comm` is `systemd`. RPM's `%posttrans` enables the unit if
  `/etc/systemd/system` exists, and starts it only if systemd is running
  (`/run/systemd/system`).
- **Without systemd**, as in most containers, the packages must install cleanly
  and must not start the server; they print a note that says so. Many Docker images install the .deb this way and
  start `shiny-server` themselves.
- **Old Upstart and SysV files** are removed by `postinst` (Debian) and
  `%posttrans` (RPM) on every install, so upgrading leaves none behind. RPM also
  stops a server that was started from one of them, through its pidfile.
- **The unit** (`config/systemd/shiny-server.service`) hardcodes
  `/opt/shiny-server/bin/shiny-server` in `ExecStart` and redirects stdout/stderr
  to `/var/log/shiny-server.log` via a `bash -c` wrapper. It uses no pidfile
  (`Type=simple`, `KillMode=process`). **A non-`/opt` install prefix silently
  breaks it** even though every other path is templated.
- **LANG injection** (Debian only) uses a line-numbered `sed` insert,
  `sed -i "11 a Environment=…"`. Reordering lines in the unit file will put the
  injected line in the wrong section.
- `config/logrotate` rotates `/var/log/shiny-server.log` — the *daemon's own*
  stdout log, not the per-app logs in `/var/log/shiny-server/`, which Shiny
  Server manages itself.

Uninstall: Debian `prerm.in` and RPM `prerm.sh.in` stop and disable the service.
The `postrm` scripts remove the `/usr/bin` symlink, the unit, and
`/var/shiny-server/sockets`; on RPM only for a true uninstall (`$1 = 0`).

**`tools/test-package.sh <image> <package> [<older package>]`** installs,
upgrades and removes a package in Docker, with and without systemd. Run it after
changing any package script. CI runs it for both packages.

## CI

**GitHub Actions builds and tests the packages; Jenkins publishes them.** So the
released packages are the ones that were tested. For each push to `master`,
`Jenkinsfile`:

1. runs `docker/jenkins/get-packages.sh`, which starts `ci.yml` through the API with
   Jenkins's own build number, waits for all its checks, and downloads the packages.
   It stops if a check fails, if the branch has a newer commit by then (GitHub
   starts runs for a branch, not a commit), or if a version is not the expected one;
2. uploads each package and `VERSION` to S3, which `download3.rstudio.org` serves;
3. runs `docker/jenkins/publish-build.sh`, which commits a Markdown file about the
   build to `rstudio/latest-builds`, for the dailies page.

`ci.yml` doesn't run on pushes to `master` by itself, because this run has the same
checks. To try again after a check failed for no good reason, build again in
Jenkins: re-running the job on GitHub doesn't publish anything.

Jenkins also builds branches whose name starts with `ci-`. It does steps 1 and 2 for
them, into `branches/<name>/` in S3. Use such a name to try a change to these steps.

The S3 folders `ubuntu-20.04` and `centos8` are only names by now: both packages are
built on Ubuntu 24.04. Each has a folder per processor: `x86_64` for both, and
`arm64` for the .deb or `aarch64` for the .rpm. The dailies page has no such level,
so arm64 builds have their own platforms there, such as `ubuntu-20.04-arm64`.

`Jenkinsfile.internal` is from the internal copy of this repo. Its build images were
never here, so it can't run from this one. `publish-build.sh` tells the open-source
and professional editions apart by `CMakeOverlay.txt`, which CMake includes if it
exists; that is the Shiny Server Pro hook, and it isn't in this repo.

The `package` job makes both packages, for x64 and arm64, on Ubuntu 24.04, without a compiler, and
passes them on. `package-scripts` (.deb) and `package-scripts-rpm`
install, upgrade and remove them. `test-package` (.deb), `test-package-rpm` and
`test-package-rpm-container` run real apps in real R;
see "The installed package" in `testingGuide.md`.

**Pull requests skip every job that installs a package on other systems,** including
`test-browser`, because those more than double the time. They still build both
packages, and the `package` job gets a page from the installed .deb. The rest runs
when Jenkins starts `ci.yml`, for `master` and `ci-*` branches. So a problem on one
system can show up only after merging; nothing is published then. For a change to
packaging, Node, dependencies, or how apps are started, name the branch `ci-*`, or
run `gh workflow run ci.yml --ref <branch>` before merging.

A run that is started by hand or through the API takes a `build_number`, the last
part of the packages' version; otherwise it is 0. The files that a run keeps,
`deb-x64`, `rpm-arm64` and so on, have the package and its `VERSION` file.

## Developer setup

`tools/setup-devenv-debian.sh` / `-redhat.sh` install make, git and cmake, then delegate to
`tools/_setup-devenv-common.sh`, which creates the `shiny` user, makes
`/var/log/shiny-server` and `/srv/shiny-server`, runs cmake+make in
`tools/build/`, and finishes with `bin/npm install`
(`tools/_setup-devenv-common.sh:12-28`). Note it does **not** run
`install-node.sh` first, so `bin/npm` only works if `ext/node` already exists —
in practice you run `external/node/install-node.sh` yourself, or just use
`packaging/make-package.sh`. The scripts are stale in details (one installs
`cmake28`), as are
`external/install-dependencies-*`, which document building CMake 2.8 from
source even though `CMakeLists.txt:1` now requires 3.20.

From-scratch local build, Linux:

`external/node/install-node.sh`, then cmake+make out of a build dir, then
`bin/npm install && bin/npm run build` — or simply
`packaging/make-package.sh`, which does all of it.

**macOS**: partially supported. `install-node.sh` handles `darwin`/`arm64`,
and the launcher and the test suite run — this is what commit 3d31ccf ("Allow building on
macOS") enabled, and NEWS 1.5.23 advertises. What does *not* work: pandoc
vendoring fetches Linux binaries, and `packaging/make-package.sh` cannot
produce a package (no `dpkg`/`rpm`, and the generator autodetect at
`packaging/make-package.sh` finds neither, so it exits with usage). macOS
is a *development* platform only; releases are Linux-only.

**FreeBSD**: runs from source, like macOS. Install `bash`, `git`, `node24` and
`npm-node24`, run `external/node/install-node.sh` and `bin/npm ci`, then
`bin/npm run build`, and start `bin/shiny-server`. There is no package, service file or pandoc.

## Docker

- `docker/jenkins/` has no images any more, only the scripts for `Jenkinsfile`.
- `docker/ubuntu16.04/` plus `docker/README.md` is a legacy developer image. It
  is stale — Ubuntu 16.04, R from a dead apt line, and it bootstraps by
  downloading a prebuilt `ubuntu-12.04` .deb from S3
  (`docker/ubuntu16.04/Dockerfile:71-75`). Treat as historical.

## Gotchas

- **`packaging/build/` is not source.** It is the CMake binary dir, matched by
  the `build/` line in `.gitignore` (confirmed via `git check-ignore`), and any
  copy in a working tree is stale local output. Do not read it to learn how the
  build works; do delete it when a configure-time change (version, pandoc hash,
  install list) seems not to take effect — `CMakeCache.txt` will happily pin the
  old values.
- **Order dependency**: running `cpack` without having run `npm install` and
  `install-node.sh` first produces a package that is missing `node_modules`
  and `ext/node`, and it will not error — CPack
  installs whatever directories happen to exist.
- **`dist/` is not committed.** A fresh clone has none, so run `npm run build`
  before `bin/shiny-server`. `npm start`, `npm run dev` and `npm test` build it.
- The **install prefix is only half-parameterized** — the systemd unit hardcodes
  `/opt/shiny-server`.
- `external/pandoc` runs at *configure* time, so a network outage or a GitHub
  change breaks `cmake`, not `make`.
- Platform assumptions baked in throughout: Linux, root, `/proc` available
  (`lib/core/` and the postinst init-system detection read it), glibc,
  and a distro that is Debian-ish or RedHat/SuSE-ish.
