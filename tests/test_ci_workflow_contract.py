"""Verify GitHub Actions CI workflow contract and index.html script integrity."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parent.parent
CI_WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"
INDEX_HTML = ROOT / "index.html"


class TestCiWorkflowContract(unittest.TestCase):
    def test_ci_workflow_has_least_privilege_concurrency_and_parity_runtime(self):
        text = CI_WORKFLOW.read_text(encoding="utf-8")
        self.assertRegex(text, re.compile(r"^permissions:\s*\n\s+contents:\s*read\s*$", re.M))
        self.assertRegex(text, re.compile(r"^concurrency:", re.M))
        self.assertIn("cancel-in-progress: true", text)
        self.assertEqual(text.count("timeout-minutes: 10"), 2)
        self.assertEqual(text.count("persist-credentials: false"), 2)
        self.assertIn("python3 -m unittest discover -s tests -v", text)
        self.assertIn("node --test tests/*.cjs", text)

        node_job = text.split("node-test:", 1)[1]
        self.assertIn("actions/setup-python@v5", node_job)
        self.assertIn("actions/setup-node@v4", node_job)

    def test_index_html_keeps_two_scripts_and_nonempty_core(self):
        html = INDEX_HTML.read_text(encoding="utf-8")
        scripts = re.findall(r"<script(?![^>]*type=[\"']application/ld\+json[\"'])(?:\s[^>]*)?>([\s\S]*?)</script>", html)
        self.assertEqual(len(scripts), 2)
        core_match = re.search(r'<script id="core">([\s\S]*?)</script>', html)
        self.assertIsNotNone(core_match)
        self.assertGreater(len(core_match.group(1)), 10000)


if __name__ == "__main__":
    unittest.main()
