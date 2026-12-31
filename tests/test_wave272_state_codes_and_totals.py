from decimal import Decimal
import json
import unittest

import ifta_mileage_doctor as imd


class TestWave272StateCodesAndTotals(unittest.TestCase):
    def test_parse_state_rejects_non_ascii_and_invalid_codes(self):
        invalid_values = [
            "ß",
            "ßx",
            "αβ",
            "éa",
            "T1",
            "TXS",
            "1",
            "  ",
            "",
            None,
            12,
        ]
        for value in invalid_values:
            with self.subTest(value=value):
                with self.assertRaises(imd.InputError):
                    imd.parse_state(value, "trip[0]")

    def test_parse_state_normalizes_ascii_case_and_whitespace(self):
        self.assertEqual(imd.parse_state(" tx ", "trip[0]"), "TX")
        self.assertEqual(imd.parse_state("\ton\n", "trip[1]"), "ON")
        self.assertEqual(imd.parse_state("Bc", "trip[2]"), "BC")
        self.assertEqual(imd.parse_state("ca", "trip[3]"), "CA")

    def test_build_return_exact_decimal_totals_across_duplicate_jurisdictions(self):
        trips = imd.load_trips(json.dumps([
            {"state": " tx ", "miles": "100.25"},
            {"state": "TX", "miles": "49.75"},
            {"state": " on ", "miles": "50.10"},
            {"state": "ON", "miles": "0.90"},
        ]))
        fuel = imd.load_fuel(json.dumps([
            {"state": "tx", "gallons": "12.345"},
            {"state": " TX ", "gallons": "7.655"},
            {"state": "on", "gallons": "10.000"},
        ]))
        rates = {
            "TX": Decimal("0.20"),
            "ON": Decimal("0.50"),
        }
        report = imd.build_return(trips, fuel, rates)
        self.assertEqual(report["total_miles"], Decimal("201.00"))
        self.assertEqual(report["total_gallons"], Decimal("30.000"))
        self.assertEqual(report["states"]["TX"]["miles"], Decimal("150.00"))
        self.assertEqual(report["states"]["TX"]["tax_paid_gallons"], Decimal("20.000"))
        self.assertEqual(report["states"]["ON"]["miles"], Decimal("51.00"))
        self.assertEqual(report["states"]["ON"]["tax_paid_gallons"], Decimal("10.000"))


if __name__ == "__main__":
    unittest.main()
