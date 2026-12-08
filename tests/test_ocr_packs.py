"""The OCR packs the image ships are the manifest's (C-84, #1586).

`docker/Dockerfile`'s stage `ocr-packs` fetches each shipped pack by its address and checks it with `ADD --checksum`; the release's
manifest (`app/packages/core/src/languages/catalogue.ts`) says which packs ship and what their address and sha256 are. The two must say
the same, or the image would ship a pack the manifest does not describe (or fail to build).
"""

from __future__ import annotations

import re
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOCKERFILE = ROOT / "docker" / "Dockerfile"
CATALOGUE = ROOT / "app" / "packages" / "core" / "src" / "languages" / "catalogue.ts"

ADD = re.compile(
    r"^ADD --checksum=sha256:([0-9a-f]{64}) https://raw\.githubusercontent\.com/tesseract-ocr/tessdata_fast/([0-9a-f]{40})/([a-z_]+)\.traineddata"
    r" /ocr-languages/([a-z_]+)\.traineddata$",
    re.M,
)
ROW = re.compile(
    r"l\('([a-z]{2,3}(?:-[A-Za-z]+)?)', '[^']*', '[^']*', (?:'[a-z]+'|null), '([a-z_]+)', (\d+), '([0-9a-f]{64})'(, true)?\)"
)


class OcrPacksTest(unittest.TestCase):
    def test_the_dockerfile_ships_exactly_the_manifests_shipped_packs(self) -> None:
        catalogue = CATALOGUE.read_text(encoding="utf-8")
        commit = re.search(r"commit: '([0-9a-f]{40})'", catalogue)
        self.assertIsNotNone(commit)
        rows = ROW.findall(catalogue)
        self.assertGreaterEqual(len(rows), 90, "the manifest lists the languages Flux offers")
        shipped = {pack: sha for _code, pack, _bytes, sha, flag in rows if flag}
        adds = ADD.findall(DOCKERFILE.read_text(encoding="utf-8"))
        self.assertEqual({pack: sha for sha, _commit, pack, _target in adds}, shipped)
        for sha, at, pack, target in adds:
            self.assertEqual(at, commit.group(1), f"{pack} is fetched at the manifest's commit")
            self.assertEqual(pack, target, f"{pack} keeps its name")
        self.assertIn("COPY --from=ocr-packs /ocr-languages ./apps/worker/ocr-languages", DOCKERFILE.read_text(encoding="utf-8"))

    def test_every_pack_of_the_manifest_has_a_size_and_a_hash_once(self) -> None:
        rows = ROW.findall(CATALOGUE.read_text(encoding="utf-8"))
        codes = [code for code, *_ in rows]
        packs = [pack for _code, pack, *_ in rows]
        self.assertEqual(len(codes), len(set(codes)))
        self.assertEqual(len(packs), len(set(packs)))
        self.assertTrue(all(int(size) > 1000 for _code, _pack, size, _sha, _flag in rows))


if __name__ == "__main__":
    unittest.main()
