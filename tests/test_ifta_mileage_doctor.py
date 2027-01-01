"""Tests for ifta_mileage_doctor. Runnable with unittest or pytest."""

import csv
import io
import json
import subprocess
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from ifta_mileage_doctor import (
    InputError,
    build_return,
    check_reasons,
    csv_safe_cell,
    format_csv,
    is_csv_path,
    load_fuel,
    load_fuel_csv,
    load_rates,
    load_trips,
    load_trips_csv,
    main,
)

ROOT = Path(__file__).resolve().parent.parent


def sample_return():
    trips = json.loads((ROOT / "examples" / "trips.json").read_text())
    fuel = json.loads((ROOT / "examples" / "fuel.json").read_text())
    rates = json.loads((ROOT / "examples" / "rates.json").read_text())
    return build_return(load_trips(json.dumps(trips)),
                        load_fuel(json.dumps(fuel)),
                        load_rates(json.dumps(rates)),
                        quarter="2026-Q3")


class TestSampleReturn(unittest.TestCase):
    def test_fleet_mpg_and_totals(self):
        result = sample_return()
        self.assertEqual(result["fleet_mpg"], Decimal("8.00"))
        self.assertEqual(result["total_miles"], Decimal("4800"))
        self.assertEqual(result["total_gallons"], Decimal("600"))
        self.assertEqual(result["total_taxable_gallons"], Decimal("600.00"))
        self.assertEqual(result["total_net_gallons"], Decimal("0.00"))

    def test_taxable_gallons_per_state(self):
        result = sample_return()
        taxable = {s: e["taxable_gallons"] for s, e in result["states"].items()}
        self.assertEqual(taxable, {
            "AZ": Decimal("75.00"),
            "NM": Decimal("75.00"),
            "OK": Decimal("150.00"),
            "TX": Decimal("300.00"),
        })

    def test_net_gallons_per_state(self):
        result = sample_return()
        net = {s: e["net_gallons"] for s, e in result["states"].items()}
        self.assertEqual(net, {
            "AZ": Decimal("-15.00"),
            "NM": Decimal("15.00"),
            "OK": Decimal("-20.00"),
            "TX": Decimal("20.00"),
        })

    def test_tax_due_per_state(self):
        result = sample_return()
        tax = {s: e["tax_due"] for s, e in result["states"].items()}
        self.assertEqual(tax, {
            "AZ": Decimal("-3.90"),
            "NM": Decimal("3.15"),
            "OK": Decimal("-3.80"),
            "TX": Decimal("4.00"),
        })

    def test_grand_total_is_credit(self):
        result = sample_return()
        self.assertEqual(result["grand_total_tax"], Decimal("-0.55"))
        self.assertEqual(result["missing_rates"], [])
        self.assertEqual(result["unaccounted_fuel_states"], [])


class TestMpgMath(unittest.TestCase):
    def test_non_exact_mpg_uses_unrounded_mpg(self):
        result = build_return(
            load_trips(json.dumps([{"state": "TX", "miles": 2400},
                                   {"state": "OK", "miles": 1200},
                                   {"state": "NM", "miles": 600},
                                   {"state": "AZ", "miles": 800}])),
            load_fuel(json.dumps([{"state": "TX", "gallons": 300},
                                  {"state": "OK", "gallons": 150},
                                  {"state": "NM", "gallons": 50},
                                  {"state": "AZ", "gallons": 100}])),
            load_rates(json.dumps({"TX": "0.20", "OK": "0.19",
                                   "NM": "0.21", "AZ": "0.26"})))
        self.assertEqual(result["fleet_mpg"], Decimal("8.33"))
        self.assertEqual(result["states"]["TX"]["taxable_gallons"], Decimal("288.00"))
        self.assertEqual(result["total_taxable_gallons"], Decimal("600.00"))

    def test_decimal_cents_math(self):
        result = build_return(
            load_trips(json.dumps([{"state": "TX", "miles": "0.10"},
                                   {"state": "OK", "miles": "0.20"}])),
            load_fuel(json.dumps([{"state": "TX", "gallons": "0.30"}])),
            load_rates(json.dumps({"TX": "0.20", "OK": "0.20"})))
        self.assertEqual(result["total_miles"], Decimal("0.30"))

    def test_duplicate_state_entries_are_summed(self):
        result = build_return(
            load_trips(json.dumps([{"state": "TX", "miles": 1000},
                                   {"state": "TX", "miles": 500}])),
            load_fuel(json.dumps([{"state": "TX", "gallons": 100},
                                  {"state": "tx", "gallons": 50}])),
            load_rates(json.dumps({"TX": "0.20"})))
        self.assertEqual(result["states"]["TX"]["miles"], Decimal("1500"))
        self.assertEqual(result["states"]["TX"]["tax_paid_gallons"], Decimal("150"))

    def test_lowercase_state_codes_normalized(self):
        result = build_return(
            load_trips(json.dumps([{"state": "tx", "miles": 800}])),
            load_fuel(json.dumps([{"state": "tx", "gallons": 100}])),
            load_rates(json.dumps({"tx": "0.20"})))
        self.assertIn("TX", result["states"])
        self.assertEqual(result["states"]["TX"]["tax_due"], Decimal("0.00"))

    def test_object_wrappers(self):
        result = build_return(
            load_trips(json.dumps({"trips": [{"state": "TX", "miles": 800}]})),
            load_fuel(json.dumps({"fuel": [{"state": "TX", "gallons": 100}]})),
            load_rates(json.dumps({"rates": [{"state": "TX", "rate": "0.20"}]})))
        self.assertEqual(result["fleet_mpg"], Decimal("8.00"))

    def test_rates_list_form(self):
        rates = load_rates(json.dumps([{"state": "TX", "rate": 0.2}]))
        self.assertEqual(rates, {"TX": Decimal("0.2")})


class TestCheckLogic(unittest.TestCase):
    def test_missing_rate_is_check_failure(self):
        rates = json.loads((ROOT / "examples" / "rates-missing.json").read_text())
        trips = json.loads((ROOT / "examples" / "trips.json").read_text())
        fuel = json.loads((ROOT / "examples" / "fuel.json").read_text())
        result = build_return(load_trips(json.dumps(trips)),
                              load_fuel(json.dumps(fuel)),
                              load_rates(json.dumps(rates)))
        self.assertEqual(result["missing_rates"], ["AZ"])
        self.assertIsNone(result["states"]["AZ"]["tax_due"])
        self.assertIsNone(result["grand_total_tax"])
        reasons = check_reasons(result)
        self.assertEqual(len(reasons), 1)
        self.assertIn("AZ", reasons[0])

    def test_unaccounted_fuel_state_is_check_failure(self):
        trips = json.loads((ROOT / "examples" / "trips.json").read_text())
        fuel = json.loads((ROOT / "examples" / "fuel-unaccounted.json").read_text())
        rates = json.loads((ROOT / "examples" / "rates.json").read_text())
        rates["WY"] = "0.24"
        result = build_return(load_trips(json.dumps(trips)),
                              load_fuel(json.dumps(fuel)),
                              load_rates(json.dumps(rates)))
        self.assertEqual(result["unaccounted_fuel_states"], ["WY"])
        self.assertEqual(result["states"]["WY"]["net_gallons"], Decimal("-40.00"))
        reasons = check_reasons(result)
        self.assertEqual(len(reasons), 1)
        self.assertIn("WY", reasons[0])

    def test_unaccounted_fuel_state_without_rate_has_no_tax_due(self):
        trips = json.loads((ROOT / "examples" / "trips.json").read_text())
        fuel = json.loads((ROOT / "examples" / "fuel-unaccounted.json").read_text())
        rates = json.loads((ROOT / "examples" / "rates.json").read_text())
        result = build_return(load_trips(json.dumps(trips)),
                              load_fuel(json.dumps(fuel)),
                              load_rates(json.dumps(rates)))
        self.assertIsNone(result["states"]["WY"]["tax_due"])
        self.assertIsNone(result["grand_total_tax"])

    def test_clean_return_has_no_check_reasons(self):
        self.assertEqual(check_reasons(sample_return()), [])


class TestValidation(unittest.TestCase):
    def test_negative_miles_rejected(self):
        with self.assertRaises(InputError):
            load_trips(json.dumps([{"state": "TX", "miles": -50}]))

    def test_negative_gallons_rejected(self):
        with self.assertRaises(InputError):
            load_fuel(json.dumps([{"state": "TX", "gallons": "-1"}]))

    def test_negative_rate_rejected(self):
        with self.assertRaises(InputError):
            load_rates(json.dumps({"TX": -0.2}))

    def test_bad_state_code_rejected(self):
        with self.assertRaises(InputError):
            load_trips(json.dumps([{"state": "TEXAS", "miles": 100}]))

    def test_missing_miles_field(self):
        with self.assertRaises(InputError):
            load_trips(json.dumps([{"state": "TX"}]))

    def test_missing_gallons_field(self):
        with self.assertRaises(InputError):
            load_fuel(json.dumps([{"state": "TX"}]))

    def test_invalid_json(self):
        with self.assertRaises(InputError):
            load_trips("{not json")

    def test_wrong_top_level(self):
        with self.assertRaises(InputError):
            load_trips(json.dumps({"nope": []}))

    def test_zero_total_miles_rejected(self):
        with self.assertRaises(InputError):
            build_return({}, {"TX": Decimal("100")}, {"TX": Decimal("0.20")})

    def test_zero_total_gallons_rejected(self):
        with self.assertRaises(InputError):
            build_return({"TX": Decimal("100")}, {}, {"TX": Decimal("0.20")})


class TestCsvSupport(unittest.TestCase):
    def test_is_csv_path(self):
        self.assertTrue(is_csv_path("trips.csv"))
        self.assertTrue(is_csv_path("data/FUEL.CSV"))
        self.assertFalse(is_csv_path("trips.json"))
        self.assertFalse(is_csv_path("-"))
        self.assertFalse(is_csv_path(None))

    def test_load_trips_csv_sums_and_normalizes(self):
        text = " State , Miles \ntx,1000.25\nTX,1399.75\n\nOK,1200\n"
        self.assertEqual(load_trips_csv(text), {
            "TX": Decimal("2400.00"),
            "OK": Decimal("1200"),
        })

    def test_load_fuel_csv_sums_and_normalizes(self):
        text = "state,gallons\naz,40\nAZ,50\nNM,60\n"
        self.assertEqual(load_fuel_csv(text), {
            "AZ": Decimal("90"),
            "NM": Decimal("60"),
        })

    def test_csv_validation_errors(self):
        for bad in [
            "",
            "state,distance\nTX,100\n",
            "state,miles\nTX,-10\n",
            "state,miles\nTEXAS,100\n",
            "state,miles\nTX,\n",
            "state,state,miles\nTX,TX,100\n",
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(InputError):
                    load_trips_csv(bad)

    def test_load_csv_strips_utf8_bom(self):
        self.assertEqual(load_trips_csv("\ufeffstate,miles\nTX,125.5\n"), {
            "TX": Decimal("125.5"),
        })
        self.assertEqual(load_fuel_csv("\ufeffstate,gallons\nTX,25\n"), {
            "TX": Decimal("25"),
        })

    def test_load_csv_rejects_unterminated_quotes_strictly(self):
        for bad in ('state,miles\n"TX,100\n', 'state,miles\nTX,"100\n'):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(InputError, r"invalid CSV: unexpected end of data"):
                    load_trips_csv(bad)

    def test_load_csv_handles_cr_only_line_endings_and_blank_lines(self):
        cr_csv = "state,miles\rTX,100\rOK,50\r"
        self.assertEqual(
            load_trips_csv(cr_csv),
            {"TX": Decimal("100"), "OK": Decimal("50")},
        )
        # Leading blank CR lines preserve 1-based row numbers in errors.
        with self.assertRaisesRegex(InputError, r"row 4"):
            load_trips_csv("\r\rstate,miles\rTX,-1\r")
        # Mixed CRLF/CR leading blank lines preserve row numbers too.
        with self.assertRaisesRegex(InputError, r"row 4"):
            load_trips_csv("\r\n\rstate,miles\rTX,-1\r")

    def test_load_csv_skips_leading_blank_lines(self):
        text = "\n  \nstate,miles\nTX,100\nOK,200\n"
        self.assertEqual(load_trips_csv(text), {
            "TX": Decimal("100"),
            "OK": Decimal("200"),
        })
        with self.assertRaises(InputError) as ctx:
            load_trips_csv("\n\nstate,miles\nTX,-5\n")
        self.assertIn("row 4", str(ctx.exception))

    def test_load_csv_rejects_unheadered_overflow_columns(self):
        for bad in [
            "state,miles\nTX,1,000\n",
            "state,miles\nTX,100,extra\n",
        ]:
            with self.subTest(bad=bad):
                with self.assertRaises(InputError) as ctx:
                    load_trips_csv(bad)
                self.assertIn("extra CSV column", str(ctx.exception))
        # Trailing empty delimiter without extra data remains accepted.
        self.assertEqual(load_trips_csv("state,miles\nTX,100,\n"), {
            "TX": Decimal("100"),
        })

    def test_load_csv_ignores_multiple_trailing_empty_header_columns(self):
        self.assertEqual(load_trips_csv("state,miles,,\nTX,100,,\n"), {
            "TX": Decimal("100"),
        })
        self.assertEqual(load_fuel_csv("state,gallons,, \nTX,10,, \n"), {
            "TX": Decimal("10"),
        })

    def test_load_csv_allows_extra_named_columns(self):
        text = "date,driver,state,miles\n2026-07-01,Alice,TX,250\n"
        self.assertEqual(load_trips_csv(text), {"TX": Decimal("250")})

    def test_format_csv_output(self):
        output = format_csv(sample_return())
        rows = list(csv.DictReader(io.StringIO(output)))
        self.assertEqual([row["state"] for row in rows], ["AZ", "NM", "OK", "TX"])
        by_state = {row["state"]: row for row in rows}
        self.assertEqual(by_state["TX"]["taxable_gallons"], "300.00")
        self.assertEqual(by_state["TX"]["tax_due"], "4.00")
        self.assertEqual(by_state["AZ"]["net_gallons"], "-15.00")
        self.assertEqual(by_state["AZ"]["tax_due"], "-3.90")

    def test_csv_safe_cell_neutralizes_formula_prefixes(self):
        for prefix in ("=", "+", "-", "@", "\t", "\r"):
            with self.subTest(prefix=prefix):
                self.assertEqual(csv_safe_cell(prefix + "cmd"), "'" + prefix + "cmd")
        self.assertEqual(csv_safe_cell("plain"), "plain")
        self.assertEqual(csv_safe_cell(None), "")

    def test_format_csv_safe_prefixes_negative_values(self):
        output = format_csv(sample_return(), safe=True)
        rows = {r["state"]: r for r in csv.DictReader(io.StringIO(output))}
        self.assertEqual(rows["AZ"]["net_gallons"], "'-15.00")
        self.assertEqual(rows["AZ"]["tax_due"], "'-3.90")
        self.assertEqual(rows["OK"]["net_gallons"], "'-20.00")
        self.assertEqual(rows["OK"]["tax_due"], "'-3.80")
        self.assertEqual(rows["TX"]["net_gallons"], "20.00")
        self.assertEqual(rows["TX"]["tax_due"], "4.00")

    def test_format_csv_missing_rate_is_empty(self):
        rates = json.loads((ROOT / "examples" / "rates-missing.json").read_text())
        trips = json.loads((ROOT / "examples" / "trips.json").read_text())
        fuel = json.loads((ROOT / "examples" / "fuel.json").read_text())
        result = build_return(load_trips(json.dumps(trips)),
                              load_fuel(json.dumps(fuel)),
                              load_rates(json.dumps(rates)))
        rows = {r["state"]: r for r in csv.DictReader(io.StringIO(format_csv(result)))}
        self.assertEqual(rows["AZ"]["rate"], "")
        self.assertEqual(rows["AZ"]["tax_due"], "")


class TestCli(unittest.TestCase):
    def run_cli(self, *args, stdin_data=None):
        cmd = [sys.executable, "ifta_mileage_doctor.py", *args]
        return subprocess.run(cmd, cwd=ROOT, input=stdin_data, text=True,
                              capture_output=True, check=False, timeout=30)

    def base_args(self):
        return ["examples/trips.json", "--fuel", "examples/fuel.json",
                "--rates", "examples/rates.json"]

    def test_text_output_contains_totals(self):
        result = self.run_cli(*self.base_args(), "--quarter", "2026-Q3")
        self.assertEqual(result.returncode, 0)
        self.assertIn("Fleet MPG: 8.00", result.stdout)
        self.assertIn("Grand total tax due: -0.55", result.stdout)
        self.assertIn("TX", result.stdout)
        self.assertIn("2026-Q3", result.stdout)

    def test_json_output_shape(self):
        result = self.run_cli(*self.base_args(), "--quarter", "2026-Q3", "--json")
        self.assertEqual(result.returncode, 0)
        data = json.loads(result.stdout)
        self.assertEqual(data["fleet_mpg"], "8.00")
        self.assertEqual(data["grand_total_tax"], "-0.55")
        self.assertEqual(data["states"]["TX"]["tax_due"], "4.00")
        self.assertEqual(data["states"]["AZ"]["net_gallons"], "-15.00")

    def test_format_csv_cli_with_csv_inputs(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips_path = Path(tmp) / "trips.csv"
            fuel_path = Path(tmp) / "fuel.csv"
            trips_path.write_text("state,miles\nTX,2400\nOK,1200\nNM,600\nAZ,600\n",
                                  encoding="utf-8")
            fuel_path.write_text("state,gallons\nTX,280\nOK,170\nNM,60\nAZ,90\n",
                                 encoding="utf-8")
            result = self.run_cli(str(trips_path), "--fuel", str(fuel_path),
                                  "--rates", "examples/rates.json", "--format", "csv")
        self.assertEqual(result.returncode, 0)
        rows = list(csv.DictReader(io.StringIO(result.stdout)))
        self.assertEqual(len(rows), 4)
        self.assertEqual({r["state"]: r["tax_due"] for r in rows}, {
            "AZ": "-3.90",
            "NM": "3.15",
            "OK": "-3.80",
            "TX": "4.00",
        })

    def test_format_csv_safe_cli_matches_spreadsheet_safe_output(self):
        result = self.run_cli(*self.base_args(), "--format", "csv", "--csv-safe")
        self.assertEqual(result.returncode, 0)
        rows = {r["state"]: r for r in csv.DictReader(io.StringIO(result.stdout))}
        self.assertEqual(rows["AZ"]["net_gallons"], "'-15.00")
        self.assertEqual(rows["AZ"]["tax_due"], "'-3.90")
        self.assertEqual(rows["TX"]["tax_due"], "4.00")

    def test_csv_safe_without_csv_format_exits_2(self):
        for extra in ([], ["--json"], ["--format", "text"]):
            with self.subTest(extra=extra):
                result = self.run_cli(*self.base_args(), *extra, "--csv-safe")
                self.assertEqual(result.returncode, 2)
                self.assertIn("--csv-safe requires --format csv", result.stderr)

    def test_format_csv_check_keeps_stdout_clean(self):
        result = self.run_cli("examples/trips.json", "--fuel", "examples/fuel.json",
                              "--rates", "examples/rates-missing.json",
                              "--format", "csv", "--check")
        self.assertEqual(result.returncode, 1)
        self.assertNotIn("CHECK FAILED", result.stdout)
        rows = list(csv.DictReader(io.StringIO(result.stdout)))
        self.assertEqual(len(rows), 4)

    def test_cli_csv_bom_and_overflow_exit_codes(self):
        with tempfile.TemporaryDirectory() as tmp:
            trips_bom = Path(tmp) / "trips-bom.csv"
            fuel_bom = Path(tmp) / "fuel-bom.csv"
            trips_bom.write_text("\ufeffstate,miles\nTX,800\n", encoding="utf-8")
            fuel_bom.write_text("\ufeffstate,gallons\nTX,100\n", encoding="utf-8")
            ok = self.run_cli(str(trips_bom), "--fuel", str(fuel_bom),
                              "--rates", "examples/rates.json", "--format", "csv")
            self.assertEqual(ok.returncode, 0)
            rows = list(csv.DictReader(io.StringIO(ok.stdout)))
            self.assertEqual(rows[0]["miles"], "800.00")

            trips_bad = Path(tmp) / "trips-bad.csv"
            trips_bad.write_text("state,miles\nTX,1,000\n", encoding="utf-8")
            bad = self.run_cli(str(trips_bad), "--fuel", str(fuel_bom),
                               "--rates", "examples/rates.json")
            self.assertEqual(bad.returncode, 2)
            self.assertIn("extra CSV column", bad.stderr)

    def test_json_and_conflicting_format_exits_2(self):
        result = self.run_cli(*self.base_args(), "--json", "--format", "csv")
        self.assertEqual(result.returncode, 2)

    def test_check_passes_on_clean_sample(self):
        result = self.run_cli(*self.base_args(), "--check")
        self.assertEqual(result.returncode, 0)
        self.assertIn("CHECK PASSED", result.stdout)

    def test_check_fails_on_missing_rate(self):
        result = self.run_cli("examples/trips.json", "--fuel", "examples/fuel.json",
                              "--rates", "examples/rates-missing.json", "--check")
        self.assertEqual(result.returncode, 1)
        self.assertIn("CHECK FAILED", result.stdout)
        self.assertIn("AZ", result.stdout)

    def test_check_fails_on_unaccounted_fuel(self):
        result = self.run_cli("examples/trips.json", "--fuel",
                              "examples/fuel-unaccounted.json",
                              "--rates", "examples/rates.json", "--check")
        self.assertEqual(result.returncode, 1)
        self.assertIn("CHECK FAILED", result.stdout)
        self.assertIn("WY", result.stdout)

    def test_state_filter(self):
        result = self.run_cli(*self.base_args(), "--state", "TX")
        self.assertEqual(result.returncode, 0)
        self.assertIn("TX", result.stdout)
        self.assertNotIn("OK", result.stdout)
        self.assertIn("4.00", result.stdout)
        self.assertIn("Fleet MPG: 8.00 (fleet-wide: 4800.00 miles / 600.00 gallons)",
                      result.stdout)

    def test_stdin_trips(self):
        trips = (ROOT / "examples" / "trips.json").read_text()
        result = self.run_cli("-", "--fuel", "examples/fuel.json",
                              "--rates", "examples/rates.json", stdin_data=trips)
        self.assertEqual(result.returncode, 0)
        self.assertIn("Fleet MPG: 8.00", result.stdout)

    def test_module_run(self):
        result = subprocess.run(
            [sys.executable, "-m", "ifta_mileage_doctor", *self.base_args()],
            cwd=ROOT, text=True, capture_output=True, check=False, timeout=30)
        self.assertEqual(result.returncode, 0)
        self.assertIn("Fleet MPG: 8.00", result.stdout)

    def test_invalid_file_exits_2(self):
        result = self.run_cli("examples/invalid.json", "--fuel", "examples/fuel.json",
                              "--rates", "examples/rates.json")
        self.assertEqual(result.returncode, 2)
        self.assertIn("error:", result.stderr)

    def test_missing_file_exits_2(self):
        result = self.run_cli("examples/nope.json", "--fuel", "examples/fuel.json",
                              "--rates", "examples/rates.json")
        self.assertEqual(result.returncode, 2)
        self.assertIn("error:", result.stderr)

    def test_missing_rates_flag_exits_2(self):
        result = self.run_cli("examples/trips.json", "--fuel", "examples/fuel.json")
        self.assertEqual(result.returncode, 2)

    def test_bad_state_filter_exits_2(self):
        result = self.run_cli(*self.base_args(), "--state", "TEXAS")
        self.assertEqual(result.returncode, 2)


if __name__ == "__main__":
    unittest.main()


class CsvBlankLineRowNumberTests(unittest.TestCase):
    def test_interior_blank_line_preserves_row_number_in_error(self):
        with self.assertRaisesRegex(InputError, r"trip TX \(row 3\)"):
            load_trips_csv("state,miles\n\nTX,bad\n")


class NegativeZeroRateNormalizationTests(unittest.TestCase):
    def test_load_rates_normalizes_negative_zero_in_dict_and_list(self):
        dict_rates = load_rates('{"TX": -0.0, "OK": "-0.00"}')
        self.assertEqual(f"{dict_rates['TX']:.2f}", "0.00")
        self.assertEqual(f"{dict_rates['OK']:.2f}", "0.00")
        list_rates = load_rates('[{"state": "TX", "rate": -0.0}, {"state": "OK", "rate": "-0"}]')
        self.assertEqual(f"{list_rates['TX']:.2f}", "0.00")
        self.assertEqual(f"{list_rates['OK']:.2f}", "0.00")


class NegativeZeroTaxDueNormalizationTests(unittest.TestCase):
    def test_build_return_normalizes_negative_zero_tax_due(self):
        trips = {"TX": Decimal("100"), "OK": Decimal("100")}
        fuel = {"TX": Decimal("10"), "OK": Decimal("30")}
        rates = {"TX": Decimal("0.20"), "OK": Decimal("0.00")}
        result = build_return(trips, fuel, rates)
        self.assertEqual(f"{result['states']['OK']['tax_due']:.2f}", "0.00")
        from ifta_mileage_doctor import format_csv, return_to_json
        self.assertEqual(return_to_json(result)["states"]["OK"]["tax_due"], "0.00")
        self.assertIn("OK,100.00,20.00,30.00,'-10.00,0.00,0.00", format_csv(result, safe=True))


class BlankQuarterNormalizationTests(unittest.TestCase):
    def test_build_return_normalizes_blank_quarter_to_none(self):
        trips = {"TX": Decimal("100")}
        fuel = {"TX": Decimal("10")}
        rates = {"TX": Decimal("0.20")}
        from ifta_mileage_doctor import format_text
        for blank in (None, "", "   "):
            res = build_return(trips, fuel, rates, quarter=blank)
            self.assertIsNone(res["quarter"])
            self.assertEqual(format_text(res).splitlines()[0], "IFTA quarterly return")
        trimmed = build_return(trips, fuel, rates, quarter="  2026-Q3  ")
        self.assertEqual(trimmed["quarter"], "2026-Q3")
