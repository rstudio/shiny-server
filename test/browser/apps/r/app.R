# The same app as in ../python.
library(shiny)

ui <- fluidPage(
  numericInput("n", "Number", 1),
  textOutput("doubled"),
  textOutput("session_id"),
  fileInput("upload", "Upload"),
  textOutput("uploaded"),
  downloadButton("download", "Download the same file")
)

server <- function(input, output, session) {
  output$doubled <- renderText(input$n * 2)
  output$session_id <- renderText(session$token)
  output$uploaded <- renderText({
    file <- req(input$upload)
    paste(file$name, file$size)
  })
  output$download <- downloadHandler(
    filename = function() paste0("copy-of-", input$upload$name),
    content = function(to) file.copy(input$upload$datapath, to)
  )
}

shinyApp(ui, server)
