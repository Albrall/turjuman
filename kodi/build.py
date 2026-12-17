#!/usr/bin/env python3
"""Create the installable Kodi ZIP from the add-on source directory."""

import os
from pathlib import Path
import tempfile
import xml.etree.ElementTree as ET
import zipfile

ROOT = Path(__file__).resolve().parent
ADDON = ROOT / "service.subtitles.tarjuman"
OUTPUT = ROOT / "dist" / "service.subtitles.tarjuman-0.1.0.zip"


def build():
    addon_xml = ADDON / "addon.xml"
    ET.parse(str(addon_xml))
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    files = sorted(path for path in ADDON.rglob("*") if path.is_file() and "__pycache__" not in path.parts and path.suffix != ".pyc")
    if not files:
        raise SystemExit("Kodi add-on source is empty")

    descriptor, temporary = tempfile.mkstemp(prefix="tarjuman-kodi-", suffix=".zip", dir=str(OUTPUT.parent))
    os.close(descriptor)
    try:
        with zipfile.ZipFile(temporary, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
            for path in files:
                info = zipfile.ZipInfo(str(Path(ADDON.name) / path.relative_to(ADDON)).replace(os.sep, "/"), (2026, 1, 1, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                info.external_attr = 0o100644 << 16
                archive.writestr(info, path.read_bytes())
        os.replace(temporary, OUTPUT)
        os.chmod(OUTPUT, 0o644)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)
    print("Created {} ({} files)".format(OUTPUT.relative_to(ROOT.parent), len(files)))
    return OUTPUT


if __name__ == "__main__":
    build()
