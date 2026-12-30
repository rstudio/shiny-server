# The same app as in ../r.
from shiny import App, Inputs, Outputs, Session, render, req, ui

app_ui = ui.page_fluid(
    ui.input_numeric("n", "Number", 1),
    ui.output_text("doubled"),
    ui.output_text("session_id"),
    ui.input_file("upload", "Upload"),
    ui.output_text("uploaded"),
    ui.download_button("download", "Download the same file"),
)


def server(input: Inputs, output: Outputs, session: Session):
    @render.text
    def doubled():
        return str(input.n() * 2)

    @render.text
    def session_id():
        return session.id

    @render.text
    def uploaded():
        file = req(input.upload())[0]
        return f"{file['name']} {file['size']}"

    @render.download(filename=lambda: "copy-of-" + input.upload()[0]["name"])
    def download():
        return input.upload()[0]["datapath"]


app = App(app_ui, server)
