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
const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
assert.equal(scripts.length, 2, "index.html must keep exactly 2 <script> blocks");

const EXPECTED_JSON_KEYS = [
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

function loadPureCore() {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(scripts[0], ctx, { filename: "index.html#core" });
  return ctx.window;
}

function runCli(args, files) {
  const dir = mkdtempSync(join(tmpdir(), "ifta-parity-"));
  try {
    const tripsPath = join(dir, "trips.json");
    const fuelPath = join(dir, "fuel.json");
    const ratesPath = join(dir, "rates.json");
    writeFileSync(tripsPath, files.trips, "utf8");
    writeFileSync(fuelPath, files.fuel, "utf8");
    writeFileSync(ratesPath, files.rates, "utf8");
    const out = execFileSync(
      "python3",
      ["-B", join(repoRoot, "ifta_mileage_doctor.py"), tripsPath, "--fuel", fuelPath, "--rates", ratesPath, ...args],
      { encoding: "utf8" }
    );
    return out;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("pure core loads with zero DOM globals and keeps scripts.length === 2", () => {
  const core = loadPureCore();
  assert.equal(typeof core.runTool, "function");
  assert.equal(typeof core.runToolCsv, "function");
  assert.equal(typeof core.formatCsv, "function");
  assert.equal(typeof core.exportMeta, "function");
  assert.equal(typeof core.csvSafeCell, "function");
});

test("browser JSON and text outputs match Python CLI byte-for-byte with 10-key contract", () => {
  const core = loadPureCore();
  const files = {
    trips: JSON.stringify([
      { state: "TX", miles: 2400 },
      { state: "OK", miles: 1200 },
      { state: "NM", miles: 600 },
      { state: "AZ", miles: 600 },
    ]),
    fuel: JSON.stringify([
      { state: "TX", gallons: 280 },
      { state: "OK", gallons: 170 },
      { state: "NM", gallons: 60 },
      { state: "AZ", gallons: 90 },
    ]),
    rates: JSON.stringify({ AZ: "0.26", NM: "0.21", OK: "0.19", TX: "0.20" }),
  };

  for (const [label, opts, cliArgs] of [
    ["unfiltered text", { quarter: "2026-Q3" }, ["--quarter", "2026-Q3"]],
    ["unfiltered json", { quarter: "2026-Q3", json: true }, ["--quarter", "2026-Q3", "--json"]],
    ["present state json", { state: "TX", json: true }, ["--state", "TX", "--json"]],
    ["absent state json", { state: "CA", json: true }, ["--state", "CA", "--json"]],
    ["check pass text", { check: true }, ["--check"]],
  ]) {
    const browserOut = core.runTool(files.trips, {
      fuelText: files.fuel,
      ratesText: files.rates,
      ...opts,
    });
    const cliOut = runCli(cliArgs, files);
    assert.equal(browserOut, cliOut, `mismatch for ${label}`);
    if (opts.json) {
      const parsed = JSON.parse(browserOut);
      assert.deepEqual(Object.keys(parsed).sort(), EXPECTED_JSON_KEYS, `10-key contract drifted for ${label}`);
    }
  }
});

test("credit return, missing rates, and unaccounted fuel match Python CLI contract", () => {
  const core = loadPureCore();
  const files = {
    trips: JSON.stringify([{ state: "TX", miles: 500 }, { state: "NM", miles: 500 }]),
    fuel: JSON.stringify([{ state: "TX", gallons: 200 }, { state: "NV", gallons: 50 }]),
    rates: JSON.stringify({ TX: "0.20", NV: "0.27" }),
  };
  const browserJson = core.runTool(files.trips, { fuelText: files.fuel, ratesText: files.rates, json: true });
  const cliJson = runCli(["--json"], files);
  assert.equal(browserJson, cliJson);
  const parsed = JSON.parse(browserJson);
  assert.deepEqual(Object.keys(parsed).sort(), EXPECTED_JSON_KEYS);
  assert.deepEqual(parsed.missing_rates, ["NM"]);
  assert.deepEqual(parsed.unaccounted_fuel_states, ["NV"]);
  assert.equal(parsed.grand_total_tax, null);
});

test("CSV export with --csv-safe matches browser runToolCsv byte-for-byte", () => {
  const core = loadPureCore();
  const files = {
    trips: JSON.stringify([
      { state: "TX", miles: 2400 },
      { state: "OK", miles: 1200 },
      { state: "NM", miles: 600 },
      { state: "AZ", miles: 600 },
    ]),
    fuel: JSON.stringify([
      { state: "TX", gallons: 280 },
      { state: "OK", gallons: 170 },
      { state: "NM", gallons: 60 },
      { state: "AZ", gallons: 90 },
    ]),
    rates: JSON.stringify({ NM: "0.21", OK: "0.19", TX: "0.20" }),
  };
  for (const [label, opts, cliArgs] of [
    ["unfiltered csv-safe", {}, ["--format", "csv", "--csv-safe"]],
    ["credit state csv-safe", { state: "OK" }, ["--format", "csv", "--csv-safe", "--state", "OK"]],
    ["missing rate csv-safe", { state: "AZ" }, ["--format", "csv", "--csv-safe", "--state", "AZ"]],
  ]) {
    const browserCsv = core.runToolCsv(files.trips, {
      fuelText: files.fuel,
      ratesText: files.rates,
      ...opts,
    });
    const cliCsv = runCli(cliArgs, files);
    assert.equal(browserCsv, cliCsv, `CSV mismatch for ${label}`);
  }
  const rawCliCsv = runCli(["--format", "csv", "--state", "OK"], files);
  assert.ok(rawCliCsv.includes(",-20.00,"), "default CLI CSV keeps raw negative values");
});
