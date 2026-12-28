#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.10"
# dependencies = ["fonttools==4.69.1", "brotli==1.2.0"]
# ///
"""Makes the fonts in assets/fonts, for Shiny Server's own pages. Commit the result.

Run it with `uv run tools/build-fonts.py`. Installing Shiny Server doesn't need it.

It cuts Adobe's fonts down to the characters of Western European languages, which
makes them small. Their license (assets/fonts/LICENSE.txt) allows that, but then
they can't use the name "Source", which Adobe has reserved. So it renames them. It
keeps the copyright, trademark and license texts inside the files.
"""

import hashlib
import io
import urllib.request
import zipfile
from pathlib import Path

from fontTools.subset import Options, Subsetter
from fontTools.ttLib import TTFont

OUT = Path(__file__).resolve().parent.parent / "assets" / "fonts"

RELEASES = "https://github.com/adobe-fonts"
# The release of Source Sans that Google Fonts has as "Source Sans Pro", so that the
# pages look the same as when they got it from there.
TEXT = {
    "family": "Shiny Server Text",
    "original": "Source Sans Pro",
    "url": f"{RELEASES}/source-sans/releases/download/2.045R-ro%2F1.095R-it/"
    "source-sans-pro-2.045R-ro-1.095R-it.zip",
    "sha256": "5f090b821e117f452ef399c3c1b8b244c1647728a1e901c4d167cbf7fc298ab6",
    "files": {
        "SourceSansPro-Regular.ttf": "Regular",
        "SourceSansPro-It.ttf": "Italic",
        "SourceSansPro-Bold.ttf": "Bold",
        "SourceSansPro-BoldIt.ttf": "Bold Italic",
    },
}
CODE = {
    "family": "Shiny Server Code",
    "original": "Source Code Pro",
    "url": f"{RELEASES}/source-code-pro/releases/download/2.042R-u%2F1.062R-i%2F1.026R-vf/"
    "TTF-source-code-pro-2.042R-u_1.062R-i.zip",
    "sha256": "0c85bac90d15c040b82939aa92bc8404420fccc02e37bbcb9c93a7f21abb52c6",
    "files": {"SourceCodePro-Regular.ttf": "Regular"},
}

# The characters that Google Fonts calls "latin".
CHARACTERS = [
    *range(0x0000, 0x0100), 0x0131, 0x0152, 0x0153, 0x02BB, 0x02BC, 0x02C6, 0x02DA,
    0x02DC, 0x0304, 0x0308, 0x0329, *range(0x2000, 0x2070), 0x20AC, 0x2122, 0x2191,
    0x2193, 0x2212, 0x2215, 0xFEFF, 0xFFFD,
]

# Names to keep as they are: copyright, version, trademark, manufacturer, designer,
# license, and the license's URL.
KEEP_NAMES = [0, 5, 7, 8, 9, 13, 14]


def download(source):
    with urllib.request.urlopen(source["url"]) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != source["sha256"]:
        raise SystemExit(f"{source['url']} isn't the expected file.")
    return zipfile.ZipFile(io.BytesIO(data))


def cut_down(font):
    options = Options()
    options.name_IDs = KEEP_NAMES
    subsetter = Subsetter(options)
    subsetter.populate(unicodes=CHARACTERS)
    subsetter.subset(font)


def rename(font, source, style):
    family = source["family"]
    postscript = f"{family}-{style}".replace(" ", "")
    version = font["name"].getDebugName(5).split(";")[0]
    names = {
        1: family,
        2: style,
        3: f"{version};{postscript}",
        4: f"{family} {style}",
        6: postscript,
        10: f"Modified version of {source['original']} by Adobe: renamed, and with "
        "fewer characters.",
    }
    for name_id, text in names.items():
        font["name"].setName(text, name_id, 3, 1, 0x409)


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    for source in (TEXT, CODE):
        archive = download(source)
        for file, style in source["files"].items():
            member = next(n for n in archive.namelist() if n.endswith(f"TTF/{file}"))
            # Keep the date inside the file, so that each build gives the same file.
            font = TTFont(io.BytesIO(archive.read(member)), recalcTimestamp=False)
            cut_down(font)
            rename(font, source, style)
            font.flavor = "woff2"
            out = OUT / (f"{source['family']}-{style}".lower().replace(" ", "-") + ".woff2")
            font.save(out)
            print(f"{out.name}: {out.stat().st_size} bytes")


if __name__ == "__main__":
    main()
