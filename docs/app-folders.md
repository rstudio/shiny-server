# Which files make a folder an app

Shiny Server looks at the names of the files in a folder to decide how to run it. This page lists what it runs, and what it doesn't. It applies to `site_dir`, `app_dir`, `user_dirs` and `user_apps`.

The first match wins, in this order:

1. [R apps](#r-apps): `server.R` or `app.R`
2. [R Markdown documents](#r-markdown-documents): `.Rmd`
3. [Python apps](#python-apps): `app.py`
4. [Quarto documents](#quarto-documents): `.qmd`
5. [Files](#files): anything else

The tables only name the files that matter. An app can have any other files and folders, too.

## R apps

These need the `shiny` package. A document as the UI also needs `rmarkdown` 2.10 or newer. The first row that matches wins:

| Rank | Files | What runs |
|---|---|---|
| 1 | `server.R` and `ui.R` | `server.R`, with `ui.R` as its UI |
| 2 | `server.R` and `www/index.html` | `server.R`, with that page as its UI |
| 3 | `server.R` and a [Shiny document](#shiny-documents), without `app.R` | `server.R`, with the document as its UI |
| 4 | `app.R`, without `server.R` | `app.R` |

Shiny ignores `app.R` if there is a `server.R`, even one without a UI. Keep only one of them.

The names `app.r`, `server.r` and `ui.r`, with a lower-case `r`, work as well. The one exception is row 3: it needs `server.R`, because the `rmarkdown` package doesn't look for `server.r`.

Documents in the folder of an app that has its own UI don't change the app.

## R Markdown documents

These need the `shiny` and `rmarkdown` packages, and no `app.R` or `server.R` in the folder.

| Files | What runs |
|---|---|
| An `.Rmd` that is a [Shiny document](#shiny-documents) | The document, with the server code in it |
| An `.Rmd` with `runtime: shiny` | The document, rendered when someone opens it |
| Any other `.Rmd` | The document, rendered when someone opens it |

## Python apps

These need the `shiny` Python package, and no `app.R`, `server.R` or `.Rmd` in the folder. See the `python` setting for choosing which Python to use.

| Files | What runs |
|---|---|
| `app.py` | `app.py` |

The name must be exactly `app.py`, in lower case.

### Quarto documents with Python code

A Quarto document with Python code (`server: shiny`) becomes an `app.py` when it is rendered, and that is what runs. Run `quarto render` before you copy the app to the server, and copy all of these:

- `app.py`
- the `.html` file
- the folder whose name ends in `_files`
- any other files that the document uses, such as images, styles and data

The `.qmd` can be there, too, but it isn't used: Shiny Server doesn't render it again. If `app.py` is missing, the app doesn't start, and its log says to run `quarto render`.

## Quarto documents

These need the `shiny` and `rmarkdown` packages, and no `app.R`, `server.R`, `app.py` or `.Rmd` in the folder.

| Files | What runs |
|---|---|
| A `.qmd` that is a [Shiny document](#shiny-documents), with R code | The document, with the server code in it |
| Any other `.qmd` | The document, rendered when someone opens it, by R Markdown and not by Quarto |

For a Quarto document that doesn't use Shiny, put only the rendered files in the folder, without the `.qmd`. They are then served as [files](#files). With the `.qmd` there, R Markdown renders it again, without the features of Quarto.

## Files

In a folder that isn't an app, Shiny Server serves the files as they are. If it has an `index.html`, that page opens. Otherwise, there is a list of the files if `directory_index` is on. This doesn't apply to `app_dir`, which needs an app.

## Shiny documents

A Shiny document is an R Markdown or Quarto document that is rendered once, not for each visitor. The name of the file doesn't matter. What counts is one of these in its header:

| Header | Kind of file |
|---|---|
| `runtime: shinyrmd` | `.Rmd` |
| `runtime: shiny_prerendered` | `.Rmd` |
| `server: shiny` | `.qmd` or `.Rmd` |

For example, a `ui.Rmd` beside a `server.R`:

````markdown
---
title: "Hello Shiny"
runtime: shinyrmd
---

```{r, echo=FALSE}
numericInput("n", "Number", 3)
textOutput("text")
```
````

Render the document before you copy the app to the server, and copy the rendered files as well:

- **`.qmd`**: always. (With Python code, see [Quarto documents with Python code](#quarto-documents-with-python-code).) Run `quarto render`. Shiny Server doesn't run Quarto, and the app doesn't start without the rendered `.html` file.
- **`.Rmd`**: if the user that runs the app (`run_as`) can't write to the folder. Otherwise it is rendered when the app starts.

### Differences from `ui.R`

With a document as the UI of a `server.R`, R Markdown runs the app, and some things work differently:

- **Chunks named `setup`**: `server.R` is ignored if the document has a chunk named `setup`, and the outputs stay empty. Rename the chunk, or move its code to `global.R`. The same goes for chunks with `context="setup"`, `context="data"` or `context="server"`: use either those or a `server.R`.
- **End of `server.R`**: the server function, or the call to `shinyServer()`, must be the last thing in the file.
- **`global.R`**: it is loaded after `server.R`. Use its objects only inside the server function.
- **`R/`**: the files in it are not loaded. Use `source()` in `global.R`.
- **`www/`**: write the folder in the address, as in `www/logo.png`.

## Several documents in one folder

Name the main one `index.Rmd` or `index.qmd`. Beside a `server.R`, `ui.Rmd` and `ui.qmd` work, too, and if there are several of these, the first one in this order is used: `index.Rmd`, `index.qmd`, `ui.Rmd`, `ui.qmd`. Documents whose names start with `_` are never the main one.

Without a `server.R`, the other documents open at their own address, such as `/my-folder/other.Rmd`. This doesn't work if the main one is a Shiny document.

If no document is named `index`, but there is an `index.html`, that page opens instead.

## What isn't an app

| Files | What to do |
|---|---|
| `ui.R` without `server.R` | Add a `server.R`, or put both in an `app.R` |
| An app with another name, such as `myapp.R` or `myapp.py` | Rename it to `app.R` or `app.py` |
| `server.R` with a document that isn't a [Shiny document](#shiny-documents) | Change the header of the document, or add a `ui.R` |

The last one starts, but its page says "No UI defined".
