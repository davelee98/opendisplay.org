#!/usr/bin/env python3
"""Vendor Firmware_Unified's simple-config presets into the toolbox.

Source:  <Firmware_Unified>/presets/generated/simple_config_presets.json
         (schema "opendisplay.simple_config_presets", contract in
         presets/simple_config/README.md there), or the `simple_config_presets.json`
         asset of a Firmware_Unified release.
Output:  httpdocs/firmware/toolbox/simple_config_presets.json, and the new ids of
         httpdocs/firmware/toolbox/simple-config-id-registry.json (append-only: from
         Firmware_Unified presets/simple_config/index_registry.json when a checkout is given,
         else from the presets file's own ids; a changed index is an error)

The output is the same document without `framed_hex` in the drive views (it repeats
packets[].body_hex). Nothing is renamed or recomputed: od-simple-presets.js reads the
upstream schema. New devices and presets are added in Firmware_Unified
presets/simple_config/, never here.

Usage:
    python3 .github/scripts/sync-simple-config-presets.py /path/to/Firmware_Unified
    python3 .github/scripts/sync-simple-config-presets.py --src path/to/simple_config_presets.json
    python3 .github/scripts/sync-simple-config-presets.py --release 3.3.0     # the release asset
    python3 .github/scripts/sync-simple-config-presets.py /path/to/Firmware_Unified --check

Commit the result and name the Firmware_Unified commit or release in the message. Stdlib only.
"""

from __future__ import annotations

import argparse
import json
import sys
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
OUT = REPO / "httpdocs" / "firmware" / "toolbox" / "simple_config_presets.json"
REGISTRY = REPO / "httpdocs" / "firmware" / "toolbox" / "simple-config-id-registry.json"
# website registry section -> presets file section / Firmware_Unified index_registry.json section
REG_SECTIONS = {"driverBoards": "boards", "displays": "displays", "powerOptions": "power"}
SCHEMA = "opendisplay.simple_config_presets"
RELEASE_URL = "https://github.com/OpenDisplay/Firmware_Unified/releases/download/{tag}/simple_config_presets.json"
DROP_VIEW_FIELDS = ("framed_hex",)


def slim(doc: dict) -> dict:
    if doc.get("schema") != SCHEMA:
        raise SystemExit(f"unexpected schema {doc.get('schema')!r}, want {SCHEMA!r}")
    version = doc.get("schema_version")
    if type(version) is not int or version not in (1, 2):
        raise SystemExit(f"unsupported schema_version {version!r}; update httpdocs/js/od-simple-presets.js first")
    for sec in ("boards", "displays", "power"):
        if not isinstance(doc.get(sec), list):
            raise SystemExit(f"no {sec}[] in the presets file")
    out = dict(doc)
    displays = []
    for d in doc["displays"]:
        d = dict(d)
        drive = {}
        for cls, view in (d.get("drive") or {}).items():
            v = {k: x for k, x in view.items() if k not in DROP_VIEW_FIELDS}
            for p in v.get("packets", []):
                if not isinstance(p.get("id"), int) or not isinstance(p.get("body_hex"), str):
                    raise SystemExit(f"{d.get('id')} {cls}: packet without int id / body_hex")
            drive[cls] = v
        d["drive"] = drive
        displays.append(d)
    out["displays"] = displays
    for b in doc["boards"]:
        for p in b.get("packets", []):
            if not isinstance(p.get("id"), int) or not isinstance(p.get("body_hex"), str):
                raise SystemExit(f"{b.get('id')}: packet without int id / body_hex")
    return out


def render(doc: dict) -> str:
    return json.dumps(doc, indent=1, ensure_ascii=False, sort_keys=False) + "\n"


def merged_registry(current: dict, doc: dict, upstream: dict | None) -> dict:
    out = json.loads(json.dumps(current))
    for web, up in REG_SECTIONS.items():
        sec = out.setdefault(web, {})
        new = dict((upstream or {}).get(up, {}))
        for x in doc[up]:
            new.setdefault(x["id"], x["index"])
        for k, v in new.items():
            if k in sec and int(sec[k]) != int(v):
                raise SystemExit(f"registry {web} {k!r}: index {sec[k]} here, {v} upstream (never renumber)")
            used = {int(i): n for n, i in sec.items() if not n.startswith("_")}
            if k not in sec and int(v) in used:
                raise SystemExit(f"registry {web} {k!r}: index {v} already belongs to {used[int(v)]!r}")
            sec.setdefault(k, v)
    return out


def read_upstream_registry(a) -> dict | None:
    if a.firmware_unified and not a.src and not a.release:
        p = Path(a.firmware_unified) / "presets" / "simple_config" / "index_registry.json"
        if p.is_file():
            return json.loads(p.read_text(encoding="utf-8"))
    return None


def read_source(a, ap) -> tuple[dict, str]:
    if a.release:
        url = RELEASE_URL.format(tag=a.release)
        req = urllib.request.Request(url, headers={"User-Agent": "opendisplay-website-sync"})
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read().decode("utf-8")), url
    if a.src:
        src = Path(a.src)
    elif a.firmware_unified:
        src = Path(a.firmware_unified) / "presets" / "generated" / "simple_config_presets.json"
    else:
        ap.error("give a Firmware_Unified checkout, --src or --release")
    return json.loads(src.read_text(encoding="utf-8")), str(src)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("firmware_unified", nargs="?", help="Firmware_Unified checkout")
    ap.add_argument("--src", help="simple_config_presets.json path (instead of a checkout)")
    ap.add_argument("--release", help="Firmware_Unified release tag: use its simple_config_presets.json asset")
    ap.add_argument("--out", default=str(OUT))
    ap.add_argument("--registry", default=str(REGISTRY))
    ap.add_argument("--check", action="store_true", help="do not write; exit 1 if the vendored copy is stale")
    a = ap.parse_args()
    doc, where = read_source(a, ap)
    text = render(slim(doc))
    out = Path(a.out)
    reg_path = Path(a.registry)
    reg_now = reg_path.read_text(encoding="utf-8")
    reg_text = json.dumps(merged_registry(json.loads(reg_now), doc, read_upstream_registry(a)), indent=2, ensure_ascii=False) + "\n"
    if a.check:
        current = out.read_text(encoding="utf-8") if out.exists() else ""
        stale = [str(p) for p, now, want in ((out, current, text), (reg_path, reg_now, reg_text))
                 if now != want and not (p == reg_path and json.loads(now) == json.loads(want))]
        if stale:
            print(f"{', '.join(stale)} stale relative to {where}; re-run without --check", file=sys.stderr)
            return 1
        print(f"{out} is up to date")
        return 0
    out.write_text(text, encoding="utf-8")
    if json.loads(reg_now) != json.loads(reg_text):
        reg_path.write_text(reg_text, encoding="utf-8")
        print(f"updated {reg_path}")
    d = json.loads(text)
    print(f"wrote {out} ({len(text.encode())} bytes: {len(d['boards'])} boards, {len(d['displays'])} displays, "
          f"{len(d['power'])} power options) from {where}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
