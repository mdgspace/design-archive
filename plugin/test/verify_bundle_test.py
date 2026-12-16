import contextlib
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import tempfile
import unittest
import zipfile
import zlib


spec = importlib.util.spec_from_file_location("verify_bundle", Path(__file__).parents[1] / "scripts/verify-bundle.py")
validator = importlib.util.module_from_spec(spec)
spec.loader.exec_module(validator)


def png():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, 8, 6, 0, 0, 0)) + chunk(b"IDAT", zlib.compress(b"\x00\xff\x00\x00\xff")) + chunk(b"IEND", b"")


class VerifyBundleTest(unittest.TestCase):
    def bundle(self, path, wrong_size=False, wrong_hash=False, missing_png1x=False):
        data = png()
        digest = hashlib.sha256(data).hexdigest()
        asset_files = {"svg": {"filename": "red.svg", "status": "skipped"}}
        if not missing_png1x:
            asset_files["png1x"] = {"filename": "red.png", "sha256": "0" * 64 if wrong_hash else digest, "bytes": len(data)}
        element = {
            "id": "13:1", "contentHash": "sha256:" + digest,
            "renders": {"png1x": {"width": 2 if wrong_size else 1, "height": 1}},
            "assetFiles": asset_files,
        }
        metadata = {"schemaVersion": 3, "elementCount": 1, "elements": [element], "warnings": []}
        assets = [] if missing_png1x else [{"filename": "assets/red.png", "bytes": len(data), "sha256": digest}]
        manifest = {"totalElements": 1, "totalAssets": len(assets), "assets": assets, "errors": []}
        with zipfile.ZipFile(path, "w") as bundle:
            if not missing_png1x:
                bundle.writestr("assets/red.png", data)
            bundle.writestr("metadata.json", json.dumps(metadata))
            bundle.writestr("manifest.json", json.dumps(manifest))

    def check(self, **options):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bundle.zip"
            self.bundle(path, **options)
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = validator.verify(path)
            return result, json.loads(output.getvalue())

    def test_valid_zip_and_skipped_svg(self):
        self.assertTrue(self.check()[0])

    def test_actual_png_dimensions_not_layer_dimensions(self):
        valid, report = self.check(wrong_size=True)
        self.assertFalse(valid)
        self.assertTrue(any("dimensions" in error for error in report["integrityErrors"]))

    def test_metadata_hash_must_match_asset(self):
        valid, report = self.check(wrong_hash=True)
        self.assertFalse(valid)
        self.assertTrue(any("hash/size" in error for error in report["integrityErrors"]))

    def test_element_missing_required_png1x(self):
        valid, report = self.check(missing_png1x=True)
        self.assertFalse(valid)
        self.assertTrue(any("png1x" in error for error in report["integrityErrors"]))

    def test_missing_metadata_handled_gracefully(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "no_meta.zip"
            with zipfile.ZipFile(path, "w") as bundle:
                bundle.writestr("manifest.json", json.dumps({"totalElements": 0, "totalAssets": 0, "assets": []}))
            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = validator.verify(path)
            report = json.loads(output.getvalue())
            self.assertFalse(result)
            self.assertTrue(any("metadata.json" in error for error in report["integrityErrors"]))

    def test_false_element_and_asset_counts(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "false_counts.zip"
            data = png()
            digest = hashlib.sha256(data).hexdigest()
            element = {
                "id": "13:1", "contentHash": "sha256:" + digest,
                "renders": {"png1x": {"width": 1, "height": 1}},
                "assetFiles": {"png1x": {"filename": "red.png", "sha256": digest, "bytes": len(data)}},
            }
            # False counts: elementCount claims 5, totalAssets claims 3, totalElements claims 5
            metadata = {"schemaVersion": 3, "elementCount": 5, "elements": [element], "warnings": []}
            manifest = {
                "totalElements": 5, "totalAssets": 3,
                "assets": [{"filename": "assets/red.png", "bytes": len(data), "sha256": digest}],
                "errors": []
            }
            with zipfile.ZipFile(path, "w") as bundle:
                bundle.writestr("assets/red.png", data)
                bundle.writestr("metadata.json", json.dumps(metadata))
                bundle.writestr("manifest.json", json.dumps(manifest))

            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = validator.verify(path)
            report = json.loads(output.getvalue())
            self.assertFalse(result)
            self.assertTrue(any("elementCount" in error for error in report["integrityErrors"]))
            self.assertTrue(any("totalAssets" in error for error in report["integrityErrors"]))

    def test_duplicate_physical_bytes_share_canonical_file_with_retained_sources(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "deduped.zip"
            data = png()
            digest = hashlib.sha256(data).hexdigest()
            elem1 = {
                "id": "13:1",
                "name": "Icon A",
                "contentHash": "sha256:" + digest,
                "renders": {"png1x": {"width": 1, "height": 1}},
                "assetFiles": {
                    "png1x": {"filename": "shared.png", "sha256": digest, "bytes": len(data)},
                    "svg": {"filename": "icon_a.svg", "status": "skipped"}
                },
            }
            elem2 = {
                "id": "13:2",
                "name": "Icon B",
                "contentHash": "sha256:" + digest,
                "renders": {"png1x": {"width": 1, "height": 1}},
                "assetFiles": {
                    "png1x": {"filename": "shared.png", "sha256": digest, "bytes": len(data)},
                    "svg": {"filename": "icon_b.svg", "status": "skipped"}
                },
            }
            metadata = {
                "schemaVersion": 3,
                "elementCount": 2,
                "elements": [elem1, elem2],
                "warnings": []
            }
            manifest = {
                "totalElements": 2,
                "totalAssets": 1,
                "assets": [
                    {
                        "filename": "assets/shared.png",
                        "bytes": len(data),
                        "sha256": digest,
                        "elementId": "13:1",
                        "sources": [
                            {"elementId": "13:1", "elementName": "Icon A", "kind": "png1x"},
                            {"elementId": "13:2", "elementName": "Icon B", "kind": "png1x"}
                        ]
                    }
                ],
                "errors": []
            }
            with zipfile.ZipFile(path, "w") as bundle:
                bundle.writestr("assets/shared.png", data)
                bundle.writestr("metadata.json", json.dumps(metadata))
                bundle.writestr("manifest.json", json.dumps(manifest))

            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = validator.verify(path)
            report = json.loads(output.getvalue())
            self.assertTrue(result)
            self.assertEqual(report["elements"], 2)
            self.assertEqual(report["assets"], 1)
            self.assertEqual(report["integrityErrors"], [])

    def test_manifest_sources_missing_from_metadata(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "bad_sources.zip"
            data = png()
            digest = hashlib.sha256(data).hexdigest()
            elem1 = {
                "id": "13:1",
                "name": "Icon A",
                "contentHash": "sha256:" + digest,
                "renders": {"png1x": {"width": 1, "height": 1}},
                "assetFiles": {
                    "png1x": {"filename": "shared.png", "sha256": digest, "bytes": len(data)},
                },
            }
            metadata = {
                "schemaVersion": 3,
                "elementCount": 1,
                "elements": [elem1],
                "warnings": []
            }
            # manifest references a phantom element "99:99" in sources
            manifest = {
                "totalElements": 1,
                "totalAssets": 1,
                "assets": [
                    {
                        "filename": "assets/shared.png",
                        "bytes": len(data),
                        "sha256": digest,
                        "elementId": "13:1",
                        "sources": [
                            {"elementId": "13:1", "kind": "png1x"},
                            {"elementId": "99:99", "kind": "png1x"}
                        ]
                    }
                ],
                "errors": []
            }
            with zipfile.ZipFile(path, "w") as bundle:
                bundle.writestr("assets/shared.png", data)
                bundle.writestr("metadata.json", json.dumps(metadata))
                bundle.writestr("manifest.json", json.dumps(manifest))

            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = validator.verify(path)
            report = json.loads(output.getvalue())
            self.assertFalse(result)
            self.assertTrue(any("source element" in error for error in report["integrityErrors"]))

    def test_zip_bomb_compression_ratio_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "zip_bomb.zip"
            # 2 MB of repeating bytes compressed with DEFLATE shrinks to ~2 KB (ratio > 100)
            bomb_payload = b"0" * (2 * 1024 * 1024)
            with zipfile.ZipFile(path, "w", compression=zipfile.ZIP_DEFLATED) as bundle:
                bundle.writestr("assets/bomb.png", bomb_payload)
                bundle.writestr("metadata.json", json.dumps({"schemaVersion": 3, "elementCount": 0, "elements": []}))
                bundle.writestr("manifest.json", json.dumps({"totalElements": 0, "totalAssets": 1, "assets": [{"filename": "assets/bomb.png"}]}))

            output = io.StringIO()
            with contextlib.redirect_stdout(output):
                result = validator.verify(path)
            report = json.loads(output.getvalue())
            self.assertFalse(result)
            self.assertTrue(any("compression ratio" in error for error in report["integrityErrors"]))

    def test_uncompressed_size_limit_rejected(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "too_large.zip"
            data = png()
            with zipfile.ZipFile(path, "w") as bundle:
                bundle.writestr("assets/test.png", data)
            output = io.StringIO()
            orig = validator.MAX_TOTAL_UNCOMPRESSED
            try:
                validator.MAX_TOTAL_UNCOMPRESSED = len(data) - 1
                with contextlib.redirect_stdout(output):
                    result = validator.verify(path)
            finally:
                validator.MAX_TOTAL_UNCOMPRESSED = orig
            report = json.loads(output.getvalue())
            self.assertFalse(result)
            self.assertTrue(any("uncompressed size exceeds limit" in error for error in report["integrityErrors"]))


if __name__ == "__main__":
    unittest.main()
