# Used by test/package/checks.js. The outputs tell it which process it reached.
library(shiny)

ui <- function(request) {
  fluidPage(
    numericInput("n", "Number", 1),
    actionButton("save", "Save"),
    textOutput("doubled"),
    textOutput("pid"),
    textOutput("version"),
    textOutput("saved")
  )
}

server <- function(input, output, session) {
  saved <- reactiveVal("")
  output$doubled <- renderText(input$n * 2)
  output$pid <- renderText(Sys.getpid())
  output$version <- renderText(Sys.getenv("SHINY_SERVER_VERSION"))
  output$saved <- renderText(saved())
  observeEvent(input$save, session$doBookmark())
  onBookmarked(function(url) saved(url))
}

shinyApp(ui, server, enableBookmarking = "server")
