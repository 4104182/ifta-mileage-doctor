"""Security regressions for CLI file path handling and read_file() guards."""

import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from ifta_mileage_doctor import InputError, read_file

ROOT = Path(__file__).resolve().parent.parent
CLI = ROOT / "ifta_mileage_doctor.py"
EXAMPLES = ROOT / "examples"


class TestFilePathSafety(unittest.TestCase):
    def test_read_file_rejects_symlink_directory_oversize_and_invalid_utf8(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            target = base / "real.json"
            target.write_text('[{"state": "TX", "miles": 100}]', encoding="utf-8")

            link = base / "link.json"
            os.symlink(target, link)
            with self.assertRaisesRegex(InputError, "symlinks are not allowed"):
                read_file(str(link), "trips")

            with self.assertRaisesRegex(InputError, "regular file required"):
                read_file(str(base), "trips")

            with self.assertRaisesRegex(InputError, "input exceeds 8 bytes"):
                read_file(str(target), "trips", max_bytes=8)

            bad_utf8 = base / "bad.json"
            bad_utf8.write_bytes(b"\xff\xfeinvalid")
            with self.assertRaisesRegex(InputError, "expected UTF-8 text"):
                read_file(str(bad_utf8), "trips")

            # CLI returns exit code 2 for symlink input.
            proc = subprocess.run(
                [
                    sys.executable,
                    str(CLI),
                    str(link),
                    "--fuel",
                    str(EXAMPLES / "fuel.json"),
                    "--rates",
                    str(EXAMPLES / "rates.json"),
                ],
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 2)
            self.assertIn("symlinks are not allowed", proc.stderr)

    def test_cli_creates_no_temp_files_in_working_directory(self):
        with tempfile.TemporaryDirectory() as tmp:
            proc = subprocess.run(
                [
                    sys.executable,
                    str(CLI),
                    str(EXAMPLES / "trips.json"),
                    "--fuel",
                    str(EXAMPLES / "fuel.json"),
                    "--rates",
                    str(EXAMPLES / "rates.json"),
                    "--format",
                    "csv",
                ],
                cwd=tmp,
                capture_output=True,
                text=True,
                timeout=30,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertEqual(list(Path(tmp).iterdir()), [])


    def test_read_file_uses_o_cloexec_and_guards_close_on_error(self):
        src = CLI.read_text(encoding="utf-8")
        self.assertIn('getattr(os, "O_CLOEXEC", 0)', src)

        from unittest import mock

        with tempfile.TemporaryDirectory() as tmp:
            fp = Path(tmp) / "ok.json"
            fp.write_text('[{"state": "TX", "miles": 10}]', encoding="utf-8")
            real_close = os.close

            def bad_close(fd):
                try:
                    real_close(fd)
                finally:
                    raise OSError("close failed")

            with mock.patch("ifta_mileage_doctor.os.close", side_effect=bad_close):
                self.assertEqual(read_file(str(fp), "trips"), '[{"state": "TX", "miles": 10}]')

if __name__ == "__main__":
    unittest.main()
