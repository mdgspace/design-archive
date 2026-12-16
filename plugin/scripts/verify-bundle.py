#!/usr/bin/env python3
"""Check bundle files, hashes, PNG dimensions, and source identities without extraction."""

import argparse
import collections
import hashlib
import json
from pathlib import PurePosixPath
import struct
import sys
import zipfile
import xml.etree.ElementTree as ET


MAX_FILES = 10_000
MAX_TOTAL_UNCOMPRESSED = 200 * 1024 * 1024  # 200 MiB (matches ui.html MAX_ZIP_BUDGET_BYTES)
MAX_SINGLE_FILE = 100 * 1024 * 1024          # 100 MiB per file
MAX_COMPRESSION_RATIO = 100                  # Maximum compression ratio for files > 1 MiB


def verify(path):
    errors = []
    with zipfile.ZipFile(path) as bundle:
        infos = bundle.infolist()
        if len(infos) > MAX_FILES:
            errors.append(f"archive file count exceeds limit: {len(infos)} > {MAX_FILES}")

        total_uncompressed = 0
        limit_exceeded = False
        for info in infos:
            total_uncompressed += info.file_size
            if info.file_size > MAX_SINGLE_FILE:
                errors.append(f"file uncompressed size exceeds limit: {info.filename} ({info.file_size} > {MAX_SINGLE_FILE})")
                limit_exceeded = True
            if info.file_size > 1024 * 1024:
                ratio = info.file_size / max(info.compress_size, 1)
                if ratio > MAX_COMPRESSION_RATIO:
                    errors.append(f"compression ratio too high: {info.filename} ({ratio:.1f} > {MAX_COMPRESSION_RATIO})")
                    limit_exceeded = True
            parts = PurePosixPath(info.filename).parts
            if info.filename.startswith("/") or ".." in parts or "\\" in info.filename:
                errors.append(f"unsafe ZIP path: {info.filename}")
                limit_exceeded = True

        if total_uncompressed > MAX_TOTAL_UNCOMPRESSED:
            errors.append(f"archive total uncompressed size exceeds limit: {total_uncompressed} > {MAX_TOTAL_UNCOMPRESSED}")
            limit_exceeded = True

        names = [info.filename for info in infos]
        paths = set(names)
        if len(paths) != len(names):
            errors.append("ZIP contains duplicate paths")

        if limit_exceeded:
            result = {
                "bundle": str(path),
                "schemaVersion": None,
                "elements": 0,
                "assets": 0,
                "assetTypes": {},
                "exportWarnings": 0,
                "packagingErrors": 0,
                "integrityErrors": errors,
            }
            print(json.dumps(result, indent=2))
            return False

        corrupt = bundle.testzip()
        if corrupt:
            errors.append(f"CRC mismatch: {corrupt}")

        metadata = {}
        if "metadata.json" not in paths:
            errors.append("missing metadata.json")
        else:
            try:
                metadata = json.loads(bundle.read("metadata.json"))
                if not isinstance(metadata, dict):
                    errors.append("metadata.json root must be an object")
                    metadata = {}
            except json.JSONDecodeError as e:
                errors.append(f"invalid JSON in metadata.json: {e}")

        manifest = {}
        if "manifest.json" not in paths:
            errors.append("missing manifest.json")
        else:
            try:
                manifest = json.loads(bundle.read("manifest.json"))
                if not isinstance(manifest, dict):
                    errors.append("manifest.json root must be an object")
                    manifest = {}
            except json.JSONDecodeError as e:
                errors.append(f"invalid JSON in manifest.json: {e}")

        elements = metadata.get("elements", [])
        if not isinstance(elements, list):
            errors.append("metadata elements must be a list")
            elements = []
        if metadata.get("elementCount") != len(elements):
            errors.append("metadata elementCount does not match elements")
        ids = [element["id"] for element in elements if isinstance(element, dict) and "id" in element]
        if len(ids) != len(set(ids)):
            errors.append("duplicate source node IDs")

        catalog = manifest.get("assets", [])
        if not isinstance(catalog, list):
            errors.append("manifest assets must be a list")
            catalog = []
        catalog_names = {asset["filename"] for asset in catalog if isinstance(asset, dict) and "filename" in asset}
        if len(catalog) != len(catalog_names):
            errors.append("duplicate manifest asset paths")
        if manifest.get("totalAssets") != len(catalog):
            errors.append("manifest totalAssets does not match catalog")
        if manifest.get("totalElements") != len(elements):
            errors.append("manifest totalElements does not match metadata")
        if catalog_names != {name for name in paths if name.startswith("assets/") and not name.endswith("/")}:
            errors.append("ZIP assets and manifest catalog differ")

        asset_cache = {}
        for asset in catalog:
            name = asset["filename"]
            if name not in paths:
                errors.append(f"missing asset: {name}")
                continue
            data = bundle.read(name)
            digest = hashlib.sha256(data).hexdigest()
            asset_cache[name] = (data, digest)
            if asset.get("sha256") != digest or asset.get("bytes") != len(data):
                errors.append(f"manifest hash/size mismatch: {name}")
            for src in asset.get("sources", []):
                if isinstance(src, dict) and src.get("elementId") not in ids:
                    errors.append(f"manifest source element missing from metadata: {src.get('elementId')}")

        for element in elements:
            elem_id = element.get("id", "unknown")
            asset_files = element.get("assetFiles")
            if not isinstance(asset_files, dict):
                errors.append(f"{elem_id}: missing assetFiles")
                asset_files = {}

            png1x_asset = asset_files.get("png1x")
            if not png1x_asset or not isinstance(png1x_asset, dict) or png1x_asset.get("status", "ok") != "ok":
                errors.append(f"{elem_id}: missing required png1x")

            for kind, asset in asset_files.items():
                if not asset or asset.get("status", "ok") != "ok":
                    continue
                filename = asset.get("filename")
                if not filename:
                    errors.append(f"{elem_id}: declared {kind} missing filename")
                    continue
                name = "assets/" + filename
                if name not in catalog_names:
                    errors.append(f"{elem_id}: declared {kind} not in manifest catalog: {name}")
                if name not in paths:
                    errors.append(f"{elem_id}: declared {kind} missing")
                    continue
                if name in asset_cache:
                    data, digest = asset_cache[name]
                else:
                    data = bundle.read(name)
                    digest = hashlib.sha256(data).hexdigest()
                    asset_cache[name] = (data, digest)
                if asset.get("sha256") != digest or asset.get("bytes") != len(data):
                    errors.append(f"metadata hash/size mismatch: {name}")
                if kind == "png1x" and element.get("contentHash") != "sha256:" + digest:
                    errors.append(f"contentHash differs from PNG 1x: {elem_id}")
                if kind.startswith("png"):
                    if len(data) < 24 or data[:8] != b"\x89PNG\r\n\x1a\n" or data[12:16] != b"IHDR":
                        errors.append(f"invalid PNG header: {name}")
                    else:
                        width, height = struct.unpack(">II", data[16:24])
                        render = element.get("renders", {}).get(kind, {})
                        if (width, height) != (render.get("width"), render.get("height")):
                            errors.append(f"PNG dimensions differ from metadata: {name}: {width}x{height} vs {render.get('width')}x{render.get('height')}")
                        if width < 1 or height < 1:
                            errors.append(f"zero-sized PNG: {name}")
                elif kind == "svg":
                    try:
                        root = ET.fromstring(data)
                        if root.tag.rsplit("}", 1)[-1] != "svg":
                            errors.append(f"not an SVG root: {name}")
                    except ET.ParseError:
                        errors.append(f"invalid SVG XML: {name}")

        result = {
            "bundle": str(path),
            "schemaVersion": metadata.get("schemaVersion"),
            "elements": len(elements),
            "assets": len(catalog),
            "assetTypes": dict(collections.Counter(PurePosixPath(a["filename"]).suffix for a in catalog)),
            "exportWarnings": len(metadata.get("warnings", [])),
            "packagingErrors": len(manifest.get("errors", [])),
            "integrityErrors": errors,
        }
        print(json.dumps(result, indent=2))
        return not errors and not manifest.get("errors")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("zip")
    args = parser.parse_args()
    try:
        sys.exit(0 if verify(args.zip) else 1)
    except (OSError, KeyError, ValueError, zipfile.BadZipFile) as error:
        print(f"Invalid bundle: {error}", file=sys.stderr)
        sys.exit(1)
