"""Smoke tests verifying bundled examples/, CLI exit codes, and package metadata."""

import json
from pathlib import Path
import re
import subprocess
import sys
import unittest

import ifta_mileage_doctor

ROOT = Path(__file__).resolve().parent.parent
EXAMPLES = ROOT / "examples"
CLI = ROOT / "ifta_mileage_doctor.py"


class TestExamplesAndMetadata(unittest.TestCase):
    def _run(self, *args, module=False):
        cmd = [sys.executable, "-m", "ifta_mileage_doctor", *args] if module else [sys.executable, str(CLI), *args]
        return subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, timeout=30)

    def test_pyproject_version_matches_module_version(self):
        pyproject = (ROOT / "pyproject.toml").read_text(encoding="utf-8")
        match = re.search(r'^version\s*=\s*"([^"]+)"', pyproject, flags=re.M)
        self.assertIsNotNone(match, "pyproject.toml missing version")
        self.assertEqual(match.group(1), ifta_mileage_doctor.__version__)

    def test_clean_examples_exit_0_across_formats_and_module(self):
        trips = str(EXAMPLES / "trips.json")
        fuel = str(EXAMPLES / "fuel.json")
        rates = str(EXAMPLES / "rates.json")

        ok = self._run(trips, "--fuel", fuel, "--rates", rates, "--quarter", "2026-Q3", "--check")
        self.assertEqual(ok.returncode, 0, ok.stderr)
        self.assertIn("CHECK PASSED", ok.stdout)

        mod_ok = self._run(trips, "--fuel", fuel, "--rates", rates, "--json", module=True)
        self.assertEqual(mod_ok.returncode, 0, mod_ok.stderr)
        payload = json.loads(mod_ok.stdout)
        self.assertEqual(payload["grand_total_tax"], "-0.55")
        self.assertEqual(payload["fleet_mpg"], "8.00")

        raw_csv = self._run(trips, "--fuel", fuel, "--rates", rates, "--format", "csv")
        safe_csv = self._run(trips, "--fuel", fuel, "--rates", rates, "--format", "csv", "--csv-safe")
        self.assertEqual(raw_csv.returncode, 0, raw_csv.stderr)
        self.assertEqual(safe_csv.returncode, 0, safe_csv.stderr)
        self.assertIn(",-3.90\n", raw_csv.stdout)
        self.assertIn(",'-3.90\n", safe_csv.stdout)

    def test_failing_examples_return_expected_exit_codes(self):
        trips = str(EXAMPLES / "trips.json")
        fuel = str(EXAMPLES / "fuel.json")
        rates = str(EXAMPLES / "rates.json")

        missing_rate = self._run(
            trips, "--fuel", fuel, "--rates", str(EXAMPLES / "rates-missing.json"), "--check"
        )
        self.assertEqual(missing_rate.returncode, 1)
        self.assertIn("CHECK FAILED: missing rate for state(s) with miles: AZ", missing_rate.stdout)

        unaccounted = self._run(
            trips, "--fuel", str(EXAMPLES / "fuel-unaccounted.json"), "--rates", rates, "--check"
        )
        self.assertEqual(unaccounted.returncode, 1)
        self.assertIn("CHECK FAILED: fuel purchased in state(s) with no miles: WY", unaccounted.stdout)

        invalid = self._run(str(EXAMPLES / "invalid.json"), "--fuel", fuel, "--rates", rates)
        self.assertEqual(invalid.returncode, 2)
        self.assertIn("error: trip TX (entry 0): miles must not be negative: -50", invalid.stderr)



    def test_csv_examples_match_json_examples(self):
        json_run = self._run(
            str(EXAMPLES / "trips.json"),
            "--fuel", str(EXAMPLES / "fuel.json"),
            "--rates", str(EXAMPLES / "rates.json"),
            "--quarter", "2026-Q3",
        )
        csv_run = self._run(
            str(EXAMPLES / "trips.csv"),
            "--fuel", str(EXAMPLES / "fuel.csv"),
            "--rates", str(EXAMPLES / "rates.json"),
            "--quarter", "2026-Q3",
        )
        self.assertEqual(json_run.returncode, 0, json_run.stderr)
        self.assertEqual(csv_run.returncode, 0, csv_run.stderr)
        self.assertEqual(csv_run.stdout, json_run.stdout)



    def test_csv_examples_match_json_across_formats_check_and_state(self):
        flag_sets = [
            ["--json"],
            ["--format", "csv"],
            ["--format", "csv", "--csv-safe"],
            ["--check"],
            ["--state", "tx"],
        ]
        for flags in flag_sets:
            with self.subTest(flags=flags):
                json_run = self._run(
                    str(EXAMPLES / "trips.json"),
                    "--fuel", str(EXAMPLES / "fuel.json"),
                    "--rates", str(EXAMPLES / "rates.json"),
                    "--quarter", "2026-Q3",
                    *flags,
                )
                csv_run = self._run(
                    str(EXAMPLES / "trips.csv"),
                    "--fuel", str(EXAMPLES / "fuel.csv"),
                    "--rates", str(EXAMPLES / "rates.json"),
                    "--quarter", "2026-Q3",
                    *flags,
                )
                self.assertEqual(json_run.returncode, 0, json_run.stderr)
                self.assertEqual(csv_run.returncode, 0, csv_run.stderr)
                self.assertEqual(csv_run.stdout, json_run.stdout)


if __name__ == "__main__":
    unittest.main()
