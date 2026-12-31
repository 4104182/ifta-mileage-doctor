"""Wave 265 regressions for CSV BOM, trailing blanks, CRLF, scientific notation, and non-finite inputs."""

from decimal import Decimal
import unittest

from ifta_mileage_doctor import InputError, load_fuel, load_fuel_csv, load_rates, load_trips, load_trips_csv


class TestWave265CsvAndNumbers(unittest.TestCase):
    def test_single_bom_crlf_and_trailing_blank_lines(self):
        trips_csv = "\ufeffstate,miles\r\nTX,100\r\nOK,50\r\n   \r\n\t\r\n\r\n"
        fuel_csv = "\ufeffstate,gallons\r\nTX,10\r\nOK,5\r\n  \n\n"
        self.assertEqual(load_trips_csv(trips_csv), {"TX": Decimal("100"), "OK": Decimal("50")})
        self.assertEqual(load_fuel_csv(fuel_csv), {"TX": Decimal("10"), "OK": Decimal("5")})

    def test_double_bom_rejected_in_csv(self):
        with self.assertRaisesRegex(InputError, "missing required column 'state'"):
            load_trips_csv("\ufeff\ufeffstate,miles\r\nTX,100\r\n")

    def test_scientific_notation_accepted_and_nonfinite_rejected_in_csv_and_json(self):
        self.assertEqual(load_trips_csv("state,miles\nTX,1e3\nOK,2.5E2\n"), {"TX": Decimal("1000"), "OK": Decimal("250")})
        self.assertEqual(load_fuel('[{"state": "TX", "gallons": 1e2}]'), {"TX": Decimal("100")})
        self.assertEqual(load_rates('{"TX": "2e-1"}'), {"TX": Decimal("0.2")})

        for bad in ("NaN", "Infinity", "-Infinity"):
            with self.assertRaisesRegex(InputError, "must be finite"):
                load_trips_csv(f"state,miles\nTX,{bad}\n")
            with self.assertRaisesRegex(InputError, "must be finite"):
                load_fuel_csv(f"state,gallons\nTX,{bad}\n")
            with self.assertRaisesRegex(InputError, "non-finite JSON number"):
                load_trips(f'[{{"state": "TX", "miles": {bad}}}]')
            with self.assertRaisesRegex(InputError, "non-finite JSON number"):
                load_rates(f'{{"TX": {bad}}}')


if __name__ == "__main__":
    unittest.main()
