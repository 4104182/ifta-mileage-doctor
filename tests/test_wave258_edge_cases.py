"""Wave 258 edge-case regressions for duplicates, zero/negative miles, fuel CSV, and csv-safe."""

from decimal import Decimal
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from ifta_mileage_doctor import (
    InputError,
    build_return,
    csv_safe_cell,
    load_fuel_csv,
    load_rates,
    load_trips,
    load_trips_csv,
)

CLI = Path(__file__).resolve().parent.parent / "ifta_mileage_doctor.py"


class TestWave258EdgeCases(unittest.TestCase):
    def _run_cli(self, *args):
        return subprocess.run(
            [sys.executable, str(CLI), *args],
            capture_output=True,
            text=True,
            timeout=30,
        )

    def test_duplicate_states_sum_and_duplicate_csv_columns_rejected(self):
        # Mixed-case duplicate state rows sum cleanly across trips and fuel CSVs.
        trips = load_trips_csv("state,miles\ntx,100\n TX ,50.5\n")
        fuel = load_fuel_csv("date,state,gallons\n2026-07-01,tx,10\n2026-07-02,TX,15\n")
        self.assertEqual(trips, {"TX": Decimal("150.5")})
        self.assertEqual(fuel, {"TX": Decimal("25")})

        # Duplicate date header in CSV is rejected explicitly.
        with self.assertRaisesRegex(InputError, "duplicate CSV column 'date'"):
            load_fuel_csv("date,date,state,gallons\n2026-07-01,2026-07-02,TX,10\n")

        # Duplicate normalized state code in rates JSON is rejected.
        with self.assertRaisesRegex(InputError, "duplicate normalized state code TX"):
            load_rates('{"tx": 0.20, "TX": 0.25}')

    def test_zero_and_negative_miles_handling(self):
        # Negative miles rejected in both JSON and CSV.
        with self.assertRaisesRegex(InputError, "miles must not be negative"):
            load_trips('[{"state": "TX", "miles": -1}]')
        with self.assertRaisesRegex(InputError, "miles must not be negative"):
            load_trips_csv("state,miles\nTX,-0.01\n")

        # Total miles == 0 rejected.
        with self.assertRaisesRegex(InputError, "total miles is 0"):
            build_return({"TX": Decimal("0")}, {"TX": Decimal("10")}, {"TX": Decimal("0.20")})

        # Zero-mile state with fuel is allowed in math but flagged as unaccounted fuel.
        res = build_return(
            {"TX": Decimal("400"), "WY": Decimal("0")},
            {"TX": Decimal("40"), "WY": Decimal("10")},
            {"TX": Decimal("0.20"), "WY": Decimal("0.24")},
        )
        self.assertEqual(res["unaccounted_fuel_states"], ["WY"])
        self.assertEqual(res["states"]["WY"]["taxable_gallons"], Decimal("0.00"))
        self.assertEqual(res["states"]["WY"]["net_gallons"], Decimal("-10.00"))

    def test_fuel_csv_bad_delimiters_and_quotes(self):
        # Semicolon delimiter fails missing required column check.
        with self.assertRaisesRegex(InputError, "missing required column 'state'"):
            load_fuel_csv("state;gallons\nTX;100\n")

        # Unterminated quote raises invalid CSV error.
        with self.assertRaisesRegex(InputError, "invalid CSV"):
            load_fuel_csv('state,gallons\nTX,"100\n')

        # Unquoted extra comma/column raises unexpected extra column error.
        with self.assertRaisesRegex(InputError, "unexpected extra CSV column"):
            load_fuel_csv("state,gallons\nTX,100,extra\n")

        # Properly quoted valid CSV values succeed.
        self.assertEqual(
            load_fuel_csv('state,gallons\n"tx","12.25"\n"TX","7.75"\n'),
            {"TX": Decimal("20.00")},
        )

    def test_csv_safe_formula_injection_triggers_and_cli_contract(self):
        for payload in (
            "=cmd|'/C calc'!A0",
            "+1+1",
            "-2.00",
            "@SUM(A1:A2)",
            "\tformula",
            "\rformula",
        ):
            self.assertEqual(csv_safe_cell(payload), "'" + payload)
        self.assertEqual(csv_safe_cell("TX"), "TX")
        self.assertEqual(csv_safe_cell("12.34"), "12.34")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            trips_p = root / "trips.json"
            fuel_p = root / "fuel.csv"
            rates_p = root / "rates.json"
            trips_p.write_text(json.dumps([{"state": "TX", "miles": 100}]), encoding="utf-8")
            fuel_p.write_text("state,gallons\nTX,20\n", encoding="utf-8")
            rates_p.write_text(json.dumps({"TX": 0.25}), encoding="utf-8")

            raw = self._run_cli(str(trips_p), "--fuel", str(fuel_p), "--rates", str(rates_p), "--format", "csv")
            safe = self._run_cli(
                str(trips_p), "--fuel", str(fuel_p), "--rates", str(rates_p), "--format", "csv", "--csv-safe"
            )
            bad = self._run_cli(
                str(trips_p), "--fuel", str(fuel_p), "--rates", str(rates_p), "--csv-safe"
            )
            self.assertEqual(raw.returncode, 0, raw.stderr)
            self.assertEqual(safe.returncode, 0, safe.stderr)
            self.assertEqual(bad.returncode, 2)
            # Zero net on single state: verify negative case too using 2 states
            trips_p.write_text(
                json.dumps([{"state": "TX", "miles": 100}, {"state": "OK", "miles": 100}]),
                encoding="utf-8",
            )
            fuel_p.write_text("state,gallons\nTX,15\nOK,5\n", encoding="utf-8")
            rates_p.write_text(json.dumps({"TX": 0.20, "OK": 0.20}), encoding="utf-8")

            raw2 = self._run_cli(str(trips_p), "--fuel", str(fuel_p), "--rates", str(rates_p), "--format", "csv")
            safe2 = self._run_cli(
                str(trips_p), "--fuel", str(fuel_p), "--rates", str(rates_p), "--format", "csv", "--csv-safe"
            )
            self.assertEqual(raw2.returncode, 0, raw2.stderr)
            self.assertEqual(safe2.returncode, 0, safe2.stderr)
            self.assertIn(",-5.00,", raw2.stdout)
            self.assertIn(",-1.00\n", raw2.stdout)
            self.assertIn(",'-5.00,", safe2.stdout)
            self.assertIn(",'-1.00\n", safe2.stdout)


if __name__ == "__main__":
    unittest.main()
