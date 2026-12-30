# Shiny Server

Shiny Server is a server program that makes [Shiny](https://rstudio.com/shiny) applications available over the web.

## Features

* Host multiple Shiny applications, each with its own URL
* Can be configured to allow any user on the system to create and deploy their own Shiny applications
* Supports non-websocket-capable browsers, like IE9
* Free and open source ([AGPLv3](http://www.gnu.org/licenses/agpl-3.0.html) license)
* Pre-built installers for select Linux distributions.

## Installing

Shiny Server runs on Linux. There are installers for these systems, all 64-bit Intel/AMD (x86-64):

* Red Hat Enterprise Linux 8 and higher
* Ubuntu 22.04 and higher (LTS releases only)
* SUSE Linux Enterprise Server 15 SP7

The admin guide has the downloads and the steps for each system:

> [Install Shiny Server](https://docs.posit.co/shiny-server/#installation)

These installers will provide a majority of the prerequisite software and will provision all the necessary directories for you.

If you are not using one of these systems, you can still use Shiny Server by building it from source, see the [instructions for building from source](https://github.com/rstudio/shiny-server/wiki/Building-Shiny-Server-from-Source).

On macOS and FreeBSD, Shiny Server runs from source for development only. Don't use it in production there: only on Linux does a server that runs as root check that the `run_as` user may read the files in `site_dir` and `app_dir`.

## Configuration

Shiny Server will use the [default configuration](https://github.com/rstudio/shiny-server/blob/master/config/default.config) unless an alternate configuration is provided at `/etc/shiny-server/shiny-server.conf`. Using the default configuration, Shiny Server will look for Shiny apps in `/srv/shiny-server/` and host them on port 3838. If you plan to host your apps in this directory, you can either copy an app you've already developed to that location:

```
sudo cp -R ~/MY-APP /srv/shiny-server/
```

Or you can copy some or all of the examples provided with the Shiny package. (The location of the R library varies from system to system. You can use the command `R -e ".libPaths()" --quiet` to print the directory of the R library.) For instance, on Ubuntu, you could execute `cp -R /usr/local/lib/R/site-library/shiny/examples/* /srv/shiny-server/`.

Now start a web browser and point it to `http://<hostname>:3838/APP_NAME/`

**If the browser is not able to connect to the server, configure your server's firewall to allow inbound TCP connections on port 3838.**

Apps can be written in R or Python, or as R Markdown or Quarto documents. See [which files make a folder an app](https://github.com/rstudio/shiny-server/blob/master/docs/app-folders.md) for what Shiny Server runs, and what it doesn't.

To customize any of the above, or to explore the other ways Shiny Server can host Shiny apps, see the [Shiny Server Configuration Reference](https://rstudio.github.io/shiny-server/latest/#configuration-settings) for details on the various ways Shiny Server can be configured.

## Documentation & Contact & Support

See [the Administrator's Guide to Shiny Server](https://rstudio.github.io/shiny-server/latest/) for more complete documentation regarding the setup and management of Shiny Server.

Please direct questions to the [Shiny Community discussion board](https://community.rstudio.com/c/shiny). If you're interested in Professional Support, please look at our commercial [Shiny Server Pro](https://www.rstudio.com/products/shiny-server-pro/) product.
