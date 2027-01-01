# This Source Code Form is subject to the terms of the Mozilla Public
# License, v. 2.0. If a copy of the MPL was not distributed with this
# file, You can obtain one at http://mozilla.org/MPL/2.0/.
"""Kırmızı Kuş: Mov's own bird in red, with the same yellow beak and white stars.

Chosen by Isa on Jan 2, 2027. All positions are for Mov's 384 x 384 logo.
"""

import colorsys
import math

from PIL import Image

EYE = (249, 87)
CHEST = (285, 160)


def smooth(a, b, x):
    t = max(0, min(1, (x - a) / (b - a)))
    return t * t * (3 - 2 * t)


def red(hue, light):
    """Blue to purple become one family of reds; very light feathers a light red."""
    new = (350 + (max(190, min(345, hue)) - 190) / 155 * 16) % 360 if hue > 150 else 356
    light = light * 0.94 + 0.02 if light < 0.55 else 0.537 + (light - 0.55) * 0.62
    return colorsys.hls_to_rgb(new / 360, light, 0.80 if light < 0.6 else 0.88)


def colour(r, g, b, x, y):
    h, light, s = colorsys.rgb_to_hls(r / 255, g / 255, b / 255)
    hue = h * 360
    if s > 0.25 and 20 <= hue <= 75 and x > 285 and y < 135:
        return r / 255, g / 255, b / 255  # the beak
    new = red(hue, light)
    eye = smooth(29, 22, math.hypot(x - EYE[0], y - EYE[1])) * smooth(0.72, 0.40, light)
    new = tuple(v * (1 - eye * 0.62) for v in new)
    # Stars and sparkles stay white, the white chest doesn't.
    high, low = max(r, g, b), min(r, g, b)
    white = smooth(0.80, 0.97, (r + g + b) / 765) * smooth(0.30, 0.12, (high - low) / max(high, 1))
    white *= 1 - smooth(1.15, 0.85, math.hypot((x - CHEST[0]) / 62, (y - CHEST[1]) / 62))
    return tuple(white * v / 255 + (1 - white) * new[i] for i, v in enumerate((r, g, b)))


def red_bird(logo_path):
    """Mov's about-logo@2x.png in red."""
    old = Image.open(logo_path).convert("RGBA")
    if old.size != (384, 384):
        raise SystemExit(f"{logo_path} changed: {old.size}. Check the positions in bird.py.")
    new = Image.new("RGBA", old.size)
    source, target = old.load(), new.load()
    for y in range(384):
        for x in range(384):
            r, g, b, a = source[x, y]
            if a:
                target[x, y] = (*(round(v * 255) for v in colour(r, g, b, x, y)), a)
    return new


def svg(content):
    return f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256">\n{content}\n</svg>\n'


# Private windows: a dark disc with an eye mask, the bird in the corner.
PRIVATE = (
    '<circle cx="118" cy="118" r="110" fill="#4a0a18"/>'
    '<path fill="#fff" fill-rule="evenodd" d="M34 92C34 74 52 68 74 72C92 75 104 84 118 84C132 84 144 75 162 72C184 68 202 74 202 92'
    "C202 128 186 154 160 154C140 154 132 136 118 136C104 136 96 154 76 154C50 154 34 128 34 92Z"
    "M58 110C66 96 92 98 98 116C88 128 64 126 58 110ZM178 110C170 96 144 98 138 116C148 128 172 126 178 110Z\"/>"
)

# A web page or file that opens in the browser.
DOCUMENT = (
    '<path fill="#fff" stroke="#c94a50" stroke-width="9" stroke-linejoin="round" d="M38 12H162L218 68V244H38Z"/>'
    '<path fill="#f8cfd0" stroke="#c94a50" stroke-width="9" stroke-linejoin="round" d="M162 12V68H218Z"/>'
)
