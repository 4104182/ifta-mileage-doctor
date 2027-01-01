"""Wave 266 regressions for report format branches, CLI flag conflicts, --check stdout purity, and Decimal rounding."""

from decimal import Decimal
import json
from pathlib import Path
import subprocess
import sys
import unittest

from ifta_mileage_doctor import build_return, format_text

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "ifta_mileage_doctor.py"
EXAMPLES = ROOT / "examples"


class TestWave266FormatAndRounding(unittest.TestCase):
    def _run(self, *args):
        return subprocess.run([sys.executable, str(CLI), *args], capture_output=True, text=True, timeout=30)

    def test_format_text_grand_total_branches(self):
        balanced = build_return({"TX": Decimal("100")}, {"TX": Decimal("10")}, {"TX": Decimal("0.20")})
        self.assertIn("Grand total tax due: 0.00 (no tax owed)", format_text(balanced))

        credit = build_return(
            {"TX": Decimal("100"), "OK": Decimal("100")},
            {"TX": Decimal("10"), "OK": Decimal("10")},
            {"TX": Decimal("0.20"), "OK": Decimal("0.30")},
        )
        self.assertIn("Grand total tax due: 0.00 (no tax owed)", format_text(credit))

        positive = build_return(
            {"TX": Decimal("200"), "OK": Decimal("100")},
            {"TX": Decimal("10"), "OK": Decimal("20")},
            {"TX": Decimal("0.30"), "OK": Decimal("0.10")},
        )
        self.assertIn("Grand total tax due: 2.00\n", format_text(positive))

        unknown = build_return({"TX": Decimal("100")}, {"TX": Decimal("10")}, {})
        self.assertIn("Grand total tax due: n/a (tax unknown for: TX)", format_text(unknown))

    def test_half_cent_rounding_positive_and_negative_round_half_up(self):
        res = build_return(
            {"AZ": Decimal("10"), "TX": Decimal("10")},
            {"AZ": Decimal("2"), "TX": Decimal("0")},
            {"AZ": Decimal("0.005"), "TX": Decimal("0.005")},
        )
        self.assertEqual(res["states"]["AZ"]["tax_due"], Decimal("-0.01"))
        self.assertEqual(res["states"]["TX"]["tax_due"], Decimal("0.01"))
        self.assertEqual(res["grand_total_tax"], Decimal("0.00"))

    def test_json_format_conflict_and_check_stdout_purity(self):
        trips = str(EXAMPLES / "trips.json")
        fuel = str(EXAMPLES / "fuel.json")
        rates = str(EXAMPLES / "rates.json")
        missing = str(EXAMPLES / "rates-missing.json")

        for fmt in ("text", "csv"):
            conflict = self._run(trips, "--fuel", fuel, "--rates", rates, "--json", "--format", fmt)
            self.assertEqual(conflict.returncode, 2)
            self.assertIn(f"--json conflicts with --format {fmt}", conflict.stderr)

        same = self._run(trips, "--fuel", fuel, "--rates", rates, "--json", "--format", "json")
        self.assertEqual(same.returncode, 0, same.stderr)
        self.assertEqual(json.loads(same.stdout)["fleet_mpg"], "8.00")

        # --check failure returns exit 1 without polluting JSON or CSV stdout.
        chk_json = self._run(trips, "--fuel", fuel, "--rates", missing, "--format", "json", "--check")
        self.assertEqual(chk_json.returncode, 1)
        payload = json.loads(chk_json.stdout)
        self.assertEqual(payload["missing_rates"], ["AZ"])

        chk_csv = self._run(trips, "--fuel", fuel, "--rates", missing, "--format", "csv", "--check")
        self.assertEqual(chk_csv.returncode, 1)
        self.assertNotIn("CHECK FAILED", chk_csv.stdout)
        self.assertTrue(chk_csv.stdout.startswith("state,miles,taxable_gallons,"))


if __name__ == "__main__":
    unittest.main()
