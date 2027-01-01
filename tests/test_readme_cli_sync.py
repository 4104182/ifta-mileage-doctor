"""Verify README.md ## Options stays in sync with CLI --help flags."""

from pathlib import Path
import re
import subprocess
import sys
import unittest

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "ifta_mileage_doctor.py"
README = ROOT / "README.md"


def extract_readme_options_section(text: str) -> str:
    match = re.search(r"^## Options\s*$(.*?)(?=^## |\Z)", text, flags=re.M | re.S)
    if not match:
        raise AssertionError("README.md is missing the '## Options' section")
    return match.group(1)


def extract_readme_section(text: str, heading: str) -> str:
    pattern = rf"^## {re.escape(heading)}\s*$(.*?)(?=^## |\Z)"
    match = re.search(pattern, text, flags=re.M | re.S)
    if not match:
        raise AssertionError(f"README.md is missing the '## {heading}' section")
    return match.group(1)


def extract_readme_flags(section: str) -> set[str]:
    table_rows = re.findall(r"^\|\s*`([^`]+)`\s*\|", section, flags=re.M)
    flags = set()
    for cell in table_rows:
        flags.update(re.findall(r"--[a-z0-9-]+", cell))
    return flags


def extract_cli_flags(help_text: str) -> set[str]:
    flags = set(re.findall(r"(?<![A-Za-z0-9-])--[a-z0-9-]+", help_text))
    flags.discard("--help")
    return flags


class TestReadmeCliSync(unittest.TestCase):
    def test_readme_options_matches_cli_help(self):
        proc = subprocess.run(
            [sys.executable, str(CLI), "--help"],
            capture_output=True,
            text=True,
            check=True,
            timeout=30,
        )
        help_text = proc.stdout
        section = extract_readme_options_section(README.read_text(encoding="utf-8"))

        cli_flags = extract_cli_flags(help_text)
        readme_flags = extract_readme_flags(section)
        self.assertEqual(
            readme_flags,
            cli_flags,
            f"README ## Options flags out of sync with --help: "
            f"missing={sorted(cli_flags - readme_flags)}, extra={sorted(readme_flags - cli_flags)}",
        )

        # Positional input argument must also be documented in the table.
        self.assertRegex(
            section,
            re.compile(r"^\|\s*`input`\s*\|", flags=re.M),
            msg="README missing positional `input` row",
        )

        # --format choices from --help must match README.
        fmt_match = re.search(r"--format\s+(\{[^}]+\})", help_text)
        self.assertIsNotNone(fmt_match, "--help missing --format choices")
        self.assertIn(f"--format {fmt_match.group(1)}", section)


    def test_readme_usage_includes_csv_and_csv_safe_examples(self):
        text = README.read_text(encoding="utf-8")
        self.assertRegex(
            text,
            re.compile(r"^python3 ifta_mileage_doctor\.py .+ --format csv$", re.M),
        )
        self.assertRegex(
            text,
            re.compile(r"^python3 ifta_mileage_doctor\.py .+ --format csv --csv-safe$", re.M),
        )


    def test_readme_documents_ascii_states_and_numeric_guards(self):
        readme = Path(__file__).resolve().parent.parent.joinpath("README.md").read_text(encoding="utf-8")
        self.assertIn("two ASCII letters (`A-Z`)", readme)
        self.assertIn("non-negative", readme)
        self.assertIn("not booleans (`true`/`false`)", readme)
        self.assertIn("zero tax rates (`0`) are allowed", readme)



    def test_readme_documents_csv_example_inputs(self):
        readme = Path(__file__).resolve().parent.parent.joinpath("README.md").read_text(encoding="utf-8")
        self.assertIn("examples/trips.csv --fuel examples/fuel.csv --rates examples/rates.json", readme)


    def test_readme_tests_section_matches_ci_commands(self):
        readme = README.read_text(encoding="utf-8")
        tests_section = extract_readme_section(readme, "Tests")
        self.assertIn("python3 -m unittest discover -s tests -v", tests_section)
        self.assertIn("node --test tests/*.cjs", tests_section)
        self.assertNotIn("pytest", tests_section)


if __name__ == "__main__":
    unittest.main()
