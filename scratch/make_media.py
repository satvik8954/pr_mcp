# Generates throwaway test media for the bridge's first-run test:
#   overlay_seq/overlay_0000..0089.png  720x1280 RGBA, 3 s at 30 fps
#   overlay_seq_v2/...                  same, different colour (for replace_footage)
#   base.png                            720x1280 still for V1
#   bed.wav                             5 s 440 Hz tone, 48 kHz stereo
import math
import struct
import wave
from pathlib import Path

from PIL import Image, ImageDraw

here = Path(__file__).parent


def overlay(folder, colour):
    d = here / folder
    d.mkdir(exist_ok=True)
    for i in range(90):
        img = Image.new("RGBA", (720, 1280), (0, 0, 0, 0))
        y = 200 + i * 8
        ImageDraw.Draw(img).rectangle([60, y, 660, y + 120], fill=colour)
        img.save(d / f"overlay_{i:04d}.png")


overlay("overlay_seq", (255, 80, 120, 220))
overlay("overlay_seq_v2", (80, 200, 255, 220))

base = Image.new("RGB", (720, 1280), (40, 40, 60))
ImageDraw.Draw(base).ellipse([160, 440, 560, 840], fill=(230, 200, 90))
base.save(here / "base.png")

with wave.open(str(here / "bed.wav"), "wb") as w:
    w.setnchannels(2)
    w.setsampwidth(2)
    w.setframerate(48000)
    frames = bytearray()
    for n in range(48000 * 5):
        s = int(8000 * math.sin(2 * math.pi * 440 * n / 48000))
        frames += struct.pack("<hh", s, s)
    w.writeframes(bytes(frames))
print("ok")
