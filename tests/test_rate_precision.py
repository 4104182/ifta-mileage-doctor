"""IFTA publishes rates with up to four decimals; a report must not round them to cents."""

import csv
import io
import json
import subprocess
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import ifta_mileage_doctor as imd

TRIPS = '[{"state":"OK","miles":1200},{"state":"TX","miles":1200}]'
FUEL = '[{"state":"OK","gallons":170},{"state":"TX","gallons":130}]'
RATES = '{"OK":"0.1925","TX":"0.20"}'


class RatePrecision(unittest.TestCase):
    def run_cli(self, *args):
        with tempfile.TemporaryDirectory() as tmp:
            paths = []
            for name, text in (("trips", TRIPS), ("fuel", FUEL), ("rates", RATES)):
                path = Path(tmp) / f"{name}.json"
                path.write_text(text, encoding="utf-8")
                paths.append(str(path))
            proc = subprocess.run(
                [sys.executable, str(ROOT / "ifta_mileage_doctor.py"), paths[0],
                 "--fuel", paths[1], "--rates", paths[2], *args],
                capture_output=True, text=True, timeout=30)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        return proc.stdout

    def test_reported_rate_reproduces_the_reported_tax(self):
        states = json.loads(self.run_cli("--json"))["states"]
        self.assertEqual(states["OK"]["rate"], "0.1925")
        rows = {row["state"]: row for row in csv.DictReader(io.StringIO(self.run_cli("--format", "csv")))}
        self.assertEqual(rows["OK"]["rate"], "0.1925")
        for entry in (states["OK"], rows["OK"], states["TX"], rows["TX"]):
            due = (Decimal(entry["net_gallons"]) * Decimal(entry["rate"])).quantize(
                imd.CENT, rounding=imd.ROUND_HALF_UP)
            self.assertEqual(due, Decimal(entry["tax_due"]))
        self.assertIn(" 0.1925 ", self.run_cli())

    def test_rate_text(self):
        for raw, shown in (("0", "0.00"), ("0.2", "0.20"), ("0.20", "0.20"), ("1", "1.00"), ("1E+2", "100.00"),
                           ("0.3250", "0.325"), ("0.0001", "0.0001"), ("0.1234565", "0.123456"),
                           ("0.1234575", "0.123458"), ("0.9999999", "1.00"), ("1E-30", "0.00")):
            with self.subTest(rate=raw):
                self.assertEqual(imd.rate_str(Decimal(raw)), shown)


if __name__ == "__main__":
    unittest.main()
