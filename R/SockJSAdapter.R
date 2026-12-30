#
# SockJSAdapter.R
#
# Copyright (C) 2009-17 by RStudio, Inc.
#
# This program is licensed to you under the terms of version 3 of the
# GNU Affero General Public License. This program is distributed WITHOUT
# ANY EXPRESS OR IMPLIED WARRANTY, INCLUDING THOSE OF NON-INFRINGEMENT,
# MERCHANTABILITY OR FITNESS FOR A PARTICULAR PURPOSE. Please refer to the
# AGPL (http://www.gnu.org/licenses/agpl-3.0.txt) for more details.
#

# The name of the document that server.R has as its UI, if any.
shinyDocument <- NULL
# Set below. Logs a hint after rmarkdown::run() failed, if there is one.
hintMissingAppPy <- NULL

local({
  dir_exists <- function(path) {
    utils::file_test('-d', path)
  }

  # The YAML header of a document; NULL if it's broken.
  read_header <- function(dir, doc) {
    tryCatch(rmarkdown::yaml_front_matter(file.path(dir, doc)),
      error = function(e) {
        message("Can't read the header of ", doc, ": ", conditionMessage(e))
        NULL
      })
  }

  # The same test as rmarkdown:::is_shiny_prerendered()
  is_shiny_prerendered <- function(header) {
    server <- header[["server"]]
    if (is.list(server)) {
      server <- server[["type"]]
    }
    identical(header[["runtime"]], "shinyrmd") ||
      identical(header[["runtime"]], "shiny_prerendered") ||
      identical(server, "shiny")
  }

  # Quarto turns a Shiny document with Python code into an app.py, which the
  # routers prefer to documents. If such a document gets here, its app.py is
  # missing, and the error of rmarkdown::run() doesn't say so.
  #
  # Only for after a failure: we can't be sure which language Quarto used (the
  # code may be in an included file), so this must not stop an app that works.
  hintMissingAppPy <<- function(dir) {
    docs <- sort(list.files(dir, "^[^_].*\\.[rq]md$", ignore.case = TRUE),
      method = "radix")
    # Like rmarkdown::run(): the main document, else the first one for Shiny.
    main <- grep("^(index|ui)\\.", docs, ignore.case = TRUE, value = TRUE)
    if (length(main) > 0) {
      docs <- main[[1]]
    }
    for (doc in docs) {
      header <- read_header(dir, doc)
      if (identical(header[["runtime"]], "shiny")) {
        break
      }
      if (!is_shiny_prerendered(header)) {
        next
      }
      code <- readLines(file.path(dir, doc), warn = FALSE)
      has_chunk <- function(language) {
        any(grepl(paste0("^\\s*```+\\s*\\{", language, "[ ,}]"), code,
          ignore.case = TRUE, useBytes = TRUE))
      }
      execute <- header[["execute"]]
      engine <- c(header[["engine"]], if (is.list(execute)) execute[["engine"]])
      # With R code, or if the header says so, Quarto uses knitr and R. It
      # always does for an .Rmd.
      if (grepl("\\.qmd$", doc, ignore.case = TRUE) && has_chunk("python") &&
          !has_chunk("r") && !("knitr" %in% engine) &&
          is.null(header[["knitr"]])) {
        message(doc, " looks like a Shiny document with Python code, but there ",
          "is no app.py. Run `quarto render ", doc, "`, and copy all the files ",
          "that it makes, including app.py, to the folder of this app.")
      }
      break
    }
    invisible()
  }

  # Shiny apps can have an R Markdown or Quarto document as their UI, beside
  # server.R. Any file name will do: what counts is that its header asks for
  # prerendered Shiny. rmarkdown::run() is what runs these.
  #
  # Only for folders without a UI that runApp() knows, where it could only say
  # "No UI defined". So an app that has a UI keeps it, whatever documents are
  # beside it. With an app.R as well, it's unclear what is meant; leave that
  # to runApp().
  #
  # This is done here, not in the routers, so that the files are read once per
  # process and as the app's user.
  find_shiny_document <- function(dir) {
    files <- list.files(dir)
    matching <- function(pattern) {
      grep(pattern, files, ignore.case = TRUE, value = TRUE)
    }

    # Unlike runApp(), rmarkdown::run() doesn't find a server.r.
    if (!("server.R" %in% files) ||
        length(matching("^(ui|app)\\.r$")) > 0 ||
        file.exists(file.path(dir, "www", "index.html"))) {
      return(NULL)
    }

    # Like rmarkdown::run(), leave out documents that start with "_".
    docs <- matching("^[^_].*\\.[rq]md$")
    if (length(docs) == 0) {
      return(NULL)
    }
    if (!requireNamespace("rmarkdown", quietly = TRUE)) {
      message("There is no ui.R. To use an R Markdown or Quarto document as ",
        "the UI, install the rmarkdown package where the user that runs this ",
        "app can load it.")
      return(NULL)
    }

    is_prerendered <- function(doc) {
      is_shiny_prerendered(read_header(dir, doc))
    }
    # Sorted the same way in every locale: index.Rmd before index.qmd.
    docs <- Filter(is_prerendered, sort(docs, method = "radix"))
    if (length(docs) == 0) {
      message("There is no ui.R, and no document here can be the UI: that needs ",
        "'runtime: shinyrmd' or 'server: shiny' in its header.")
      return(NULL)
    }

    preferred <- grepl("^(index|ui)\\.", docs, ignore.case = TRUE)
    c(docs[preferred], docs)[[1]]
  }

  # Read config directives from stdin and put them in the environment.
  fd = file('stdin')
  input <- readLines(fd)
  input <- jsonlite::fromJSON(input, simplifyVector = TRUE)
  Sys.setenv(
    SHINY_APP=input$appDir,
    SHINY_PORT=input$port,
    SHINY_GAID=input$gaTrackingId,
    SHINY_SHARED_SECRET=input$sharedSecret,
    SHINY_SERVER_VERSION=input$shinyServerVersion,
    WORKER_ID=input$workerId,
    SHINY_MODE=input$mode,
    RSTUDIO_PANDOC=input$pandocPath,
    LOG_FILE=input$logFilePath
  )

  if (!identical(Sys.getenv('LOG_FILE'), "")){
    # Redirect stderr to the given path.
    message("Redirecting to ", Sys.getenv("LOG_FILE"))
    errFile <- file(Sys.getenv('LOG_FILE'), "a")
    sink(errFile, type="message")
  }

  disableProtocols <- input$disableProtocols
  if (length(disableProtocols) == 0) {
    disableProtocols <- ""
  } else {
    disableProtocols <- paste('"', disableProtocols, '"', sep = '', collapse = ',')
  }
  reconnect <- if (identical("true", tolower(input$reconnect))) "true" else "false"
  # Only sent if reconnect_timeout is set; otherwise the browser has a default.
  # sprintf(), because paste0(1e5) is "1e+05".
  reconnectTimeout <- if (is.null(input$reconnectTimeout)) "" else
    sprintf("reconnectTimeout:%.0f,", input$reconnectTimeout)
  options(shiny.sanitize.errors = identical("true", tolower(input$sanitizeErrors)))

  # Top-level bookmarking directory (for all users)
  bookmarkStateDir <- input$bookmarkStateDir
  # Name of bookmark directory for this app. Uses the basename of the path and
  # appends a hash of the full path. So if the path is "/path/to/myApp", the
  # result is "myApp-6fbdbedc4c99d052b538b2bfc3c96550".
  bookmarkAppDir <- paste0(
    basename(input$appDir), "-",
    digest::digest(input$appDir, algo = "md5", serialize = FALSE)
  )

  if (!is.null(asNamespace("shiny")$shinyOptions)) {
    if (nchar(bookmarkStateDir) > 0) {
      shiny::shinyOptions(
        save.interface = function(id, callback) {
          username <- Sys.info()[["effective_user"]]
          dirname <- file.path(bookmarkStateDir, username, bookmarkAppDir, id)
          if (dir_exists(dirname)) {
            stop("Directory ", dirname, " already exists")
          } else {
            dir.create(dirname, recursive = TRUE, mode = "0700")
            callback(dirname)
          }
        },
        load.interface = function(id, callback) {
          username <- Sys.info()[["effective_user"]]
          dirname <- file.path(bookmarkStateDir, username, bookmarkAppDir, id)
          if (!dir_exists(dirname)) {
            stop("Session ", id, " not found")
          } else {
            callback(dirname)
          }
        }
      )
    } else {
      shiny::shinyOptions(
        save.interface = function(id, callback) {
          stop("This server is not configured for saving sessions to disk.")
        },
        load.interface = function(id, callback) {
          stop("This server is not configured for saving sessions to disk.")
        }
      )
    }
  } 
  close(fd)

  MIN_R_VERSION <- "2.15.1"
  MIN_SHINY_VERSION <- "0.7.0"
  MIN_RMARKDOWN_VERSION <- "0.1.90"
  MIN_KNITR_VERSION <- "1.5.32"

  # We can have a more stringent requirement for the Shiny version when using
  # rmarkdown
  MIN_SHINY_RMARKDOWN_VERSION <- "0.9.1.9005"

  options(shiny.sharedSecret = Sys.getenv('SHINY_SHARED_SECRET'))

  rVer <- as.character(getRversion());
  shinyVer <- tryCatch({as.character(packageVersion("shiny"))},
      error=function(e){"0.0.0"});

  markdownVer <- tryCatch({as.character(packageVersion("rmarkdown"))},
      error=function(e){"0.0.0"});

  knitrVer <- tryCatch({as.character(packageVersion("knitr"))},
      error=function(e){"0.0.0"});

  cat("shiny_launch_info: ")
  cat(jsonlite::toJSON(pretty = FALSE, auto_unbox = TRUE, list(
    pid = Sys.getpid(),
    versions = list(
      r = rVer,
      shiny = shinyVer,
      rmarkdown = markdownVer,
      knitr = knitrVer
    )
  )))
  cat("\n")

  if (compareVersion(MIN_R_VERSION,rVer)>0){
    # R is out of date
    stop(paste("R version '", rVer, "' found. Shiny Server requires at least '",
        MIN_R_VERSION, "'."), sep="")
  }
  if (compareVersion(MIN_SHINY_VERSION,shinyVer)>0){
    if (shinyVer == "0.0.0"){
      # Shiny not found
      stop(paste("The Shiny package was not found in the library. Ensure that ",
        "Shiny is installed and is available in the Library of the ",
        "user you're running this application as.", sep="\n"))
    } else{
      # Shiny is out of date
      stop(paste("Shiny version '", shinyVer, "' found. Shiny Server requires at least '",
          MIN_SHINY_VERSION, "'."), sep="")      
    }  
  }

  if (identical(Sys.getenv('SHINY_MODE'), "shiny")) {
    shinyDocument <<- find_shiny_document(Sys.getenv('SHINY_APP'))
    if (!is.null(shinyDocument)) {
      Sys.setenv(SHINY_MODE = "rmd")
      # The first version with "server: shiny". (server.R beside a document
      # needs 2.6.)
      MIN_RMARKDOWN_VERSION <- "2.10"
    }
  }

  mode <- Sys.getenv('SHINY_MODE')
  # Trying to use rmd, verify package.
  if (identical(mode, "rmd")){
    if (compareVersion(MIN_RMARKDOWN_VERSION,markdownVer)>0){
      if (markdownVer == "0.0.0"){
        # rmarkdown not found. It isn't needed for a Quarto document with Python
        # code; we can't read the header to tell, as that takes rmarkdown.
        if (length(list.files(Sys.getenv('SHINY_APP'), "\\.qmd$",
            ignore.case = TRUE)) > 0) {
          message("If this app is a Quarto document with Python code, it ",
            "doesn't need rmarkdown, but an app.py. Run `quarto render`, and ",
            "copy all the files that it makes, including app.py, to the ",
            "folder of this app.")
        }
        stop(paste("You are attempting to load an rmarkdown file, but the ",
          "rmarkdown package was not found in the library. Ensure that ",
          "rmarkdown is installed and is available in the Library of the ",
          "user you're running this application as.", sep="\n"))
      } else{
        # rmarkdown is out of date
        stop(paste("rmarkdown version '", markdownVer, "' found. Shiny Server requires at least '",
            MIN_RMARKDOWN_VERSION, "'."), sep="")
      } 
    }
    if (compareVersion(MIN_SHINY_RMARKDOWN_VERSION,shinyVer)>0){
      # We know it's installed b/c we got to this code chunk, so it's outdated.
      stop(paste("Shiny version '", shinyVer, "' found. Shiny Server requires at least '",
          MIN_SHINY_RMARKDOWN_VERSION, "' to use with the rmarkdown package."), sep="")
    }
    if (compareVersion(MIN_KNITR_VERSION,knitrVer)>0){
      # We know it's installed b/c we got to this code chunk, so it's outdated.
      stop(paste("knitr version '", knitrVer, "' found. Shiny Server requires at least '",
          MIN_KNITR_VERSION, "' to use with the rmarkdown package."), sep="")
    }
  }

  library(shiny)

  if (exists("setServerInfo", envir=asNamespace("shiny"))) {
    shiny:::setServerInfo(shinyServer = TRUE, 
      version = Sys.getenv("SHINY_SERVER_VERSION"), 
      edition = "OS")
  }

   gaTrackingCode <- ''
   if (nzchar(Sys.getenv('SHINY_GAID'))) {
      gaID <- Sys.getenv('SHINY_GAID')
      if (grepl('^UA-', gaID)) {
        # gaID is Universal Analytics style ID, deprecated 2023-07-01
        # https://support.google.com/analytics/answer/11583528?hl=en&sjid=7400348922365190905-NA
        gaTrackingTemplate <- "<script type=\"text/javascript\">

  var _gaq = _gaq || [];
  _gaq.push(['_setAccount', '%s']);
  _gaq.push(['_trackPageview']);

  (function() {
    var ga = document.createElement('script'); ga.type = 'text/javascript'; ga.async = true;
    ga.src = ('https:' == document.location.protocol ? 'https://ssl' : 'http://www') + '.google-analytics.com/ga.js';
    var s = document.getElementsByTagName('script')[0]; s.parentNode.insertBefore(ga, s);
  })();

</script>"
        gaTrackingCode <- HTML(sprintf(gaTrackingTemplate, gaID))
      } else {
        gaTrackingTemplate <- "<!-- Google tag (gtag.js) -->
<script async src=\"https://www.googletagmanager.com/gtag/js?id=%s\"></script>
<script>
  window.dataLayer = window.dataLayer || [];
  function gtag(){dataLayer.push(arguments);}
  gtag('js', new Date());
  gtag('config', '%s');
</script>"
        gaTrackingCode <- HTML(sprintf(gaTrackingTemplate, gaID, gaID))
      }
   }

   inject <- paste(
      tags$script(src='__assets__/sockjs.min.js'),
      tags$script(src='__assets__/shiny-server-client.min.js'),
      tags$script(
        sprintf("preShinyInit({reconnect:%s,%sdisableProtocols:[%s],token:true});",
          reconnect, reconnectTimeout, disableProtocols
        )
      ),
      tags$link(rel='stylesheet', type='text/css', href='__assets__/shiny-server.css'),
      gaTrackingCode,
      HTML("</head>"),
      sep="\n"
   )

   filter <- function(...) {
      # The signature of filter functions changed between Shiny 0.4.0 and
      # 0.4.1; previously the parameters were (ws, headers, response) and
      # after they became (request, response). To work with both types, we
      # just grab the last argument.
      response <- list(...)[[length(list(...))]]

      if (response$status < 200 || response$status > 300) return(response)

      # Don't break responses that use httpuv's file-based bodies.
      if ('file' %in% names(response$content))
         return(response)
                                                
      if (!grepl("^text/html\\b", response$content_type, perl=T))
         return(response)

      # HTML files served from static handler are raw. Convert to char so we
      # can inject our head content.
      if (is.raw(response$content))
         response$content <- rawToChar(response$content)

      response$content <- sub("</head>", inject, response$content, 
         ignore.case=T)
      return(response)
   }
   options(shiny.http.response.filter=filter)
})

# Port can be either a TCP port number, in which case we need to cast to
# integer; or else a Unix domain socket path, in which case we need to
# leave it as a string
port <- suppressWarnings(as.integer(Sys.getenv('SHINY_PORT')))
if (is.na(port)) {
  port <- Sys.getenv('SHINY_PORT')
  attr(port, 'mask') <- strtoi('0077', 8)
}
cat("==END==\n")

if (identical(Sys.getenv('SHINY_MODE'), "shiny")){
  runApp(Sys.getenv('SHINY_APP'),port=port,launch.browser=FALSE)
} else if (identical(Sys.getenv('SHINY_MODE'), "rmd")){
  # If we might be rendering Quarto docs, it's important to suppress the
  # prerender step (see https://github.com/rstudio/shiny-server/pull/531)
  mayBeQuarto <- if (is.null(shinyDocument)) {
    length(list.files(Sys.getenv('SHINY_APP'), pattern = "*.qmd")) > 0
  } else {
    grepl("\\.qmd$", shinyDocument, ignore.case = TRUE)
  }
  if (mayBeQuarto) {
    Sys.setenv(RMARKDOWN_RUN_PRERENDER = "0")
  }
  library(rmarkdown)
  if (is.null(shinyDocument)) {
    # Not tryCatch(), which would remove the failed calls from the log.
    withCallingHandlers(
      rmarkdown::run(file=NULL, dir=Sys.getenv('SHINY_APP'),
        shiny_args=list(port=port,launch.browser=FALSE), auto_reload=FALSE),
      # try(), so that the hint can't hide the error itself.
      error = function(e) try(hintMissingAppPy(Sys.getenv('SHINY_APP')))
    )
  } else {
    # Without default_file, run() reads the headers of the other documents, too,
    # and stops if one is broken.
    rmarkdown::run(file=file.path(Sys.getenv('SHINY_APP'), shinyDocument),
      dir=Sys.getenv('SHINY_APP'), default_file=shinyDocument,
      shiny_args=list(port=port,launch.browser=FALSE), auto_reload=FALSE)
  }
} else{
  stop(paste("Unclear Shiny mode:", Sys.getenv('SHINY_MODE')))
}
