"""Permanent static security guard for active CLI and browser code (C1 audit)."""

import ast
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parent.parent
ACTIVE_PY = ROOT / "ifta_mileage_doctor.py"
ACTIVE_HTML = ROOT / "index.html"

FORBIDDEN_CODE_PATTERNS = [
    (r"\beval\s*\(", "eval()"),
    (r"\bnew\s+Function\b", "new Function"),
    (r"\binnerHTML\b", "innerHTML"),
    (r"\bouterHTML\b", "outerHTML"),
    (r"\binsertAdjacentHTML\b", "insertAdjacentHTML"),
    (r"\bdocument\.write\b", "document.write"),
    (r"\bdangerouslySetInnerHTML\b", "dangerouslySetInnerHTML"),
    (r"\bfetch\s*\(", "fetch()"),
    (r"\bXMLHttpRequest\b", "XMLHttpRequest"),
    (r"shell\s*[:=]\s*[Tt]rue", "shell=True / shell: true"),
    (r"\bos\.system\s*\(", "os.system()"),
    (r"\bpickle\.", "pickle"),
    (r"\byaml\.load\s*\(", "yaml.load()"),
    (r"\b__import__\s*\(", "__import__()"),
]


class TestStaticSecurityGuard(unittest.TestCase):
    def test_python_cli_has_no_unsafe_primitives(self):
        src = ACTIVE_PY.read_text(encoding="utf-8")
        tree = ast.parse(src, filename=str(ACTIVE_PY))

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    self.assertNotIn(
                        alias.name,
                        {"subprocess", "pickle", "marshal"},
                        f"Unexpected import {alias.name} in {ACTIVE_PY.name}",
                    )
            if isinstance(node, ast.ImportFrom):
                self.assertNotIn(
                    node.module,
                    {"subprocess", "pickle", "marshal"},
                    f"Unexpected import from {node.module} in {ACTIVE_PY.name}",
                )
            if isinstance(node, ast.Call):
                fn = node.func
                if isinstance(fn, ast.Name):
                    self.assertNotIn(
                        fn.id,
                        {"eval", "exec", "__import__"},
                        f"Forbidden call {fn.id}() at line {node.lineno}",
                    )
                if isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name):
                    if fn.value.id == "os" and fn.attr in {"system", "popen"}:
                        self.fail(f"Forbidden os.{fn.attr}() at line {node.lineno}")

        self.assertIn("object_pairs_hook=unique_members", src)
        self.assertIn("parse_constant=reject_constant", src)

    def test_browser_scripts_have_no_xss_or_network_sinks(self):
        html = ACTIVE_HTML.read_text(encoding="utf-8")
        scripts = re.findall(r'<script(?![^>]*type=["\']application/ld\+json["\'])[^>]*>(.*?)</script>', html, flags=re.S | re.I)
        self.assertGreaterEqual(len(scripts), 1, "Expected inline <script> blocks in index.html")
        joined = "\n".join(scripts)

        for pattern, label in FORBIDDEN_CODE_PATTERNS:
            self.assertIsNone(
                re.search(pattern, joined),
                f"Forbidden pattern {label} found in index.html script",
            )

        self.assertIn("assertNoDuplicateJsonKeys", joined)
        self.assertIn("Object.prototype.hasOwnProperty.call", joined)

    def test_patched_cli_test_helpers_use_subprocess_timeouts(self):
        for rel in (
            "tests/test_examples_smoke.py",
            "tests/test_file_path_safety.py",
            "tests/test_ifta_mileage_doctor.py",
        ):
            path = ROOT / rel
            tree = ast.parse(path.read_text(encoding="utf-8"), filename=rel)
            for node in ast.walk(tree):
                if isinstance(node, ast.Call):
                    fn = node.func
                    if (
                        isinstance(fn, ast.Attribute)
                        and isinstance(fn.value, ast.Name)
                        and fn.value.id == "subprocess"
                    ):
                        kws = {k.arg for k in node.keywords}
                        self.assertIn(
                            "timeout",
                            kws,
                            f"{rel}:{node.lineno} subprocess.{fn.attr}() missing timeout=",
                        )


if __name__ == "__main__":
    unittest.main()
