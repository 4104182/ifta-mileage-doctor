"""ifta-mileage-doctor: build an IFTA quarterly return from trip and fuel logs.

Reads a quarterly trip log (miles by state), a fuel purchase log
(gallons by state), and a rates file (tax rate per gallon by state),
and produces an IFTA quarterly return: fleet MPG, taxable gallons
per state, net gallons after tax-paid fuel, and tax due or credit
per state, with a grand total.

Input formats (JSON, or CSV for trips/fuel):

* Trips: a list of {"state": "TX", "miles": 2400} objects, or an
  object with a "trips" list. Multiple entries for one state are
  summed. Miles may be numbers or numeric strings. A `.csv` file
  with `state,miles` columns is also accepted.
* Fuel: a list of {"state": "TX", "gallons": 280} objects, or an
  object with a "fuel" list. Multiple entries for one state are
  summed. A `.csv` file with `state,gallons` columns is also accepted.
* Rates: an object mapping state codes to rates, {"TX": 0.20}, or
  a list of {"state": "TX", "rate": 0.20} objects, or an object
  with a "rates" key holding either shape.

Rules:

* State codes are two letters, case-insensitive, normalized to
  uppercase. IFTA covers US states and Canadian provinces.
* Fleet MPG is total miles divided by total fuel gallons. Taxable
  gallons per state are state miles divided by the fleet MPG,
  rounded to two decimals. Using the unrounded MPG keeps the
  per-state taxable gallons summing to total fuel gallons.
* Net gallons per state are taxable gallons minus tax-paid gallons
  (fuel bought in that state). A negative net means a credit.
* Tax due per state is net gallons times that state's rate,
  rounded to cents with Decimal. A negative tax due is a credit.
* Money and gallons use Decimal throughout, so float errors never
  leak into a return.
* A state with miles but no rate gets no tax due (shown as n/a).
  With --check that is a failure. A state with fuel purchases but
  no miles is an unaccounted fuel state, and --check fails on it.
* Negative miles, gallons, or rates are bad input (exit 2), as are
  missing files, invalid JSON/CSV, wrong shapes, and bad state codes.
* Exit 0 is a report (or a passed check), 1 is a failed --check,
  2 is bad input. Bad input errors go to stderr.

Usage:

    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json
    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json --quarter 2026-Q3
    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json --json
    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json --format csv
    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json --format csv --csv-safe
    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json --check
    python3 ifta_mileage_doctor.py examples/trips.json --fuel examples/fuel.json --rates examples/rates.json --state TX
    cat examples/trips.json | python3 ifta_mileage_doctor.py - --fuel examples/fuel.json --rates examples/rates.json
"""

import argparse
import csv
import errno
import io
import json
import os
import stat
import sys
from decimal import Decimal, DecimalException, InvalidOperation, ROUND_HALF_UP

__version__ = "1.0.0"

CENT = Decimal("0.01")
GALLON = Decimal("0.01")
MPG_PLACES = Decimal("0.01")
MAX_INPUT_BYTES = 16 * 1024 * 1024


class InputError(ValueError):
    """Raised for any bad input that should exit 2."""


def parse_decimal(value, field, label):
    if isinstance(value, bool):
        raise InputError(f"{label}: {field} must be a number, got {value!r}")
    if isinstance(value, Decimal):
        amount = value
    elif isinstance(value, (int, float)):
        try:
            amount = Decimal(str(value))
        except InvalidOperation:
            raise InputError(f"{label}: {field} is not a valid number: {value!r}")
    elif isinstance(value, str):
        text = value.strip()
        if not text:
            raise InputError(f"{label}: {field} must not be empty")
        try:
            amount = Decimal(text)
        except InvalidOperation:
            raise InputError(f"{label}: {field} is not a valid number: {value!r}")
    else:
        raise InputError(f"{label}: {field} must be a number, got {value!r}")
    try:
        is_finite = amount.is_finite()
    except InvalidOperation:
        raise InputError(f"{label}: {field} must be finite")
    if not is_finite:
        raise InputError(f"{label}: {field} must be finite")
    return amount


def parse_state(value, label):
    if not isinstance(value, str) or not value.strip():
        raise InputError(f"{label}: state must be a two-letter code, got {value!r}")
    raw = value.strip()
    if len(raw) != 2 or not (raw.isascii() and raw.isalpha()):
        raise InputError(f"{label}: state must be a two-letter code, got {value!r}")
    return raw.upper()


def is_csv_path(path):
    return isinstance(path, str) and path.strip().lower().endswith(".csv")


def load_csv_totals(text, value_field, label):
    if text.startswith("\ufeff"):
        text = text[1:]
    if not text.strip():
        raise InputError(f"{label}s: CSV input is empty")
    # Skip leading blank lines while preserving 1-based row numbers in errors.
    offset = 0
    stream = text
    while True:
        cr = stream.find("\r")
        lf = stream.find("\n")
        if cr == -1 and lf == -1:
            break
        if cr != -1 and (lf == -1 or cr < lf):
            end = cr
            step = 2 if stream[cr:cr + 2] == "\r\n" else 1
        else:
            end = lf
            step = 1
        if stream[:end].strip():
            break
        offset += 1
        stream = stream[end + step:]
    try:
        reader = csv.reader(io.StringIO(stream, newline=""), strict=True)
        header = next(reader, None)
        if not header:
            raise InputError(f"{label}s: CSV is missing a header row")
        header_map = {}
        for idx, name in enumerate(header):
            normalized = name.strip().lower()
            if not normalized:
                continue
            if normalized in header_map:
                raise InputError(f"{label}s: duplicate CSV column {normalized!r}")
            header_map[normalized] = idx
        for required in ("state", value_field):
            if required not in header_map:
                raise InputError(f"{label}s: CSV missing required column '{required}'")
        state_idx = header_map["state"]
        value_idx = header_map[value_field]
        header_len = len(header)
        totals = {}
        for row_num, row in enumerate(reader, start=offset + 2):
            if not row:
                continue
            extra = row[header_len:]
            if extra and any(v.strip() for v in extra):
                raise InputError(
                    f"{label} row {row_num}: unexpected extra CSV column(s); "
                    "quote values containing commas"
                )
            if all(not v.strip() for v in row):
                continue
            row_label = f"{label} row {row_num}"
            raw_state = row[state_idx] if state_idx < len(row) else None
            if raw_state is None or not raw_state.strip():
                raise InputError(f"{row_label}: missing required field 'state'")
            state = parse_state(raw_state, row_label)
            row_label = f"{label} {state} (row {row_num})"
            raw_value = row[value_idx] if value_idx < len(row) else None
            if raw_value is None or not raw_value.strip():
                raise InputError(f"{row_label}: missing required field '{value_field}'")
            amount = parse_decimal(raw_value, value_field, row_label)
            if amount < 0:
                raise InputError(
                    f"{row_label}: {value_field} must not be negative: {raw_value!r}")
            totals[state] = totals.get(state, Decimal("0")) + amount
    except csv.Error as exc:
        raise InputError(f"{label}s: invalid CSV: {exc}")
    return totals


def load_trips_csv(text):
    return load_csv_totals(text, "miles", "trip")


def load_fuel_csv(text):
    return load_csv_totals(text, "gallons", "fuel purchase")


def load_json_text(text, label):
    if isinstance(text, str) and text.startswith("\ufeff"):
        text = text[1:]

    def unique_members(pairs):
        result = {}
        for name, value in pairs:
            if name in result:
                raise InputError(f"{label}: duplicate JSON object member")
            result[name] = value
        return result

    def reject_constant(_):
        raise InputError(f"{label}: non-finite JSON number")

    try:
        # Retain decimal tokens directly instead of first rounding through float.
        return json.loads(text, parse_float=Decimal, parse_constant=reject_constant,
                          object_pairs_hook=unique_members)
    except InputError:
        raise
    except json.JSONDecodeError as exc:
        raise InputError(f"{label}: invalid JSON: {exc}") from exc
    except DecimalException as exc:
        raise InputError(f"{label}: invalid JSON number") from exc
    except (ValueError, RecursionError) as exc:
        raise InputError(f"{label}: JSON exceeds supported number or nesting limits") from exc


def extract_list(data, key, label):
    if isinstance(data, list):
        return data
    if isinstance(data, dict) and key in data:
        raw_list = data[key]
        if not isinstance(raw_list, list):
            raise InputError(f"{label}: '{key}' must be a list")
        return raw_list
    raise InputError(
        f"{label}: JSON top level must be a list or an object with a '{key}' list")


def load_trips(text):
    data = load_json_text(text, "trips")
    raw_list = extract_list(data, "trips", "trips")
    totals = {}
    for index, raw in enumerate(raw_list):
        label = f"trip {index}"
        if not isinstance(raw, dict):
            raise InputError(f"{label}: each trip must be an object, got {type(raw).__name__}")
        if "state" not in raw:
            raise InputError(f"{label}: missing required field 'state'")
        state = parse_state(raw["state"], label)
        label = f"trip {state} (entry {index})"
        if "miles" not in raw:
            raise InputError(f"{label}: missing required field 'miles'")
        miles = parse_decimal(raw["miles"], "miles", label)
        if miles < 0:
            raise InputError(f"{label}: miles must not be negative: {raw['miles']!r}")
        totals[state] = totals.get(state, Decimal("0")) + miles
    return totals


def load_fuel(text):
    data = load_json_text(text, "fuel")
    raw_list = extract_list(data, "fuel", "fuel")
    totals = {}
    for index, raw in enumerate(raw_list):
        label = f"fuel purchase {index}"
        if not isinstance(raw, dict):
            raise InputError(
                f"{label}: each fuel purchase must be an object, got {type(raw).__name__}")
        if "state" not in raw:
            raise InputError(f"{label}: missing required field 'state'")
        state = parse_state(raw["state"], label)
        label = f"fuel purchase {state} (entry {index})"
        if "gallons" not in raw:
            raise InputError(f"{label}: missing required field 'gallons'")
        gallons = parse_decimal(raw["gallons"], "gallons", label)
        if gallons < 0:
            raise InputError(f"{label}: gallons must not be negative: {raw['gallons']!r}")
        totals[state] = totals.get(state, Decimal("0")) + gallons
    return totals


def load_rates(text):
    data = load_json_text(text, "rates")
    if isinstance(data, dict) and "rates" in data:
        data = data["rates"]
    rates = {}
    if isinstance(data, dict):
        items = data.items()
        for state_raw, rate_raw in items:
            state = parse_state(state_raw, "rates")
            if state in rates:
                raise InputError(f"rates: duplicate normalized state code {state}")
            rate = parse_decimal(rate_raw, "rate", f"rate {state}")
            if rate < 0:
                raise InputError(f"rate {state}: rate must not be negative: {rate_raw!r}")
            rates[state] = rate + Decimal("0")
        return rates
    if isinstance(data, list):
        for index, raw in enumerate(data):
            label = f"rate {index}"
            if not isinstance(raw, dict):
                raise InputError(f"{label}: each rate must be an object, got {type(raw).__name__}")
            if "state" not in raw:
                raise InputError(f"{label}: missing required field 'state'")
            state = parse_state(raw["state"], label)
            if state in rates:
                raise InputError(f"rates: duplicate normalized state code {state}")
            label = f"rate {state} (entry {index})"
            if "rate" not in raw:
                raise InputError(f"{label}: missing required field 'rate'")
            rate = parse_decimal(raw["rate"], "rate", label)
            if rate < 0:
                raise InputError(f"{label}: rate must not be negative: {raw['rate']!r}")
            rates[state] = rate + Decimal("0")
        return rates
    raise InputError(
        "rates: JSON top level must be an object mapping state codes to rates, "
        "a list of rate objects, or an object with a 'rates' key")


def build_return(miles_by_state, gallons_by_state, rates_by_state, quarter=None):
    total_miles = sum(miles_by_state.values(), Decimal("0"))
    total_gallons = sum(gallons_by_state.values(), Decimal("0"))
    if total_miles <= 0:
        raise InputError("cannot compute fleet MPG: total miles is 0")
    if total_gallons <= 0:
        raise InputError("cannot compute fleet MPG: total fuel gallons is 0")
    mpg_exact = total_miles / total_gallons
    if mpg_exact <= 0:
        raise InputError("cannot compute fleet MPG: ratio underflows to 0")
    mpg = mpg_exact.quantize(MPG_PLACES, rounding=ROUND_HALF_UP)
    states = {}
    grand_total = Decimal("0.00")
    grand_total_known = True
    for state in sorted(set(miles_by_state) | set(gallons_by_state)):
        miles = miles_by_state.get(state, Decimal("0"))
        tax_paid = gallons_by_state.get(state, Decimal("0"))
        taxable = (miles / mpg_exact).quantize(GALLON, rounding=ROUND_HALF_UP)
        net = taxable - tax_paid
        rate = rates_by_state.get(state)
        if rate is None and (miles > 0 or tax_paid > 0):
            tax_due = None
            grand_total_known = False
        elif rate is None:
            tax_due = Decimal("0.00")
        else:
            tax_due = (net * rate).quantize(CENT, rounding=ROUND_HALF_UP)
            if tax_due == 0:
                tax_due = Decimal("0.00")
            grand_total += tax_due
        states[state] = {
            "miles": miles,
            "taxable_gallons": taxable,
            "tax_paid_gallons": tax_paid,
            "net_gallons": net,
            "rate": rate,
            "tax_due": tax_due,
        }
    total_taxable = sum((entry["taxable_gallons"] for entry in states.values()),
                        Decimal("0.00"))
    total_net = sum((entry["net_gallons"] for entry in states.values()),
                    Decimal("0.00"))
    normalized_quarter = quarter.strip() or None if isinstance(quarter, str) else quarter
    return {
        "quarter": normalized_quarter,
        "total_miles": total_miles,
        "total_gallons": total_gallons,
        "fleet_mpg": mpg,
        "fleet_mpg_exact": mpg_exact,
        "states": states,
        "total_taxable_gallons": total_taxable,
        "total_net_gallons": total_net,
        "grand_total_tax": grand_total if grand_total_known else None,
        "missing_rates": sorted(state for state, entry in states.items()
                                if entry["rate"] is None and entry["miles"] > 0),
        "unaccounted_fuel_states": sorted(state for state, entry in states.items()
                                          if entry["miles"] <= 0 and entry["tax_paid_gallons"] > 0),
    }


def money_str(amount):
    return f"{amount:.2f}"


def gallons_str(amount):
    return f"{amount:.2f}"


def rate_str(rate):
    """At least two decimals, and all the published ones: IFTA rates have up to four."""
    whole, _, fraction = f"{rate:.6f}".partition(".")
    return f"{whole}.{fraction.rstrip('0').ljust(2, '0')}"


_CSV_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r")


def csv_safe_cell(value):
    """Prefix spreadsheet formula triggers with a single quote (mirrors index.html csvSafeCell)."""
    text = "" if value is None else str(value)
    if text.startswith(_CSV_FORMULA_PREFIXES):
        return "'" + text
    return text


def format_csv(result, safe=False):
    buf = io.StringIO()
    writer = csv.writer(buf, lineterminator="\n")
    headers = [
        "state",
        "miles",
        "taxable_gallons",
        "tax_paid_gallons",
        "net_gallons",
        "rate",
        "tax_due",
    ]
    writer.writerow([csv_safe_cell(h) for h in headers] if safe else headers)
    for state in sorted(result["states"]):
        entry = result["states"][state]
        row = [
            state,
            gallons_str(entry["miles"]),
            gallons_str(entry["taxable_gallons"]),
            gallons_str(entry["tax_paid_gallons"]),
            gallons_str(entry["net_gallons"]),
            rate_str(entry["rate"]) if entry["rate"] is not None else "",
            money_str(entry["tax_due"]) if entry["tax_due"] is not None else "",
        ]
        writer.writerow([csv_safe_cell(cell) for cell in row] if safe else row)
    return buf.getvalue()


def format_text(result):
    lines = []
    title = "IFTA quarterly return"
    if result["quarter"]:
        title += f" for {result['quarter']}"
    lines.append(title)
    lines.append("")
    if "fleet_total_miles" in result:
        lines.append(f"Fleet MPG: {money_str(result['fleet_mpg'])} (fleet-wide: "
                     f"{gallons_str(result['fleet_total_miles'])} miles / "
                     f"{gallons_str(result['fleet_total_gallons'])} gallons)")
    else:
        lines.append(f"Fleet MPG: {money_str(result['fleet_mpg'])} "
                     f"({gallons_str(result['total_miles'])} miles / "
                     f"{gallons_str(result['total_gallons'])} gallons)")
    lines.append(f"Total miles: {gallons_str(result['total_miles'])}")
    lines.append(f"Total fuel purchased: {gallons_str(result['total_gallons'])} gallons")
    lines.append("")
    lines.append(f"{'State':<6} {'Miles':>10} {'Taxable gal':>12} {'Tax-paid gal':>13} "
                 f"{'Net gal':>10} {'Rate':>6} {'Tax due':>10}")
    for state in sorted(result["states"]):
        entry = result["states"][state]
        rate = rate_str(entry["rate"]) if entry["rate"] is not None else "n/a"
        tax = money_str(entry["tax_due"]) if entry["tax_due"] is not None else "n/a"
        lines.append(f"{state:<6} {gallons_str(entry['miles']):>10} "
                     f"{gallons_str(entry['taxable_gallons']):>12} "
                     f"{gallons_str(entry['tax_paid_gallons']):>13} "
                     f"{gallons_str(entry['net_gallons']):>10} {rate:>6} {tax:>10}")
    lines.append(f"{'Total':<6} {gallons_str(result['total_miles']):>10} "
                 f"{gallons_str(result['total_taxable_gallons']):>12} "
                 f"{gallons_str(result['total_gallons']):>13} "
                 f"{gallons_str(result['total_net_gallons']):>10} {'':>6} "
                 f"{money_str(result['grand_total_tax']) if result['grand_total_tax'] is not None else 'n/a':>10}")
    lines.append("")
    if result["grand_total_tax"] is None:
        unknown = ", ".join(state for state, entry in sorted(result["states"].items())
                            if entry["tax_due"] is None)
        lines.append("Grand total tax due: n/a (tax unknown for: " + unknown + ")")
    elif result["grand_total_tax"] < 0:
        lines.append(f"Grand total tax due: {money_str(result['grand_total_tax'])} "
                     f"(a credit of {money_str(-result['grand_total_tax'])})")
    elif result["grand_total_tax"] == 0:
        lines.append("Grand total tax due: 0.00 (no tax owed)")
    else:
        lines.append(f"Grand total tax due: {money_str(result['grand_total_tax'])}")
    miles_states = sum(1 for entry in result["states"].values() if entry["miles"] > 0)
    fuel_states = sum(1 for entry in result["states"].values()
                      if entry["tax_paid_gallons"] > 0)
    lines.append(f"States: {miles_states} with miles, {fuel_states} with fuel purchases")
    return "\n".join(lines) + "\n"


def return_to_json(result):
    return {
        "quarter": result["quarter"],
        "total_miles": gallons_str(result["total_miles"]),
        "total_gallons": gallons_str(result["total_gallons"]),
        "fleet_mpg": money_str(result["fleet_mpg"]),
        "total_taxable_gallons": gallons_str(result["total_taxable_gallons"]),
        "total_net_gallons": gallons_str(result["total_net_gallons"]),
        "grand_total_tax": (money_str(result["grand_total_tax"])
                            if result["grand_total_tax"] is not None else None),
        "missing_rates": result["missing_rates"],
        "unaccounted_fuel_states": result["unaccounted_fuel_states"],
        "states": {
            state: {
                "miles": gallons_str(entry["miles"]),
                "taxable_gallons": gallons_str(entry["taxable_gallons"]),
                "tax_paid_gallons": gallons_str(entry["tax_paid_gallons"]),
                "net_gallons": gallons_str(entry["net_gallons"]),
                "rate": rate_str(entry["rate"]) if entry["rate"] is not None else None,
                "tax_due": (money_str(entry["tax_due"])
                            if entry["tax_due"] is not None else None),
            }
            for state, entry in sorted(result["states"].items())
        },
    }


def check_reasons(result):
    reasons = []
    if result["missing_rates"]:
        reasons.append("missing rate for state(s) with miles: "
                       + ", ".join(result["missing_rates"]))
    if result["unaccounted_fuel_states"]:
        reasons.append("fuel purchased in state(s) with no miles: "
                       + ", ".join(result["unaccounted_fuel_states"]))
    return reasons


def read_file(path, label, max_bytes=MAX_INPUT_BYTES):
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_NOCTTY", 0)
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_CLOEXEC", 0)
    )
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        if exc.errno == errno.ELOOP:
            raise InputError(f"cannot read {label} file {path}: symlinks are not allowed") from exc
        raise InputError(f"cannot read {label} file {path}: {exc.strerror or exc}") from exc
    except (TypeError, ValueError) as exc:
        raise InputError(f"cannot read {label} file: invalid path") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise InputError(f"cannot read {label} file {path}: regular file required")
        if st.st_size > max_bytes:
            raise InputError(f"cannot read {label} file {path}: input exceeds {max_bytes} bytes")
        with os.fdopen(fd, "rb", closefd=False) as handle:
            raw = handle.read(max_bytes + 1)
    except OSError as exc:
        raise InputError(f"cannot read {label} file {path}: {exc.strerror or exc}") from exc
    finally:
        try:
            os.close(fd)
        except OSError:
            pass
    if len(raw) > max_bytes:
        raise InputError(f"cannot read {label} file {path}: input exceeds {max_bytes} bytes")
    try:
        return raw.decode("utf-8")
    except UnicodeError as exc:
        raise InputError(f"cannot read {label} file {path}: expected UTF-8 text") from exc


def read_trips_stdin(max_bytes=MAX_INPUT_BYTES):
    # Use strict UTF-8 even when the ambient stdin text decoder is permissive.
    try:
        stream = sys.stdin
        if hasattr(stream, "buffer"):
            raw = stream.buffer.read(max_bytes + 1)
            if len(raw) > max_bytes:
                raise InputError(f"cannot read trips stdin: input exceeds {max_bytes} bytes")
            return raw.decode("utf-8")
        text = stream.read(max_bytes + 1)
        if len(text.encode("utf-8")) > max_bytes:
            raise InputError(f"cannot read trips stdin: input exceeds {max_bytes} bytes")
        return text
    except UnicodeError as exc:
        raise InputError("cannot read trips stdin: expected UTF-8 text") from exc
    except OSError as exc:
        raise InputError(f"cannot read trips stdin: {exc.strerror or exc}") from exc


def parse_args(argv):
    parser = argparse.ArgumentParser(
        prog="ifta-mileage-doctor",
        description="Build an IFTA quarterly return from trip, fuel, and rates files.",
    )
    parser.add_argument("input", nargs="?", default=None,
                        help="Trips JSON or CSV file path, or '-' / omitted for stdin (JSON)")
    parser.add_argument("--fuel", required=True,
                        help="Fuel purchases JSON or CSV file path (gallons by state)")
    parser.add_argument("--rates", required=True,
                        help="Rates JSON file path (tax rate per gallon by state)")
    parser.add_argument("--quarter", default=None,
                        help="Quarter label for the return, for example 2026-Q3")
    parser.add_argument("--json", action="store_true", help="Emit JSON instead of text")
    parser.add_argument("--format", choices=["text", "json", "csv"], default=None,
                        help="Output format: text (default), json, or csv")
    parser.add_argument("--csv-safe", action="store_true",
                        help="With --format csv, prefix formula triggers (including negative "
                             "numbers) with a single quote to match browser CSV exports")
    parser.add_argument("--check", action="store_true",
                        help="Exit 1 on a missing rate for a state with miles, "
                             "or on fuel purchased in a state with no miles")
    parser.add_argument("--state", default=None,
                        help="Only show this state in the report (two-letter code)")
    args = parser.parse_args(argv)
    if args.json and args.format is not None and args.format != "json":
        parser.error("--json conflicts with --format " + args.format)
    args.format = "json" if args.json else (args.format or "text")
    if args.csv_safe and args.format != "csv":
        parser.error("--csv-safe requires --format csv")
    if args.state is not None:
        try:
            args.state = parse_state(args.state, "--state")
        except InputError as exc:
            parser.error(str(exc))
    return args


def main(argv=None):
    args = parse_args(argv)
    try:
        if args.input is None or args.input == "-":
            trips_text = read_trips_stdin()
            miles_by_state = load_trips(trips_text)
        else:
            trips_text = read_file(args.input, "trips")
            miles_by_state = (load_trips_csv(trips_text)
                              if is_csv_path(args.input) else load_trips(trips_text))
        fuel_text = read_file(args.fuel, "fuel")
        rates_text = read_file(args.rates, "rates")
        gallons_by_state = (load_fuel_csv(fuel_text)
                            if is_csv_path(args.fuel) else load_fuel(fuel_text))
        rates_by_state = load_rates(rates_text)
        result = build_return(miles_by_state, gallons_by_state, rates_by_state,
                              quarter=args.quarter)
    except InputError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2
    except DecimalException:
        print("error: numeric input exceeds supported arithmetic limits", file=sys.stderr)
        return 2
    display = result
    if args.state is not None:
        if args.state not in result["states"]:
            display = dict(result)
            display["fleet_total_miles"] = result["total_miles"]
            display["fleet_total_gallons"] = result["total_gallons"]
            display["states"] = {}
            display["total_miles"] = Decimal("0.00")
            display["total_gallons"] = Decimal("0.00")
            display["total_taxable_gallons"] = Decimal("0.00")
            display["total_net_gallons"] = Decimal("0.00")
            display["grand_total_tax"] = Decimal("0.00")
            display["missing_rates"] = []
            display["unaccounted_fuel_states"] = []
        else:
            entry = result["states"][args.state]
            display = dict(result)
            display["states"] = {args.state: entry}
            display["fleet_total_miles"] = result["total_miles"]
            display["fleet_total_gallons"] = result["total_gallons"]
            display["total_miles"] = entry["miles"]
            display["total_gallons"] = entry["tax_paid_gallons"]
            display["total_taxable_gallons"] = entry["taxable_gallons"]
            display["total_net_gallons"] = entry["net_gallons"]
            display["grand_total_tax"] = entry["tax_due"]
            display["missing_rates"] = ([args.state] if entry["rate"] is None
                                        and entry["miles"] > 0 else [])
            display["unaccounted_fuel_states"] = (
                [args.state] if entry["miles"] <= 0 and entry["tax_paid_gallons"] > 0 else [])
    if args.format == "json":
        print(json.dumps(return_to_json(display), indent=2, allow_nan=False))
    elif args.format == "csv":
        print(format_csv(display, safe=args.csv_safe), end="")
    else:
        print(format_text(display), end="")
    if args.check:
        reasons = check_reasons(result)
        if reasons:
            if args.format == "text":
                print("CHECK FAILED: " + "; ".join(reasons))
            return 1
        if args.format == "text":
            print("CHECK PASSED: all states with miles have rates, "
                  "no fuel in states with no miles")
    return 0


if __name__ == "__main__":
    sys.exit(main())
