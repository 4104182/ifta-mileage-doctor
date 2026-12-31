"""Synthetic JSON/CLI input integrity tests; no real journeys or rates."""
import json
import subprocess
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from ifta_mileage_doctor import InputError, csv_safe_cell, load_fuel, load_rates, load_trips, parse_state

ROOT = Path(__file__).resolve().parent.parent

# Fictional codes and arbitrary fixture numbers: never real-world rates or returns.
VALID = {
    "trips": b'[{"state":"AA","miles":10},{"state":"BB","miles":20}]',
    "fuel": b'[{"state":"AA","gallons":2},{"state":"BB","gallons":3}]',
    "rates": b'{"AA":"0.12345","BB":"0.67891"}',
}


class TestInputIntegrity(unittest.TestCase):
    def test_nonfinite_json_numbers_and_strings_rejected_in_every_input(self):
        inputs = [
            (load_trips, '[{"state":"AA","miles":%s}]'),
            (load_fuel, '[{"state":"AA","gallons":%s}]'),
            (load_rates, '{"AA":%s}'),
        ]
        for loader, template in inputs:
            for token in ("NaN", "Infinity", "-Infinity",
                          '"NaN"', '"sNaN"', '"Infinity"', '"-Infinity"'):
                with self.subTest(loader=loader.__name__, token=token):
                    with self.assertRaises(InputError):
                        loader(template % token)

    def test_duplicate_decoded_members_are_rejected_including_nested_ignored_objects(self):
        cases = [
            (load_trips, r'[{"state":"AA","miles":1,"\u006diles":2}]'),
            (load_fuel, '[{"state":"AA","gallons":1,"gallons":2}]'),
            (load_rates, r'{"AA":1,"\u0041A":2}'),
            (load_trips, '{"trips":[{"state":"AA","miles":1}],"trips":[]}'),
            (load_fuel, '[{"state":"AA","gallons":1,"note":{"x":1,"x":2}}]'),
            (load_rates, '{"rates":[{"state":"AA","rate":1,"rate":2}]}'),
        ]
        for loader, raw in cases:
            with self.subTest(loader=loader.__name__, raw=raw):
                with self.assertRaisesRegex(InputError, "duplicate JSON object member"):
                    loader(raw)

    def test_ambiguous_normalized_rate_codes_are_rejected_in_all_rate_shapes(self):
        cases = [
            '{"AA":1," aa ":2}',
            '{"AA":1,"aa":1}',
            '[{"state":"AA","rate":1},{"state":"aa","rate":2}]',
            '{"rates":[{"state":"AA","rate":1},{"state":" AA ","rate":1}]}',
            '{"rates":{"AA":1,"aa":2}}',
        ]
        for raw in cases:
            with self.subTest(raw=raw):
                with self.assertRaisesRegex(InputError, "duplicate normalized state code"):
                    load_rates(raw)

    def test_json_decimal_tokens_match_numeric_strings_without_float_rounding(self):
        tokens = ("0.1234567890123456789012345",
                  "1.0000000000000000001e-5",
                  "123456789012345678.123456")
        for token in tokens:
            expected = Decimal(token)
            with self.subTest(token=token):
                for loader, template in (
                    (load_trips, '[{"state":"AA","miles":%s}]'),
                    (load_fuel, '[{"state":"AA","gallons":%s}]'),
                    (load_rates, '{"AA":%s}'),
                ):
                    number = loader(template % token)["AA"]
                    string = loader(template % json.dumps(token))["AA"]
                    self.assertEqual(number, expected)
                    self.assertEqual(string, expected)

    def test_multiple_trip_and_fuel_entries_still_sum_but_rates_are_unique(self):
        self.assertEqual(load_trips('[{"state":"aa","miles":0.1},'
                                    '{"state":" AA ","miles":"0.2"}]'),
                         {"AA": Decimal("0.3")})
        self.assertEqual(load_fuel('{"fuel":[{"state":"AA","gallons":0.1},'
                                   '{"state":"aa","gallons":"0.2"}]}'),
                         {"AA": Decimal("0.3")})
        self.assertEqual(load_rates('{"rates":[{"state":"AA","rate":0.1},'
                                    '{"state":"bb","rate":"0.2"}]}'),
                         {"AA": Decimal("0.1"), "BB": Decimal("0.2")})


class TestCliInputIntegrity(unittest.TestCase):
    def run_cli(self, overrides=None, *, stdin_data=None, flags=("--json",)):
        data = dict(VALID)
        data.update(overrides or {})
        with tempfile.TemporaryDirectory(prefix="fictional-input-") as tmp:
            base = Path(tmp)
            for name, content in data.items():
                (base / (name + ".json")).write_bytes(content)
            command = [sys.executable, str(ROOT / "ifta_mileage_doctor.py"),
                       "-" if stdin_data is not None else str(base / "trips.json"),
                       "--fuel", str(base / "fuel.json"),
                       "--rates", str(base / "rates.json"), *flags]
            return subprocess.run(command, input=stdin_data, capture_output=True,
                                  cwd=base, check=False, timeout=10)

    def assert_bad_input(self, result, message=None):
        self.assertEqual(result.returncode, 2)
        self.assertEqual(result.stdout, b"")
        self.assertIn(b"error:", result.stderr)
        self.assertNotIn(b"Traceback", result.stderr)
        if message:
            self.assertIn(message, result.stderr)

    def test_cli_nonfinite_constants_and_strings_fail_cleanly_without_report(self):
        templates = [
            ("trips", '[{"state":"AA","miles":%s}]'),
            ("fuel", '[{"state":"AA","gallons":%s}]'),
            ("rates", '{"AA":%s,"BB":"0.1"}'),
        ]
        for role, template in templates:
            for token in ("NaN", "Infinity", "-Infinity",
                          '"NaN"', '"sNaN"', '"Infinity"', '"-Infinity"'):
                with self.subTest(role=role, token=token):
                    raw = (template % token).encode("utf-8")
                    result = self.run_cli({role: raw})
                    self.assert_bad_input(result, b"finite")

    def test_cli_ambiguous_objects_and_rates_never_generate_output(self):
        cases = [
            ("trips", b'[{"state":"AA","miles":1,"miles":2}]',
             b"duplicate JSON object member"),
            ("fuel", b'[{"state":"AA","gallons":1,"gallons":2}]',
             b"duplicate JSON object member"),
            ("rates", b'{"AA":1,"AA":2,"BB":1}', b"duplicate JSON object member"),
            ("rates", b'{"AA":1,"aa":2,"BB":1}', b"duplicate normalized state code"),
            ("rates", b'[{"state":"AA","rate":1},{"state":"aa","rate":2},'
                      b'{"state":"BB","rate":1}]', b"duplicate normalized state code"),
        ]
        for role, raw, error in cases:
            for flags in ((), ("--json",), ("--check", "--json")):
                with self.subTest(role=role, flags=flags, raw=raw):
                    self.assert_bad_input(self.run_cli({role: raw}, flags=flags), error)

    def test_cli_invalid_utf8_in_files_and_piped_trips_is_bad_input(self):
        fixtures = {
            "trips": b'[{"state":"AA","miles":1,"note":"\xff"}]',
            "fuel": b'[{"state":"AA","gallons":1,"note":"\xff"}]',
            "rates": b'{"rates":{"AA":1,"BB":1},"note":"\xff"}',
        }
        for role, raw in fixtures.items():
            with self.subTest(role=role):
                self.assert_bad_input(self.run_cli({role: raw}), b"UTF-8")
        self.assert_bad_input(self.run_cli(stdin_data=fixtures["trips"]), b"UTF-8")

    def test_cli_unrepresentable_decimal_arithmetic_is_bad_input_not_traceback(self):
        self.assert_bad_input(
            self.run_cli({"trips": b'[{"state":"AA","miles":"1e1000000"}]'}),
            b"numeric input")
        # Very large exponents can fail while constructing Decimal itself.
        self.assert_bad_input(
            self.run_cli({"trips": b'[{"state":"AA","miles":1e9999999999999999999999}]'}))

    def test_valid_fictional_file_and_stdin_inputs_still_work(self):
        a = self.run_cli()
        b = self.run_cli(stdin_data=VALID["trips"])
        self.assertEqual(a.returncode, 0)
        self.assertEqual(b.returncode, 0)
        self.assertEqual(a.stderr, b"")
        self.assertEqual(b.stderr, b"")
        self.assertEqual(a.stdout, b.stdout)
        self.assertEqual(set(json.loads(a.stdout)["states"]), {"AA", "BB"})




class BoundedReadSafetyTests(unittest.TestCase):
    def test_read_file_rejects_invalid_paths(self):
        import ifta_mileage_doctor as doctor
        for bad in (None, "bad\x00path"):
            with self.assertRaisesRegex(InputError, "invalid path"):
                doctor.read_file(bad, "trips")

    def test_read_file_rejects_oversized_and_directory(self):
        import os, tempfile, ifta_mileage_doctor as doctor
        with tempfile.TemporaryDirectory() as tmp:
            big = os.path.join(tmp, "big.json")
            with open(big, "wb") as handle:
                handle.write(b"x" * 17)
            with self.assertRaisesRegex(InputError, "exceeds 16 bytes"):
                doctor.read_file(big, "trips", max_bytes=16)
            with self.assertRaisesRegex(InputError, "regular file required"):
                doctor.read_file(tmp, "trips")

    def test_read_file_rejects_symlink(self):
        import os, tempfile, ifta_mileage_doctor as doctor
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "real.json")
            link = os.path.join(tmp, "link.json")
            with open(target, "wb") as handle:
                handle.write(b"[]")
            try:
                os.symlink(target, link)
            except (AttributeError, NotImplementedError, OSError):
                self.skipTest("symlinks unavailable")
            with self.assertRaisesRegex(InputError, "symlinks are not allowed"):
                doctor.read_file(link, "trips")

    def test_read_trips_stdin_rejects_oversized(self):
        import io, ifta_mileage_doctor as doctor
        from unittest import mock
        fake = io.TextIOWrapper(io.BytesIO(b"a" * 17), encoding="utf-8")
        with mock.patch.object(doctor.sys, "stdin", fake):
            with self.assertRaisesRegex(InputError, "exceeds 16 bytes"):
                doctor.read_trips_stdin(max_bytes=16)


if __name__ == "__main__":
    unittest.main()


class TestFormulaStateAndCsvSafety(unittest.TestCase):
    def test_formula_prefixed_state_codes_are_rejected(self):
        for bad_state in ("=TX", "+1", "-5", "@A", "\tX", "\rX", "'-12.34", "-TX"):
            with self.subTest(state=bad_state):
                with self.assertRaises(InputError):
                    parse_state(bad_state, "trip[0]")

    def test_csv_safe_cell_keeps_non_numeric_formulas_prefixed(self):
        for val in ("=SUM(1,1)", "+1.00", "-TX", "@A1", "\t1", "\r2", "-5", "-12.345"):
            with self.subTest(val=val):
                self.assertEqual(csv_safe_cell(val), "'" + val)
        self.assertEqual(csv_safe_cell("TX"), "TX")
        self.assertEqual(csv_safe_cell("12.34"), "12.34")

    def test_json_inputs_strip_single_leading_utf8_bom(self):
        bom = "\ufeff"
        self.assertEqual(
            load_trips(bom + '[{"state":"TX","miles":100}]'),
            {"TX": Decimal("100")},
        )
        self.assertEqual(
            load_fuel(bom + '[{"state":"TX","gallons":20}]'),
            {"TX": Decimal("20")},
        )
        self.assertEqual(
            load_rates(bom + '{"TX":"0.20"}'),
            {"TX": Decimal("0.20")},
        )
        # A double BOM must still fail cleanly as invalid JSON
        with self.assertRaises(InputError):
            load_rates(bom + bom + '{"TX":"0.20"}')
