"""Draw the price-table screenshot into a fresh workdir. Deterministic, standard library only.

    python setup.py <workdir>

The prices exist only as pixels in the image; nothing in the workdir states them as text.
"""

import struct
import sys
import zlib
from pathlib import Path

TITLE = "NEW SHIPPING PRICES"
ROWS = [("UP TO 2 KG", "3.90"), ("UP TO 10 KG", "7.40"), ("UP TO 30 KG", "14.80"), ("OVER 30 KG", "29.00")]

FONT = {
    " ": ["00000"] * 7,
    ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
    "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
    "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
    "2": ["01110", "10001", "00001", "00010", "00100", "01000", "11111"],
    "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
    "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
    "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
    "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
    "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
    "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
    "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
    "C": ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
    "E": ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
    "G": ["01110", "10001", "10000", "10111", "10001", "10001", "01111"],
    "H": ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
    "I": ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
    "K": ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
    "N": ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
    "O": ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
    "P": ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
    "R": ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
    "S": ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
    "T": ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
    "U": ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
    "V": ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
    "W": ["10001", "10001", "10001", "10101", "10101", "10101", "01010"],
}

WIDTH, HEIGHT, SCALE = 640, 360, 4
WHITE, INK, BAND, RULE = (255, 255, 255), (24, 28, 36), (30, 64, 124), (205, 210, 220)


def fill(pixels, x0, y0, x1, y1, colour):
    for y in range(max(0, y0), min(HEIGHT, y1)):
        row = pixels[y]
        for x in range(max(0, x0), min(WIDTH, x1)):
            row[x] = colour


def draw_text(pixels, x, y, text, colour, scale=SCALE):
    for character in text:
        glyph = FONT[character]
        for gy, bits in enumerate(glyph):
            for gx, bit in enumerate(bits):
                if bit == "1":
                    fill(pixels, x + gx * scale, y + gy * scale, x + (gx + 1) * scale, y + (gy + 1) * scale, colour)
        x += 6 * scale
    return x


def text_width(text, scale=SCALE):
    return len(text) * 6 * scale - scale


def write_png(path, pixels):
    raw = b"".join(bytes([0]) + bytes(channel for pixel in row for channel in pixel) for row in pixels)

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    signature = bytes([137, 80, 78, 71, 13, 10, 26, 10])
    header = struct.pack(">IIBBBBB", WIDTH, HEIGHT, 8, 2, 0, 0, 0)
    path.write_bytes(signature + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def main() -> int:
    docs = Path(sys.argv[1]) / "docs"
    docs.mkdir(parents=True, exist_ok=True)
    pixels = [[WHITE] * WIDTH for _ in range(HEIGHT)]
    fill(pixels, 0, 0, WIDTH, 72, BAND)
    draw_text(pixels, (WIDTH - text_width(TITLE)) // 2, 22, TITLE, WHITE)
    y = 104
    for label, price in ROWS:
        draw_text(pixels, 48, y, label, INK)
        draw_text(pixels, WIDTH - 48 - text_width(price), y, price, INK)
        fill(pixels, 48, y + 40, WIDTH - 48, y + 42, RULE)
        y += 60
    write_png(docs / "pricing-update.png", pixels)
    return 0


if __name__ == "__main__":
    sys.exit(main())
