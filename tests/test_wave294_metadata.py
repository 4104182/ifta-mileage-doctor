"""Regression tests for Wave 294: JSON-LD WebApplication and inline SVG favicon."""

import json
from pathlib import Path
import re
import unittest
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
INDEX_HTML = ROOT / "index.html"


class TestWave294Metadata(unittest.TestCase):
    def setUp(self):
        self.html = INDEX_HTML.read_text(encoding="utf-8")

    def test_json_ld_web_application_is_valid_and_minimal(self):
        matches = re.findall(
            r'<script\s+type=["\']application/ld\+json["\']>([\s\S]*?)</script>',
            self.html,
        )
        self.assertEqual(len(matches), 1)
        data = json.loads(matches[0])
        self.assertEqual(data.get("@context"), "https://schema.org")
        self.assertEqual(data.get("@type"), "WebApplication")
        self.assertEqual(data.get("name"), "ifta-mileage-doctor")
        self.assertEqual(
            data.get("url"), "https://aamirtechs.github.io/ifta-mileage-doctor/"
        )
        self.assertEqual(data.get("applicationCategory"), "BusinessApplication")
        self.assertEqual(data.get("operatingSystem"), "Any")
        self.assertEqual(data.get("browserRequirements"), "Requires JavaScript")
        self.assertIs(data.get("isAccessibleForFree"), True)
        self.assertNotIn("offers", data)
        self.assertNotIn("price", data)
        meta_match = re.search(
            r'<meta\s+name="description"\s+content="([^"]+)">',
            self.html,
        )
        self.assertIsNotNone(meta_match)
        meta_desc = meta_match.group(1)
        self.assertLessEqual(len(meta_desc), 155)
        self.assertEqual(data.get("description"), meta_desc)

    def test_inline_svg_favicon_prevents_404(self):
        match = re.search(
            r'<link\s+rel="icon"\s+type="image/svg\+xml"\s+href="data:image/svg\+xml,([^"]+)">',
            self.html,
        )
        self.assertIsNotNone(match)
        svg = unquote(match.group(1))
        self.assertTrue(svg.startswith("<svg"))
        self.assertTrue(svg.endswith("</svg>"))
        self.assertIn("#0b1f3a", svg)
        self.assertIn("#d4a72c", svg)

    def test_executable_script_count_remains_two(self):
        exec_scripts = re.findall(
            r'<script(?![^>]*type=["\']application/ld\+json["\'])(?:\s[^>]*)?>([\s\S]*?)</script>',
            self.html,
        )
        self.assertEqual(len(exec_scripts), 2)


if __name__ == "__main__":
    unittest.main()
