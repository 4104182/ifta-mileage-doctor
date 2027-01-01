"""Wave 267 regressions for missing-file I/O errors, JSON output contract, and duplicate JSON members."""

from decimal import Decimal
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from ifta_mileage_doctor import InputError, build_return, load_fuel, load_rates, load_trips, return_to_json

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "ifta_mileage_doctor.py"
EXAMPLES = ROOT / "examples"


class TestWave267IoAndJsonContract(unittest.TestCase):
    def _run(self, *args):
        return subprocess.run([sys.executable, str(CLI), *args], capture_output=True, text=True, timeout=30)

    def test_missing_file_errors_for_all_three_inputs_exit_2(self):
        trips = str(EXAMPLES / "trips.json")
        fuel = str(EXAMPLES / "fuel.json")
        rates = str(EXAMPLES / "rates.json")

        with tempfile.TemporaryDirectory() as tmp:
            missing = str(Path(tmp) / "does-not-exist.json")
            cases = [
                ((missing, "--fuel", fuel, "--rates", rates), "cannot read trips file"),
                ((trips, "--fuel", missing, "--rates", rates), "cannot read fuel file"),
                ((trips, "--fuel", fuel, "--rates", missing), "cannot read rates file"),
            ]
            for args, expected in cases:
                proc = self._run(*args)
                self.assertEqual(proc.returncode, 2)
                self.assertIn(expected, proc.stderr)

    def test_return_to_json_exact_key_contract_and_null_missing_rate(self):
        res = build_return(
            {"TX": Decimal("200"), "AZ": Decimal("100")},
            {"TX": Decimal("20"), "AZ": Decimal("10")},
            {"TX": Decimal("0.20")},
            quarter="2026-Q4",
        )
        data = return_to_json(res)
        self.assertEqual(
            list(data.keys()),
            [
                "quarter",
                "total_miles",
                "total_gallons",
                "fleet_mpg",
                "total_taxable_gallons",
                "total_net_gallons",
                "grand_total_tax",
                "missing_rates",
                "unaccounted_fuel_states",
                "states",
            ],
        )
        self.assertEqual(list(data["states"].keys()), ["AZ", "TX"])
        self.assertIsNone(data["grand_total_tax"])
        self.assertEqual(data["missing_rates"], ["AZ"])
        self.assertIsNone(data["states"]["AZ"]["rate"])
        self.assertIsNone(data["states"]["AZ"]["tax_due"])
        for state_obj in data["states"].values():
            self.assertEqual(
                list(state_obj.keys()),
                ["miles", "taxable_gallons", "tax_paid_gallons", "net_gallons", "rate", "tax_due"],
            )

    def test_wrapped_json_duplicates_sum_and_duplicate_object_members_rejected(self):
        trips = load_trips('{"trips": [{"state": "tx", "miles": 100}, {"state": "TX", "miles": "25.5"}]}')
        fuel = load_fuel('{"fuel": [{"state": "tx", "gallons": 10}, {"state": "TX", "gallons": "2.5"}]}')
        self.assertEqual(trips, {"TX": Decimal("125.5")})
        self.assertEqual(fuel, {"TX": Decimal("12.5")})

        with self.assertRaisesRegex(InputError, "duplicate JSON object member"):
            load_rates('{"TX": 0.20, "TX": 0.25}')

        with tempfile.TemporaryDirectory() as tmp:
            bad_rates = Path(tmp) / "dup_rates.json"
            bad_rates.write_text('{"TX": 0.20, "TX": 0.25}', encoding="utf-8")
            proc = self._run(
                str(EXAMPLES / "trips.json"),
                "--fuel",
                str(EXAMPLES / "fuel.json"),
                "--rates",
                str(bad_rates),
            )
            self.assertEqual(proc.returncode, 2)
            self.assertIn("duplicate JSON object member", proc.stderr)


if __name__ == "__main__":
    unittest.main()
