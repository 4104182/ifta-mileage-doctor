"""Wave 273 regression tests for bool rejection, negatives, zero rates, and empty inputs."""

from decimal import Decimal
import json
import unittest

import ifta_mileage_doctor as imd


class TestWave273ParsingGuards(unittest.TestCase):
    def test_bool_values_rejected_across_all_loaders(self):
        for flag in (True, False):
            with self.subTest(loader="trips", value=flag):
                with self.assertRaisesRegex(imd.InputError, "miles must be a number"):
                    imd.load_trips(json.dumps([{"state": "TX", "miles": flag}]))
            with self.subTest(loader="fuel", value=flag):
                with self.assertRaisesRegex(imd.InputError, "gallons must be a number"):
                    imd.load_fuel(json.dumps([{"state": "TX", "gallons": flag}]))
            with self.subTest(loader="rates_dict", value=flag):
                with self.assertRaisesRegex(imd.InputError, "rate must be a number"):
                    imd.load_rates(json.dumps({"TX": flag}))
            with self.subTest(loader="rates_list", value=flag):
                with self.assertRaisesRegex(imd.InputError, "rate must be a number"):
                    imd.load_rates(json.dumps([{"state": "TX", "rate": flag}]))

    def test_negative_gallons_and_rates_rejected(self):
        with self.assertRaisesRegex(imd.InputError, "gallons must not be negative"):
            imd.load_fuel(json.dumps([{"state": "TX", "gallons": -1}]))
        with self.assertRaisesRegex(imd.InputError, "rate must not be negative"):
            imd.load_rates(json.dumps({"TX": -0.05}))
        with self.assertRaisesRegex(imd.InputError, "rate must not be negative"):
            imd.load_rates(json.dumps([{"state": "TX", "rate": "-0.01"}]))

    def test_zero_tax_rates_accepted_and_yield_zero_tax_due(self):
        rates_dict = imd.load_rates(json.dumps({"TX": 0, "OR": "0.00"}))
        rates_list = imd.load_rates(json.dumps([{"state": "TX", "rate": 0}, {"state": "OR", "rate": "0.00"}]))
        self.assertEqual(rates_dict, {"TX": Decimal("0"), "OR": Decimal("0.00")})
        self.assertEqual(rates_list, {"TX": Decimal("0"), "OR": Decimal("0.00")})
        report = imd.build_return(
            {"TX": Decimal("100"), "OR": Decimal("100")},
            {"TX": Decimal("10"), "OR": Decimal("10")},
            rates_dict,
        )
        self.assertEqual(report["states"]["TX"]["tax_due"], Decimal("0.00"))
        self.assertEqual(report["states"]["OR"]["tax_due"], Decimal("0.00"))
        self.assertIsNotNone(report["grand_total_tax"])
        self.assertEqual(report["grand_total_tax"], Decimal("0.00"))

    def test_empty_inputs_handling(self):
        for empty_text in ("", "   \n\t "):
            with self.subTest(text=empty_text):
                with self.assertRaises(imd.InputError):
                    imd.load_trips(empty_text)
                with self.assertRaises(imd.InputError):
                    imd.load_fuel(empty_text)
                with self.assertRaises(imd.InputError):
                    imd.load_rates(empty_text)
        self.assertEqual(imd.load_trips("[]"), {})
        self.assertEqual(imd.load_fuel("[]"), {})
        self.assertEqual(imd.load_rates("{}"), {})
        self.assertEqual(imd.load_rates("[]"), {})
        with self.assertRaisesRegex(imd.InputError, "total miles is 0"):
            imd.build_return({}, {"TX": Decimal("10")}, {"TX": Decimal("0.20")})
        with self.assertRaisesRegex(imd.InputError, "total fuel gallons is 0"):
            imd.build_return({"TX": Decimal("100")}, {}, {"TX": Decimal("0.20")})


if __name__ == "__main__":
    unittest.main()
