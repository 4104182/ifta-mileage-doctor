"use strict";
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { test } = require("node:test");
const vm = require("node:vm");

const ROOT = path.resolve(__dirname, "..");
const HTML_PATH = path.join(ROOT, "index.html");
const CLI_PATH = path.join(ROOT, "ifta_mileage_doctor.py");

// Fictional two-letter labels and arbitrary numbers, not real jurisdictions/rates.
const TRIPS = [{ state: "AA", miles: 10 }, { state: "BB", miles: 20 }];
const FUEL = [{ state: "AA", gallons: 2 }, { state: "BB", gallons: 4 }];
const RATES = { AA: "0.123", BB: "0.456" };

function loadRunTool() {
  const html = fs.readFileSync(HTML_PATH, "utf8");
  const match = html.match(/<script id="core">([\s\S]*?)<\/script>/);
  assert.ok(match, "Could not locate <script id=\"core\"> in index.html");
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(match[1], context, { filename: "index.html#core" });
  assert.equal(typeof context.window.runTool, "function", "window.runTool must be a function");
  return context.window.runTool;
}

function runCli(args, rates = RATES) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fictional-browser-parity-"));
  try {
    const tripsPath = path.join(dir, "trips.json");
    const fuelPath = path.join(dir, "fuel.json");
    const ratesPath = path.join(dir, "rates.json");
    fs.writeFileSync(tripsPath, JSON.stringify(TRIPS), "utf8");
    fs.writeFileSync(fuelPath, JSON.stringify(FUEL), "utf8");
    fs.writeFileSync(ratesPath, JSON.stringify(rates), "utf8");
    try {
      const stdout = execFileSync(
        process.env.PYTHON || "python3",
        ["-B", CLI_PATH, tripsPath, "--fuel", fuelPath, "--rates", ratesPath, ...args],
        { cwd: dir, encoding: "utf8", timeout: 10000 }
      );
      return { status: 0, stdout };
    } catch (err) {
      return { status: err.status, stdout: String(err.stdout || "") };
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const runTool = loadRunTool();

test("absent state text keeps fleet-wide MPG denominator with zero filtered totals", () => {
  for (const label of ["CC", "cc"]) {
    const out = runTool(JSON.stringify(TRIPS), {
      fuelText: JSON.stringify(FUEL),
      ratesText: JSON.stringify(RATES),
      state: label,
    });
    const lines = out.trimEnd().split("\n");
    assert.ok(
      lines.includes("Fleet MPG: 5.00 (fleet-wide: 30.00 miles / 6.00 gallons)"),
      `Expected fleet-wide MPG denominator for --state ${label}, got:\n${out}`
    );
    assert.ok(lines.includes("Total miles: 0.00"));
    assert.ok(lines.includes("Total fuel purchased: 0.00 gallons"));
    assert.ok(lines.includes("States: 0 with miles, 0 with fuel purchases"));
  }
});

test("present and unfiltered text match CLI byte-for-byte", () => {
  const cases = [
    { name: "unfiltered", state: "", cliArgs: [] },
    { name: "present AA", state: "AA", cliArgs: ["--state", "AA"] },
  ];
  for (const c of cases) {
    const browserOut = runTool(JSON.stringify(TRIPS), {
      fuelText: JSON.stringify(FUEL),
      ratesText: JSON.stringify(RATES),
      state: c.state,
    });
    const cli = runCli(c.cliArgs);
    assert.equal(cli.status, 0, `${c.name}: CLI exit code`);
    assert.equal(browserOut, cli.stdout, `${c.name}: browser/CLI text mismatch`);
  }
});

test("JSON output keeps existing 10-key contract across unfiltered, present, and absent scopes", () => {
  const expectedKeys = [
    "fleet_mpg",
    "grand_total_tax",
    "missing_rates",
    "quarter",
    "states",
    "total_gallons",
    "total_miles",
    "total_net_gallons",
    "total_taxable_gallons",
    "unaccounted_fuel_states",
  ];
  const fullOut = runTool(JSON.stringify(TRIPS), {
    fuelText: JSON.stringify(FUEL),
    ratesText: JSON.stringify(RATES),
    json: true,
  });
  const presentOut = runTool(JSON.stringify(TRIPS), {
    fuelText: JSON.stringify(FUEL),
    ratesText: JSON.stringify(RATES),
    state: "AA",
    json: true,
  });
  const absentOut = runTool(JSON.stringify(TRIPS), {
    fuelText: JSON.stringify(FUEL),
    ratesText: JSON.stringify(RATES),
    state: "CC",
    json: true,
  });
  for (const [name, text] of [["full", fullOut], ["present", presentOut], ["absent", absentOut]]) {
    const parsed = JSON.parse(text);
    assert.deepEqual(Object.keys(parsed).sort(), expectedKeys, `${name}: JSON keys mismatch`);
    assert.equal(parsed.fleet_mpg, "5.00", `${name}: fleet_mpg`);
  }
  const absent = JSON.parse(absentOut);
  assert.equal(absent.total_miles, "0.00");
  assert.equal(absent.total_gallons, "0.00");
  assert.deepEqual(absent.states, {});
});

test("absent state with --check and missing rate keeps fleet-wide MPG denominator", () => {
  const out = runTool(JSON.stringify(TRIPS), {
    fuelText: JSON.stringify(FUEL),
    ratesText: JSON.stringify({ AA: "0.123" }),
    state: "CC",
    check: true,
  });
  const lines = out.trimEnd().split("\n");
  assert.ok(lines.includes("Fleet MPG: 5.00 (fleet-wide: 30.00 miles / 6.00 gallons)"));
  assert.ok(lines.some((line) => line.startsWith("CHECK FAILED:")));
});
