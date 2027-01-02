#!/usr/bin/env python3
# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Make browser/branding/kirmizi: Mov's bird in red (bird.py) in every size, and
everything else from Mov's own branding (unofficial), purple turned red.

Needs Pillow, fontTools (for the word "Kırmızı") and rsvg-convert (librsvg).

    python3 mov-tools/kirmizi/make_branding.py --font <a .ttf with Turkish letters>
"""

import argparse
import colorsys
import base64
import io
import re
import shutil
import subprocess
from pathlib import Path

from PIL import Image

import bird

ROOT = Path(__file__).resolve().parents[2]
SRC = ROOT / "browser/branding/unofficial"
DST = ROOT / "browser/branding/kirmizi"
# No bird on these.
KEEP = {"newtab.ico", "newwindow.ico", "document_pdf.ico"}
# Only used for Mac builds.
SKIP = {"Assets.car", "disk.icns", "document.icns", "firefox.icns", "dsstore", "background.png"}


def red(r, g, b):
    """Blue to purple (hue 200-330) moved to crimson-orange (348-372)."""
    h, l, s = colorsys.rgb_to_hls(r / 255, g / 255, b / 255)
    deg = h * 360
    if s < 0.05 or not 200 <= deg <= 330:
        return r, g, b
    deg = (348 + (deg - 200) / 130 * 24) % 360
    # Navy would turn almost black-brown: a little lighter and less neon.
    l = l + (0.04 if l < 0.3 else 0)
    s = min(s, 0.86)
    return tuple(round(c * 255) for c in colorsys.hls_to_rgb(deg / 360, l, s))


def red_image(im):
    im = im.convert("RGBA")
    cache = {}
    out = []
    for r, g, b, a in im.getdata():
        if a and (r, g, b) not in cache:
            cache[(r, g, b)] = red(r, g, b)
        out.append((*cache.get((r, g, b), (r, g, b)), a))
    new = Image.new("RGBA", im.size)
    new.putdata(out)
    return new


def red_hex(text):
    def one(m):
        c = m.group(1)
        return "#%02x%02x%02x" % red(*(int(c[i : i + 2], 16) for i in (0, 2, 4)))

    return re.sub(r"#([0-9a-fA-F]{6})\b", one, text)


BIRD = bird.red_bird(SRC / "content/about-logo@2x.png")


def render(content, size):
    """Drawn at four times the size, then made smaller: cleaner edges in small icons."""
    png = subprocess.run(
        ["rsvg-convert", "-w", str(size * 4)],
        input=bird.svg(content).encode("utf-8"), stdout=subprocess.PIPE, check=True).stdout
    return Image.open(io.BytesIO(png)).convert("RGBA").resize((size, size), Image.LANCZOS)


def logo(size):
    return BIRD if size == 384 else BIRD.resize((size, size), Image.LANCZOS)


def with_bird(content, size, x, y, width):
    """A drawing with the bird on it; x, y and width on the drawing's 256 x 256 field."""
    image = render(content, size)
    image.alpha_composite(logo(round(width * size / 256)), (round(x * size / 256), round(y * size / 256)))
    return image


def document(size):
    return with_bird(bird.DOCUMENT, size, 54, 80, 148)


def private(size):
    return with_bird(bird.PRIVATE, size, 112, 112, 144)


def on_tile(width, height, size):
    """The bird in the middle of a see-through tile."""
    tile = Image.new("RGBA", (width, height))
    tile.alpha_composite(logo(size), ((width - size) // 2, (height - size) // 2))
    return tile


def save_ico(draw, sizes, path):
    frames = [draw(size) for size in sorted(sizes)]
    frames[-1].save(path, format="ICO", sizes=[f.size for f in frames], append_images=frames[:-1])


def word_image(word, font_path, height, color="#ffffff"):
    text = wordmark(font_path, word).replace("#ffffff", color)
    png = subprocess.run(["rsvg-convert", "-h", str(height)], input=text.encode(), stdout=subprocess.PIPE, check=True).stdout
    return Image.open(io.BytesIO(png)).convert("RGBA")


def draw_pictures(font_path):
    """Every picture with the bird on it. Sizes are those of Mov's files."""
    for size in (16, 22, 24, 32, 48, 64, 128, 256):
        logo(size).save(DST / f"default{size}.png", optimize=True)
    content, assets = DST / "content", DST / "msix/Assets"
    # Mov's traced drawing has too few colours for the red shades, so the SVG holds the picture itself.
    data = io.BytesIO()
    logo(256).save(data, "PNG", optimize=True)
    picture = base64.b64encode(data.getvalue()).decode("ascii")
    (content / "about-logo.svg").write_text(
        bird.svg(f'<image width="256" height="256" href="data:image/png;base64,{picture}"/>'), encoding="utf-8", newline="\n")
    for name, size in (("about-logo.png", 192), ("about-logo@2x.png", 384)):
        logo(size).save(content / name, optimize=True)
        private(size).save(content / name.replace("logo", "logo-private"), optimize=True)
    about = Image.new("RGBA", (300, 236), "#3a0b12")
    about.alpha_composite(logo(150), (75, 14))
    word = word_image("Kırmızı", font_path, 26)
    about.alpha_composite(word, ((300 - word.width) // 2, 186))
    about.convert("RGB").save(content / "about.png", optimize=True)

    on_tile(270, 270, 236).save(DST / "VisualElements_150.png", optimize=True)
    on_tile(126, 126, 122).save(DST / "VisualElements_70.png", optimize=True)
    for name, size, inner in (("PrivateBrowsing_150.png", 270, 220), ("PrivateBrowsing_70.png", 126, 104)):
        tile = Image.new("RGBA", (size, size))
        tile.alpha_composite(private(inner), ((size - inner) // 2,) * 2)
        tile.save(DST / name, optimize=True)

    document(44).save(assets / "Document44x44.png", optimize=True)
    for name, width, height, size in (
        ("LargeTile.scale-200.png", 620, 620, 256), ("MedTile.scale-200.png", 300, 300, 126),
        ("SmallTile.scale-200.png", 142, 142, 100), ("Square150x150Logo.scale-200.png", 300, 300, 126),
        ("Square44x44Logo.scale-200.png", 88, 88, 88), ("StoreLogo.scale-200.png", 100, 100, 100),
        ("Square44x44Logo.targetsize-256.png", 256, 256, 256),
        ("Square44x44Logo.altform-unplated_targetsize-256.png", 256, 256, 256),
        ("Square44x44Logo.altform-lightunplated_targetsize-256.png", 256, 256, 256),
        ("Wide310x150Logo.scale-200.png", 620, 300, 126),
    ):
        on_tile(width, height, size).save(assets / name, optimize=True)

    for path in (DST / "firefox.ico", DST / "firefox64.ico", DST / "stubinstaller/stubinstaller.ico"):
        save_ico(logo, (16, 24, 32, 48, 64, 128, 256), path)
    save_ico(document, (16, 32, 48, 256), DST / "document.ico")
    save_ico(private, (16, 32, 48, 256), DST / "pbmode.ico")

    header = Image.new("RGBA", (150, 57), "#ffffff")
    header.alpha_composite(logo(53), (94, 2))
    header.convert("RGB").save(DST / "wizHeader.bmp")
    header = Image.new("RGBA", (150, 57), "#ffffff")
    header.alpha_composite(logo(53), (3, 2))
    header.convert("RGB").save(DST / "wizHeaderRTL.bmp")
    side = Image.new("RGBA", (164, 314), "#3a0b12")
    side.alpha_composite(logo(140), (12, 87))
    side.convert("RGB").save(DST / "wizWatermark.bmp")


def convert(src, dst):
    """Files without the bird."""
    kind = src.suffix.lower()
    if kind == ".jpg":
        red_image(Image.open(src)).convert("RGB").save(dst, quality=92)
    elif kind in (".svg", ".css", ".xml"):
        dst.write_text(red_hex(src.read_text(encoding="utf-8")), encoding="utf-8", newline="\n")
    else:
        shutil.copyfile(src, dst)


def wordmark(font_path, word, height=36):
    from fontTools.pens.boundsPen import BoundsPen
    from fontTools.pens.svgPathPen import SVGPathPen
    from fontTools.pens.transformPen import TransformPen
    from fontTools.ttLib import TTFont

    font = TTFont(font_path)
    glyphs, cmap, scale = font.getGlyphSet(), font.getBestCmap(), 50 / font["head"].unitsPerEm
    pen = SVGPathPen(glyphs, ntos=lambda v: f"{v:.2f}".rstrip("0").rstrip("."))
    bounds = BoundsPen(glyphs)
    x = 0
    for ch in word:
        name = cmap[ord(ch)]
        for p in (pen, bounds):
            glyphs[name].draw(TransformPen(p, (scale, 0, 0, -scale, x, 0)))
        x += glyphs[name].width * scale
    x0, y0, x1, y1 = bounds.bounds
    box = (x0, y0, x1 - x0, y1 - y0)
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="%s" width="%.2f" height="%.2f">'
        '<path fill="#ffffff" d="%s"/></svg>\n'
        % (" ".join(f"{v:.2f}" for v in box), box[2], box[3], pen.getCommands())
    )


TEXTS = {
    "configure.sh": [("DISPLAYNAME=Mov", "DISPLAYNAME=Kirmizi"), ("BASENAME=Mov", "BASENAME=Kirmizi"),
                     ("REMOTINGNAME=mov", "REMOTINGNAME=kirmizi")],
    "branding.nsi": [('BrandFullNameInternal "Mov"', 'BrandFullNameInternal "Kirmizi"'),
                     ('BrandFullName         "Mov"', 'BrandFullName         "Kirmizi Browser"')],
}
BRAND = {"Shorter": "Kırmızı", "Short": "Kırmızı", "Full": "Kırmızı Browser"}


def main():
    args = argparse.ArgumentParser()
    args.add_argument("--font", required=True)
    args = args.parse_args()
    if DST.exists():
        shutil.rmtree(DST)
    for src in sorted(p for p in SRC.rglob("*") if p.is_file() and p.name not in SKIP):
        dst = DST / src.relative_to(SRC)
        dst.parent.mkdir(parents=True, exist_ok=True)
        convert(src, dst)
    for name, changes in TEXTS.items():
        text = (SRC / name).read_text(encoding="utf-8")
        for old, new in changes:
            if old not in text:
                raise SystemExit(f"{name}: '{old}' not found")
            text = text.replace(old, new)
        (DST / name).write_text(text, encoding="utf-8", newline="\n")
    lic = (SRC / "locales/en-US/brand.properties").read_text(encoding="utf-8").split("\n\n")[0]
    loc = DST / "locales/en-US"
    (loc / "brand.properties").write_text(
        lic + "\n\n" + "".join(f"brand{k}Name={v}\n" for k, v in BRAND.items()) + "vendorShortName=Mov Pouli\n",
        encoding="utf-8", newline="\n")
    (loc / "brand.dtd").write_text(
        "".join(f'<!ENTITY  brand{k}Name "{v}">\n' for k, v in BRAND.items())
        + '<!ENTITY  vendorShortName "Mov Pouli">\n', encoding="utf-8", newline="\n")
    (loc / "brand.ftl").write_text(lic + """

## Kırmızı Browser, a Turkish edition of Mov. Used for every language.

-brand-shorter-name = Kırmızı
-brand-short-name = Kırmızı
-firefox-home-brand-name = { -brand-short-name } Başlangıç Sayfası
-brand-shortcut-name = Kırmızı
-brand-full-name = Kırmızı Browser
-brand-product-name = Kırmızı
-vendor-short-name = Mov Pouli
-firefoxlabs-brand-name = Kırmızı Labs
trademarkInfo = { " " }
-firefoxview-brand-name = Kırmızı
-firefox-suggest-brand-name = Kırmızı Önerileri
""", encoding="utf-8", newline="\n")
    draw_pictures(args.font)
    # The About window is always dark. The new tab page brings its own colour, light or dark.
    word = wordmark(args.font, "Kırmızı")
    (DST / "content/about-wordmark.svg").write_text(word, encoding="utf-8", newline="\n")
    (DST / "content/firefox-wordmark.svg").write_text(
        word.replace('fill="#ffffff"', 'fill="context-fill"'), encoding="utf-8", newline="\n")
    for path in DST.rglob("*"):
        old = SRC / path.relative_to(DST)
        if path.suffix in (".png", ".bmp", ".ico") and path.read_bytes() == old.read_bytes() and path.name not in KEEP:
            raise SystemExit(f"Still Mov's picture: {path.name}")
    print(f"{sum(1 for p in DST.rglob('*') if p.is_file())} files in {DST.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
