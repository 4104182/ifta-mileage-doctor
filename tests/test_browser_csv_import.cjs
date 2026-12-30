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
  const out = JSON.parse(core.runTool(trips, { fuelText: fuel, ratesText: rates, json: true }));
  assert.equal(out.fleet_mpg, "10.00");
  assert.equal(out.total_miles, "100.00");
  assert.equal(out.total_gallons, "10.00");
});
