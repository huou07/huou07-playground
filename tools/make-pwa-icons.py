"""Derive the installable-app icons from the shipped brand image.

The dashboard ships one raster brand mark (`web/static/branding.png`, 240x240
RGBA) that is git-ignored and installed from the owner's own file. A PWA
manifest needs fixed-size square icons, so this tool reads that image with
ffmpeg and writes the small set the manifest declares.

Usage: python3 tools/make-pwa-icons.py [source.png]
Requires ffmpeg (already a packaging dependency for the media features) and
optipng when present. Missing tools abort instead of writing a partial icon set.
"""
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
STATIC = ROOT / "web" / "static"
OUT = STATIC / "icons"
# (file name, pixel size, transparent padding as a fraction of the canvas).
# `any` icons keep the mark's own edge; the maskable one is inset so Android's
# circular/lens mask never crops the shell.
TARGETS = [
    ("icon-192.png", 192, 0.0),
    ("icon-512.png", 512, 0.0),
    ("icon-maskable-512.png", 512, 0.125),
    ("icon-180.png", 180, 0.0),
]


def need(tool):
    path = shutil.which(tool)
    if not path:
        sys.exit(f"{tool} is required to regenerate the PWA icons")
    return path


def main():
    source = Path(sys.argv[1]) if len(sys.argv) > 1 else STATIC / "branding.png"
    if not source.is_file():
        sys.exit(f"Brand image not found: {source}")
    ffmpeg = need("ffmpeg")
    OUT.mkdir(parents=True, exist_ok=True)
    for name, size, inset in TARGETS:
        canvas = size
        scaled = round(canvas * (1 - 2 * inset))
        pad = (canvas - scaled) // 2
        filters = f"scale={scaled}:{scaled}:flags=lanczos,format=rgba"
        if pad:
            filters += f",pad={canvas}:{canvas}:{pad}:{pad}:color=0x00000000"
        target = OUT / name
        subprocess.run(
            [ffmpeg, "-v", "error", "-y", "-i", str(source), "-vf", filters,
             "-frames:v", "1", str(target)],
            check=True,
        )
        if shutil.which("optipng"):
            subprocess.run(["optipng", "-quiet", "-o7", str(target)], check=False)
        print(f"{target.relative_to(ROOT)} {target.stat().st_size} B")


if __name__ == "__main__":
    main()
