#!/usr/bin/env python3
"""Generate pre-rendered BenBox branding PNGs from the source logo.

Usage:
    ./assets/generate-logos.py [path/to/logo.png]

Defaults to assets/logo.png and writes the sized PNGs into system_files/ so
no image conversion happens during the container build.
"""

from pathlib import Path
import sys

try:
    from PIL import Image, ImageDraw
except ImportError:
    sys.exit("ERROR: Pillow is required (e.g. `dnf install python3-pillow` or `pip install pillow`).")

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SRC = REPO_ROOT / "assets" / "logo.png"

OUT_GDM = REPO_ROOT / "system_files/usr/share/benbox/logo.png"
OUT_PLYMOUTH = REPO_ROOT / "system_files/usr/share/plymouth/themes/benbox/watermark.png"
OUT_ABOUT = REPO_ROOT / "system_files/usr/share/icons/hicolor/512x512/apps/distributor-logo-benbox.png"

PLATE_COLOR = (0x17, 0x17, 0x2E, 255)
PLATE_RADIUS = 100
GDM_LOGO_HEIGHT = 80


def trim_transparent(img: Image.Image, threshold: int = 10) -> Image.Image:
    """Crop empty transparent margins so the logo sits tightly in its slot."""
    mask = img.getchannel("A").point(lambda p: 255 if p > threshold else 0)
    bbox = mask.getbbox()
    return img.crop(bbox) if bbox else img


def main() -> None:
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else DEFAULT_SRC
    if not src.is_file():
        sys.exit(f"ERROR: source logo not found: {src}")

    orig = Image.open(src).convert("RGBA")

    # 1. GDM login screen (compact, transparent, trimmed)
    #    GNOME Shell loads org.gnome.login-screen logo at its raw pixel size
    #    with no scaling; a large PNG overflows upward over the user list.
    OUT_GDM.parent.mkdir(parents=True, exist_ok=True)
    gdm_src = trim_transparent(orig)
    gdm_w = round(gdm_src.width * GDM_LOGO_HEIGHT / gdm_src.height)
    logo_gdm = gdm_src.resize((gdm_w, GDM_LOGO_HEIGHT), Image.Resampling.LANCZOS)
    logo_gdm.save(OUT_GDM, format="PNG", optimize=True)

    # 2. Plymouth boot splash watermark (128x128, transparent)
    OUT_PLYMOUTH.parent.mkdir(parents=True, exist_ok=True)
    watermark = orig.resize((128, 128), Image.Resampling.LANCZOS)
    watermark.save(OUT_PLYMOUTH, format="PNG", optimize=True)

    # 3. GNOME Settings > About icon (512x512 on dark rounded plate for light mode)
    OUT_ABOUT.parent.mkdir(parents=True, exist_ok=True)
    logo_512 = orig.resize((512, 512), Image.Resampling.LANCZOS)
    plate = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
    draw = ImageDraw.Draw(plate)
    draw.rounded_rectangle([(0, 0), (511, 511)], radius=PLATE_RADIUS, fill=PLATE_COLOR)
    about_icon = Image.alpha_composite(plate, logo_512)
    about_icon.save(OUT_ABOUT, format="PNG", optimize=True)

    for path in (OUT_GDM, OUT_PLYMOUTH, OUT_ABOUT):
        print(f"wrote {path.relative_to(REPO_ROOT)} ({path.stat().st_size // 1024} KB)")


if __name__ == "__main__":
    main()
