import unittest
from decimal import Decimal

import ifta_mileage_doctor as imd


class TestAuditDecimalEdgeCases(unittest.TestCase):
    def test_parse_decimal_rejects_signaling_nan(self):
        with self.assertRaises(imd.InputError):
            imd.parse_decimal(Decimal("sNaN"), "miles", "trip TX")

    def test_build_return_rejects_mpg_underflow(self):
        # Decimal division underflows to 0 for extreme finite ratios in default precision.
        with self.assertRaises(imd.InputError):
            imd.build_return(
                {"TX": Decimal("1e-999999")},
                {"TX": Decimal("1e999999")},
                {"TX": Decimal("0.20")},
            )


if __name__ == "__main__":
    unittest.main()
