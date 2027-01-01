"use strict";
const { readFileSync, mkdtempSync, writeFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { execFileSync } = require("node:child_process");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const repoRoot = join(__dirname, "..");
const html = readFileSync(process.env.IFTA_HTML || join(repoRoot, "index.html"), "utf8");
const scripts = [...html.matchAll(/<script(?![^>]*type=["']application\/ld\+json["'])(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
assert.equal(scripts.length, 2);

function loadCore() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(scripts[0], context, { filename: "index.html#core" });
  return context.window;
}

function runCli(tripsCsv, fuelCsv, ratesJson, extraArgs = []) {
  const dir = mkdtempSync(join(tmpdir(), "ifta-csv-parity-"));
  try {
    const tripsPath = join(dir, "trips.csv");
    const fuelPath = join(dir, "fuel.csv");
    const ratesPath = join(dir, "rates.json");
    writeFileSync(tripsPath, tripsCsv, "utf8");
    writeFileSync(fuelPath, fuelCsv, "utf8");
    writeFileSync(ratesPath, ratesJson, "utf8");
    return execFileSync(
      process.env.PYTHON || "python3",
      [join(repoRoot, "ifta_mileage_doctor.py"), tripsPath, "--fuel", fuelPath, "--rates", ratesPath, ...extraArgs],
      { encoding: "utf8" }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("file input accepts CSV alongside JSON", () => {
  assert.match(html, /<input[^>]*id="file"[^>]*accept="[^"]*\.csv[^"]*"/);
  assert.match(html, /<input[^>]*id="file"[^>]*accept="[^"]*\.json[^"]*"/);
});

test("CSV trips and fuel match Python CLI byte-for-byte in text and JSON", () => {
  const core = loadCore();
  const trips = "date,driver,state,miles\n2026-07-01,\"Smith, John\",tx,1200\n2026-07-02,Doe,TX,1200\n2026-07-03,Doe,ok,600\n";
  const fuel = "state,gallons\nTX,300\nOK,200\n";
  const rates = '{"TX": 0.20, "OK": 0.19}';

  const cliText = runCli(trips, fuel, rates, ["--quarter", "2026-Q3"]);
  const browserText = core.runTool(trips, { fuelText: fuel, ratesText: rates, quarter: "2026-Q3" });
  assert.equal(browserText, cliText);

  const cliJson = runCli(trips, fuel, rates, ["--quarter", "2026-Q3", "--json"]);
  const browserJson = core.runTool(trips, { fuelText: fuel, ratesText: rates, quarter: "2026-Q3", json: true });
  assert.equal(browserJson, cliJson);
});

test("strips UTF-8 BOM, skips leading/interior blank lines, and allows trailing empty delimiters", () => {
  const core = loadCore();
  const trips = "\uFEFF\n\nstate,miles,\r\nTX,100,\r\n\r\nOK,100,\r\n";
  const fuel = "\uFEFFstate,gallons\nTX,20\nOK,20\n";
  const rates = '{"TX": 0.20, "OK": 0.19}';
  const csv = core.runToolCsv(trips, { fuelText: fuel, ratesText: rates });
  const lines = csv.trimEnd().split("\n");
  assert.deepEqual(lines, [
    "state,miles,taxable_gallons,tax_paid_gallons,net_gallons,rate,tax_due",
    "OK,100.00,20.00,20.00,0.00,0.19,0.00",
    "TX,100.00,20.00,20.00,0.00,0.20,0.00",
  ]);
});

test("rejects unquoted overflow columns and reports accurate row numbers after leading blanks", () => {
  const core = loadCore();
  const rates = '{"TX": 0.20}';
  const fuel = "state,gallons\nTX,10\n";
  assert.equal(
    core.runTool("state,miles\nTX,1,000\n", { fuelText: fuel, ratesText: rates }),
    "error: trip row 2: unexpected extra CSV column(s); quote values containing commas\n"
  );
  assert.equal(
    core.runTool("\n\nstate,miles\nTX,-5\n", { fuelText: fuel, ratesText: rates }),
    "error: trip TX (row 4): miles must not be negative: '-5'\n"
  );
});

test("rejects duplicate headers, missing required columns, and unterminated quotes", () => {
  const core = loadCore();
  const rates = '{"TX": 0.20}';
  const fuel = "state,gallons\nTX,10\n";
  assert.match(
    core.runTool("state,miles,MILES\nTX,10,20\n", { fuelText: fuel, ratesText: rates }),
    /^error: trips: duplicate CSV column 'miles'\n$/
  );
  assert.match(
    core.runTool("state,distance\nTX,10\n", { fuelText: fuel, ratesText: rates }),
    /^error: trips: CSV missing required column 'miles'\n$/
  );
  assert.match(
    core.runTool('state,miles\n"TX,10\n', { fuelText: fuel, ratesText: rates }),
    /^error: trips: invalid CSV: unterminated quoted field\n$/
  );
});

test("supports mixed JSON trips with CSV fuel and vice versa", () => {
  const core = loadCore();
  const rates = '{"AA": 0.10, "BB": 0.20}';
  const jsonTrips = '[{"state":"AA","miles":100},{"state":"BB","miles":100}]';
  const csvFuel = "state,gallons\nAA,10\nBB,10\n";
  const out = JSON.parse(core.runTool(jsonTrips, { fuelText: csvFuel, ratesText: rates, json: true }));
  assert.equal(out.fleet_mpg, "10.00");
  assert.equal(out.total_miles, "200.00");
  assert.equal(out.total_gallons, "20.00");

  const csvTrips = "state,miles\nAA,100\nBB,100\n";
  const jsonFuel = '[{"state":"AA","gallons":10},{"state":"BB","gallons":10}]';
  const out2 = JSON.parse(core.runTool(csvTrips, { fuelText: jsonFuel, ratesText: rates, json: true }));
  assert.deepEqual(out2, out);
});

test("ignores multiple trailing empty CSV header columns", () => {
  const core = loadCore();
  const rates = '{"TX": 0.20}';
  const trips = "state,miles,,\nTX,100,,\n";
  const fuel = "state,gallons,, \nTX,10,, \n";
  const browserJson = core.runTool(trips, { fuelText: fuel, ratesText: rates, json: true });
  const cliJson = runCli(trips, fuel, rates, ["--json"]);
  assert.equal(browserJson, cliJson);
  const out = JSON.parse(browserJson);
  assert.equal(out.fleet_mpg, "10.00");
  assert.equal(out.total_miles, "100.00");
  assert.equal(out.total_gallons, "10.00");
});

function runCliError(tripsText, fuelText, ratesText, { tripsExt = ".csv", fuelExt = ".csv", ratesExt = ".json" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ifta-err-parity-"));
  try {
    const tripsPath = join(dir, `trips${tripsExt}`);
    const fuelPath = join(dir, `fuel${fuelExt}`);
    const ratesPath = join(dir, `rates${ratesExt}`);
    writeFileSync(tripsPath, tripsText, "utf8");
    writeFileSync(fuelPath, fuelText, "utf8");
    writeFileSync(ratesPath, ratesText, "utf8");
    try {
      execFileSync(
        process.env.PYTHON || "python3",
        [join(repoRoot, "ifta_mileage_doctor.py"), tripsPath, "--fuel", fuelPath, "--rates", ratesPath],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      );
      assert.fail("Expected Python CLI to exit with code 2");
    } catch (err) {
      return { status: err.status, stderr: err.stderr };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("malformed non-CSV JSON without leading [ or { reports clear format error", () => {
  const core = loadCore();
  const validTrips = '[{"state":"TX","miles":100}]';
  const validFuel = '[{"state":"TX","gallons":10}]';
  const validRates = '{"TX": 0.20}';

  assert.match(
    core.runTool("not json at all", { fuelText: validFuel, ratesText: validRates }),
    /^error: trips: invalid JSON: .+ \(expected JSON starting with '\[' or '\{', or CSV with 'state,miles' header\)\n$/
  );
  assert.match(
    core.runTool(validTrips, { fuelText: "not json at all", ratesText: validRates }),
    /^error: fuel: invalid JSON: .+ \(expected JSON starting with '\[' or '\{', or CSV with 'state,gallons' header\)\n$/
  );
  assert.match(
    core.runTool(validTrips, { fuelText: validFuel, ratesText: "not json at all" }),
    /^error: rates: invalid JSON: .+ \(expected JSON starting with '\[' or '\{'\)\n$/
  );
});

test("CSV and JSON scalar error cases match Python CLI byte-for-byte", () => {
  const core = loadCore();
  const validFuelCsv = "state,gallons\nTX,10\n";
  const validTripsCsv = "state,miles\nTX,100\n";
  const validRates = '{"TX": 0.20}';

  const csvCases = [
    ["extra unquoted column", "state,miles\nTX,1,000\n", validFuelCsv, ".csv", ".csv"],
    ["negative miles after leading blanks", "\n\nstate,miles\nTX,-5\n", validFuelCsv, ".csv", ".csv"],
    ["duplicate header", "state,miles,MILES\nTX,10,20\n", validFuelCsv, ".csv", ".csv"],
    ["missing required column", "state,distance\nTX,10\n", validFuelCsv, ".csv", ".csv"],
    ["missing state in row", "state,miles\n,10\n", validFuelCsv, ".csv", ".csv"],
    ["invalid state code", "state,miles\nTEX,10\n", validFuelCsv, ".csv", ".csv"],
    ["missing miles in row", "state,miles\nTX,\n", validFuelCsv, ".csv", ".csv"],
    ["negative fuel gallons", validTripsCsv, "state,gallons\nTX,-2\n", ".csv", ".csv"],
    ["single-column state header missing miles", "state\nTX\n", validFuelCsv, ".csv", ".csv"],
    ["JSON scalar number top-level", "123", validFuelCsv, ".json", ".csv"],
    ["JSON scalar null top-level", "null", validFuelCsv, ".json", ".csv"],
    ["JSON scalar bool top-level", "true", validFuelCsv, ".json", ".csv"],
    ["JSON scalar string top-level", '"hello"', validFuelCsv, ".json", ".csv"],
  ];

  for (const [name, trips, fuel, tripsExt, fuelExt] of csvCases) {
    const cli = runCliError(trips, fuel, validRates, { tripsExt, fuelExt });
    assert.equal(cli.status, 2, `${name}: expected CLI exit 2`);
    const browser = core.runTool(trips, { fuelText: fuel, ratesText: validRates });
    assert.equal(browser, cli.stderr, `${name}: browser vs CLI error mismatch`);
  }

  // Both reject unterminated quotes strictly at parse time.
  const unterminatedTrips = 'state,miles\n"TX,10\n';
  const cliUnterminated = runCliError(unterminatedTrips, validFuelCsv, validRates);
  assert.equal(cliUnterminated.status, 2);
  assert.match(cliUnterminated.stderr, /^error: trips: invalid CSV: unexpected end of data/);
  assert.equal(
    core.runTool(unterminatedTrips, { fuelText: validFuelCsv, ratesText: validRates }),
    "error: trips: invalid CSV: unterminated quoted field\n"
  );
});

test("single-column CSV header is recognized with any supported line ending", () => {
  const core = loadCore();
  for (const newline of ["\n", "\r\n", "\r"]) {
    for (const [header, missing] of [["state", "miles"], [" Miles ", "state"]]) {
      assert.equal(core.runTool(header + newline + "placeholder" + newline, {}),
        "error: trips: CSV missing required column '" + missing + "'\n");
    }
  }
});

test("counts CR, LF and CRLF blank lines before CSV headers", () => {
  const core = loadCore();
  for (const [prefix, row] of [
    ["\r", 3], ["\r\r", 4], ["\uFEFF \r", 3], [" \r\t\r\n\n \r", 6],
    ["\n\n", 4], ["\r\n\r\n", 4],
  ]) {
    assert.equal(core.runTool(prefix + "state,miles\rA,B,extra\r", {}),
      "error: trip row " + row + ": unexpected extra CSV column(s); quote values containing commas\n");
  }
});

test("rejects trailing characters after closing CSV quote matching CLI", () => {
  const core = loadCore();
  const fuel = '[{"state":"TX","gallons":10}]';
  const rates = '{"TX":0.2}';
  for (const trips of [
    'state,miles\n"TX" ,100\n',
    'state,miles\n"TX"extra,100\n',
  ]) {
    const out = core.runTool(trips, { fuelText: fuel, ratesText: rates });
    assert.equal(out, "error: trips: invalid CSV: ',' expected after '\"'\n");
  }
});

test("loadCsvTotals preserves embedded BOM to match Python str.strip()", () => {
  const core = loadCore();
  const validFuel = "state,gallons\nTX,10\n";
  const validRates = '{"TX": 0.20}';

  const bomCases = [
    ["double-BOM header", "\uFEFF\uFEFFstate,miles\nTX,100\n"],
    ["BOM-only leading line", "\uFEFF\uFEFF\nstate,miles\nTX,100\n"],
    ["BOM-only extra column", "state,miles\nTX,100,\uFEFF\n"],
    ["BOM-only state cell", "state,miles\n\uFEFF,100\n"],
    ["BOM-only miles cell", "state,miles\nTX,\uFEFF\n"],
  ];
  for (const [name, trips] of bomCases) {
    const cli = runCliError(trips, validFuel, validRates, { tripsExt: ".csv", fuelExt: ".csv" });
    assert.equal(cli.status, 2, `${name}: expected CLI exit 2`);
    const browser = core.runTool(trips, { fuelText: validFuel, ratesText: validRates });
    assert.equal(browser, cli.stderr, `${name}: browser vs CLI error mismatch`);
  }
});
