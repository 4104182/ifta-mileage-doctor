"""Display scope regressions using fictional local trips and rates only."""
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# Fictional two-letter labels and arbitrary numbers, not real jurisdictions/rates.
TRIPS = [{"state": "AA", "miles": 10}, {"state": "BB", "miles": 20}]
FUEL = [{"state": "AA", "gallons": 2}, {"state": "BB", "gallons": 4}]
RATES = {"AA": "0.123", "BB": "0.456"}


class TestStateDisplayScope(unittest.TestCase):
    def run_cli(self, *args, rates=RATES, stdin=False):
        with tempfile.TemporaryDirectory(prefix="fictional-display-") as temp:
            p = Path(temp)
            for name, records in (("trips", TRIPS), ("fuel", FUEL), ("rates", rates)):
                (p / (name + ".json")).write_text(json.dumps(records), encoding="utf-8")
            command = [sys.executable, "-B", str(ROOT / "ifta_mileage_doctor.py"),
                       "-" if stdin else str(p / "trips.json"),
                       "--fuel", str(p / "fuel.json"), "--rates", str(p / "rates.json"), *args]
            return subprocess.run(command, input=json.dumps(TRIPS).encode() if stdin else None,
                                  cwd=p, capture_output=True, check=False, timeout=10)

    def test_absent_state_text_keeps_fleet_mpg_denominator_with_zero_filtered_totals(self):
        for label in ("CC", "cc"):
            for stdin in (False, True):
                with self.subTest(label=label, stdin=stdin):
                    result = self.run_cli("--state", label, stdin=stdin)
                    self.assertEqual(result.returncode, 0)
                    self.assertEqual(result.stderr, b"")
                    lines = result.stdout.decode().splitlines()
                    self.assertIn("Fleet MPG: 5.00 (fleet-wide: 30.00 miles / 6.00 gallons)", lines)
                    self.assertIn("Total miles: 0.00", lines)
                    self.assertIn("Total fuel purchased: 0.00 gallons", lines)
                    self.assertIn("States: 0 with miles, 0 with fuel purchases", lines)

    def test_present_and_unfiltered_text_keep_existing_scope(self):
        present = self.run_cli("--state", "AA")
        full = self.run_cli()
        self.assertEqual(present.returncode, 0)
        self.assertEqual(full.returncode, 0)
        self.assertIn(b"Fleet MPG: 5.00 (fleet-wide: 30.00 miles / 6.00 gallons)", present.stdout)
        self.assertIn(b"Total miles: 10.00", present.stdout)
        self.assertIn(b"Total fuel purchased: 2.00 gallons", present.stdout)
        self.assertIn(b"Fleet MPG: 5.00 (30.00 miles / 6.00 gallons)", full.stdout)
        self.assertIn(b"Total miles: 30.00", full.stdout)
        self.assertIn(b"Total fuel purchased: 6.00 gallons", full.stdout)

    def test_json_keeps_existing_field_contract_for_all_display_scopes(self):
        full = self.run_cli("--json")
        present = self.run_cli("--state", "AA", "--json")
        absent = self.run_cli("--state", "CC", "--json")
        self.assertEqual([x.returncode for x in (full, present, absent)], [0, 0, 0])
        a, b, c = [json.loads(x.stdout) for x in (full, present, absent)]
        expected_keys = {"quarter", "total_miles", "total_gallons", "fleet_mpg",
                         "total_taxable_gallons", "total_net_gallons", "grand_total_tax",
                         "missing_rates", "unaccounted_fuel_states", "states"}
        self.assertEqual(set(a), expected_keys)
        self.assertEqual(set(b), expected_keys)
        self.assertEqual(set(c), expected_keys)
        self.assertEqual([r["fleet_mpg"] for r in (a, b, c)], ["5.00"] * 3)
        self.assertEqual((b["total_miles"], b["total_gallons"]), ("10.00", "2.00"))
        self.assertEqual((c["total_miles"], c["total_gallons"], c["states"]), ("0.00", "0.00", {}))
        self.assertEqual(set(b["states"]), {"AA"})
        self.assertEqual(set(a["states"]), {"AA", "BB"})

    def test_absent_selection_does_not_change_full_input_check_exit(self):
        # Deliberately omit a fictional code's rate to exercise the existing check status only.
        result = self.run_cli("--state", "CC", "--check", rates={"AA": "0.123"})
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"CHECK FAILED:", result.stdout)
        self.assertIn(b"Fleet MPG: 5.00 (fleet-wide: 30.00 miles / 6.00 gallons)", result.stdout)


if __name__ == "__main__":
    unittest.main()
