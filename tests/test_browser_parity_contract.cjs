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

function runBrowserUiCsv({ files, state = "", rawCsv = false }) {
  const els = {};
  const makeEl = (id) => {
    const listeners = {};
    return {
      id,
      value: "",
      checked: false,
      disabled: false,
      hidden: false,
      open: false,
      textContent: "",
      title: "",
      href: "",
      download: "",
      dataset: {},
      className: "",
      files: [],
      classList: {
        add() {},
        remove() {},
        toggle() {},
        contains() { return false; },
      },
      setAttribute() {},
      getAttribute() { return ""; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatch(type, evt = {}) {
        for (const fn of listeners[type] || []) {
          fn({ preventDefault() {}, stopPropagation() {}, target: this, ...evt });
        }
      },
      click() { this.dispatch("click"); },
      focus() {},
    };
  };
  for (const id of [
    "file", "fuel-file", "rates-file",
    "drop-trips", "drop-fuel", "drop-rates",
    "input", "fuel", "rates", "quarter", "state", "check", "json",
    "run", "sample", "reset", "copy", "download", "download-csv", "raw-csv",
    "output", "status", "error", "file-status", "fuel-status", "rates-status",
    "trips-notice", "fuel-notice", "rates-notice",
    "summary-strip", "kpi-mpg", "kpi-quarter", "kpi-miles", "kpi-gallons",
    "kpi-tax", "kpi-tax-sub", "kpi-check", "kpi-states", "kpi-states-sub",
    "csv-preview-details", "csv-preview",
  ]) {
    els[id] = makeEl(id);
  }
  const captured = [];
  let pendingText = "";
  class FakeBlob {
    constructor(parts, opts) {
      this.parts = parts;
      this.type = opts && opts.type;
      this.text = parts.join("");
    }
  }
  const sandbox = {
    console,
    Blob: FakeBlob,
    URL: {
      createObjectURL(blob) {
        pendingText = blob.text;
        return "blob:parity-test";
      },
      revokeObjectURL() {},
    },
    setTimeout() { return 1; },
    clearTimeout() {},
    navigator: {},
    document: {
      getElementById(id) { return els[id] || null; },
      querySelectorAll() { return []; },
      createElement() {
        const a = makeEl("anchor");
        a.click = () => { captured.push({ filename: a.download, text: pendingText }); };
        return a;
      },
      body: { appendChild() {}, removeChild() {} },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scripts[0], sandbox, { filename: "index.html#core" });
  vm.runInContext(scripts[1], sandbox, { filename: "index.html#ui" });

  els["input"].value = files.trips;
  els["fuel"].value = files.fuel;
  els["rates"].value = files.rates;
  els["state"].value = state;
  els["raw-csv"].checked = rawCsv;
  els["run"].click();
  assert.equal(els["download-csv"].disabled, false, "download-csv should be enabled after run");
  els["download-csv"].click();
  assert.equal(captured.length, 1, "expected exactly 1 CSV download");
  return { downloaded: captured[0].text, preview: els["csv-preview"].textContent };
}

test("browser raw-mode CSV (#raw-csv checked) matches Python CLI --format csv byte-for-byte", () => {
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

  for (const [label, state, cliStateArgs] of [
    ["unfiltered", "", []],
    ["credit state OK", "OK", ["--state", "OK"]],
    ["missing rate AZ", "AZ", ["--state", "AZ"]],
  ]) {
    const rawResult = runBrowserUiCsv({ files, state, rawCsv: true });
    const rawCliCsv = runCli(["--format", "csv", ...cliStateArgs], files);
    assert.equal(rawResult.downloaded, rawCliCsv, `raw CSV download mismatch for ${label}`);
    assert.equal(rawResult.preview + "\n", rawCliCsv, `raw CSV preview mismatch for ${label}`);

    const safeResult = runBrowserUiCsv({ files, state, rawCsv: false });
    const safeCliCsv = runCli(["--format", "csv", "--csv-safe", ...cliStateArgs], files);
    assert.equal(safeResult.downloaded, safeCliCsv, `safe CSV download mismatch for ${label}`);
    assert.equal(safeResult.preview + "\n", safeCliCsv, `safe CSV preview mismatch for ${label}`);
  }
});

test("#raw-csv toggle exposes accessible formula-injection vs raw numeric helper note", () => {
  assert.match(html, /<input[^>]*id="raw-csv"[^>]*aria-describedby="raw-csv-hint"/);
  assert.doesNotMatch(html, /<label[^>]*for="raw-csv"[^>]*aria-describedby="raw-csv-hint"/);
  assert.match(html, /id="raw-csv-hint"[^>]*role="note"/);
  assert.match(html, /formula injection/i);
  assert.match(html, /raw negative numbers/i);
});

function runFormatSelectedCsv(csvText, rawCsv) {
  const stubEl = () => ({
    checked: false, value: "", disabled: false, hidden: false, textContent: "",
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
    addEventListener() {}, setAttribute() {}, getAttribute() { return ""; },
  });
  const els = { "raw-csv": { ...stubEl(), checked: rawCsv } };
  const sandbox = {
    console,
    setTimeout() { return 1; },
    clearTimeout() {},
    navigator: {},
    document: {
      getElementById(id) { return (els[id] ||= stubEl()); },
      querySelectorAll() { return []; },
      body: { appendChild() {}, removeChild() {} },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(scripts[0], sandbox, { filename: "index.html#core" });
  vm.runInContext(scripts[1], sandbox, { filename: "index.html#ui" });
  return vm.runInContext(`formatSelectedCsv(${JSON.stringify(csvText)})`, sandbox);
}

test("formatSelectedCsv handles negative decimals outside 2 places and keeps header/state/formulas escaped", () => {
  const sample = [
    "'-12.34,miles,taxable_gallons,tax_paid_gallons,net_gallons,rate,tax_due",
    "'-99.00,100.00,10.00,15.00,'-5,'0.20,'-1.2",
    "OK,100.00,10.00,15.00,'-5.125,'+0.20,'-1.2345",
    "'=TX,100.00,10.00,15.00,'-TX,'@SUM(A1),'=1+1",
    "'+AZ,100.00,10.00,15.00,'\\t1,'\\r2,'-0.00",
    "",
  ].join("\n");

  const expectedRaw = [
    "'-12.34,miles,taxable_gallons,tax_paid_gallons,net_gallons,rate,tax_due",
    "'-99.00,100.00,10.00,15.00,-5,'0.20,-1.2",
    "OK,100.00,10.00,15.00,-5.125,'+0.20,-1.2345",
    "'=TX,100.00,10.00,15.00,'-TX,'@SUM(A1),'=1+1",
    "'+AZ,100.00,10.00,15.00,'\\t1,'\\r2,-0.00",
    "",
  ].join("\n");

  assert.equal(runFormatSelectedCsv(sample, true), expectedRaw);
  assert.equal(runFormatSelectedCsv(sample, false), sample);

  // Preserve CRLF line endings verbatim
  const crlfIn = "state,tax_due\r\nOK,'-12.345\r\n";
  const crlfOut = "state,tax_due\r\nOK,-12.345\r\n";
  assert.equal(runFormatSelectedCsv(crlfIn, true), crlfOut);
});

function runCliCsvFiles(args, files) {
  const dir = mkdtempSync(join(tmpdir(), "ifta-csv-parity-"));
  try {
    const tripsPath = join(dir, "trips.csv");
    const fuelPath = join(dir, "fuel.csv");
    const ratesPath = join(dir, "rates.json");
    writeFileSync(tripsPath, files.trips, "utf8");
    writeFileSync(fuelPath, files.fuel, "utf8");
    writeFileSync(ratesPath, files.rates, "utf8");
    return execFileSync(
      "python3",
      ["-B", join(repoRoot, "ifta_mileage_doctor.py"), tripsPath, "--fuel", fuelPath, "--rates", ratesPath, ...args],
      { encoding: "utf8" }
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CSV inputs with UTF-8 BOM, CRLF, CR-only, and blank lines match CLI end-to-end (JSON, safe CSV, raw CSV)", () => {
  const core = loadPureCore();
  const buildFiles = (eol, bom) => ({
    trips: bom + ["state,miles", "TX,2400", "", "OK,1200", "NM,600", "", "AZ,600", ""].join(eol),
    fuel: bom + ["state,gallons", "TX,280", "OK,170", "", "NM,60", "AZ,90", ""].join(eol),
    rates: JSON.stringify({ NM: "0.21", OK: "0.19", TX: "0.20" }),
  });

  for (const [label, eol, bom] of [
    ["CRLF + BOM + blank lines", "\r\n", "\uFEFF"],
    ["CR-only + BOM + blank lines", "\r", "\uFEFF"],
    ["LF + blank lines", "\n", ""],
  ]) {
    const files = buildFiles(eol, bom);
    const browserJson = core.runTool(files.trips, {
      fuelText: files.fuel,
      ratesText: files.rates,
      json: true,
    });
    const cliJson = runCliCsvFiles(["--json"], files);
    assert.equal(browserJson, cliJson, `JSON mismatch for ${label}`);
    assert.deepEqual(Object.keys(JSON.parse(browserJson)).sort(), EXPECTED_JSON_KEYS);

    const rawUi = runBrowserUiCsv({ files, rawCsv: true });
    const rawCli = runCliCsvFiles(["--format", "csv"], files);
    assert.equal(rawUi.downloaded, rawCli, `raw CSV download mismatch for ${label}`);
    assert.equal(rawUi.preview + "\n", rawCli, `raw CSV preview mismatch for ${label}`);

    const safeUi = runBrowserUiCsv({ files, rawCsv: false });
    const safeCli = runCliCsvFiles(["--format", "csv", "--csv-safe"], files);
    assert.equal(safeUi.downloaded, safeCli, `safe CSV download mismatch for ${label}`);
    assert.equal(safeUi.preview + "\n", safeCli, `safe CSV preview mismatch for ${label}`);
  }
});

test("BOM-prefixed JSON inputs match Python CLI byte-for-byte (JSON, safe CSV, raw CSV)", () => {
  const core = loadPureCore();
  const bom = "\uFEFF";
  const files = {
    trips: bom + JSON.stringify([{ state: "TX", miles: 2400 }, { state: "OK", miles: 1200 }]),
    fuel: bom + JSON.stringify([{ state: "TX", gallons: 280 }, { state: "OK", gallons: 170 }]),
    rates: bom + JSON.stringify({ OK: "0.19", TX: "0.20" }),
  };
  const browserJson = core.runTool(files.trips, {
    fuelText: files.fuel,
    ratesText: files.rates,
    json: true,
  });
  const cliJson = runCli(["--json"], files);
  assert.equal(browserJson, cliJson);
  assert.deepEqual(Object.keys(JSON.parse(browserJson)).sort(), EXPECTED_JSON_KEYS);

  const rawUi = runBrowserUiCsv({ files, rawCsv: true });
  const rawCli = runCli(["--format", "csv"], files);
  assert.equal(rawUi.downloaded, rawCli);

  const safeUi = runBrowserUiCsv({ files, rawCsv: false });
  const safeCli = runCli(["--format", "csv", "--csv-safe"], files);
  assert.equal(safeUi.downloaded, safeCli);

  // Double BOM must still be rejected cleanly in both runtimes
  assert.match(core.runTool(bom + files.trips, { fuelText: files.fuel, ratesText: files.rates }), /^error: trips: invalid JSON:/);
  assert.throws(() => runCli(["--json"], { ...files, trips: bom + files.trips }));
});

function runCliExpectError(args, files, exts = { trips: ".json", fuel: ".json", rates: ".json" }) {
  const dir = mkdtempSync(join(tmpdir(), "ifta-err-parity-"));
  try {
    const tripsPath = join(dir, "trips" + exts.trips);
    const fuelPath = join(dir, "fuel" + exts.fuel);
    const ratesPath = join(dir, "rates" + exts.rates);
    writeFileSync(tripsPath, files.trips, "utf8");
    writeFileSync(fuelPath, files.fuel, "utf8");
    writeFileSync(ratesPath, files.rates, "utf8");
    try {
      execFileSync(
        "python3",
        ["-B", join(repoRoot, "ifta_mileage_doctor.py"), tripsPath, "--fuel", fuelPath, "--rates", ratesPath, ...args],
        { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
      );
      assert.fail("Expected CLI to exit non-zero");
    } catch (err) {
      return (err.stderr || "") + (err.stdout || "");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("CSV column errors, zero-MPG errors, half-cent ROUND_HALF_UP ties, and 4-decimal rates match CLI byte-for-byte", () => {
  const core = loadPureCore();
  const csvExts = { trips: ".csv", fuel: ".csv", rates: ".json" };

  for (const [label, files] of [
    ["missing miles column", { trips: "state,distance\nTX,100\n", fuel: "state,gallons\nTX,20\n", rates: '{"TX":"0.20"}' }],
    ["missing state column", { trips: "jurisdiction,miles\nTX,100\n", fuel: "state,gallons\nTX,20\n", rates: '{"TX":"0.20"}' }],
    ["extra CSV column", { trips: "state,miles\nTX,100,extra\n", fuel: "state,gallons\nTX,20\n", rates: '{"TX":"0.20"}' }],
    ["duplicate CSV column", { trips: "state,miles,MILES\nTX,100,5\n", fuel: "state,gallons\nTX,20\n", rates: '{"TX":"0.20"}' }],
    ["zero total miles", { trips: "state,miles\nTX,0\n", fuel: "state,gallons\nTX,20\n", rates: '{"TX":"0.20"}' }],
    ["zero total gallons", { trips: "state,miles\nTX,100\n", fuel: "state,gallons\nTX,0\n", rates: '{"TX":"0.20"}' }],
  ]) {
    const jsErr = core.runTool(files.trips, { fuelText: files.fuel, ratesText: files.rates, json: true });
    const pyErr = runCliExpectError(["--json"], files, csvExts);
    assert.equal(jsErr, pyErr, `error mismatch for ${label}`);
  }

  for (const [label, files, mode] of [
    [
      "positive and negative half-cent ROUND_HALF_UP tie",
      {
        trips: '[{"state":"TX","miles":100},{"state":"OK","miles":100}]',
        fuel: '[{"state":"TX","gallons":9},{"state":"OK","gallons":11}]',
        rates: '{"TX":"0.005","OK":"0.005"}',
      },
      "json",
    ],
    [
      "4-decimal rate rounding parity",
      {
        trips: '[{"state":"TX","miles":600},{"state":"OK","miles":600}]',
        fuel: '[{"state":"TX","gallons":99},{"state":"OK","gallons":101}]',
        rates: '{"TX":"0.2425","OK":"0.2425"}',
      },
      "csv-safe",
    ],
    ...["0", "0.2", "0.3250", "0.0001", "0.1234565", "0.1234575", "0.9999999", "1E-30", "12.5", "3"].map((rate) => [
      `reported rate ${rate}`,
      {
        trips: '[{"state":"TX","miles":600},{"state":"OK","miles":600}]',
        fuel: '[{"state":"TX","gallons":99},{"state":"OK","gallons":101}]',
        rates: JSON.stringify({ TX: rate, OK: "0.1925" }),
      },
      "json",
    ]),
  ]) {
    if (mode === "json") {
      const jsOut = core.runTool(files.trips, { fuelText: files.fuel, ratesText: files.rates, json: true });
      const pyOut = runCli(["--json"], files);
      assert.equal(jsOut, pyOut, `JSON mismatch for ${label}`);
    } else {
      const jsOut = core.runToolCsv(files.trips, { fuelText: files.fuel, ratesText: files.rates });
      const pyOut = runCli(["--format", "csv", "--csv-safe"], files);
      assert.equal(jsOut, pyOut, `CSV mismatch for ${label}`);
    }
  }
});

test("pyRepr escapes zero-width format chars to match Python CLI", () => {
  const core = loadPureCore();
  const baseFuel = '[{"state":"TX","gallons":20}]';
  const baseRates = '{"TX":"0.20"}';

  for (const ch of ["\u200B", "\u200C", "\u200D", "\u200E", "\u200F", "\uFEFF"]) {
    const csv = `state,miles\n${ch}TX,100\n`;
    const jsErr = core.runTool(csv, { fuelText: baseFuel, ratesText: baseRates, json: true });
    const pyErr = runCliExpectError(["--json"], { trips: csv, fuel: baseFuel, rates: baseRates }, { trips: ".csv", fuel: ".json", rates: ".json" });
    assert.equal(jsErr, pyErr, `pyRepr mismatch for U+${ch.charCodeAt(0).toString(16).toUpperCase()}`);
  }
});

test("pyRepr escapes ASCII/C1 control, separator, and format chars to match Python CLI", () => {
  const core = loadPureCore();
  const baseFuel = '[{"state":"TX","gallons":20}]';
  const baseRates = '{"TX":"0.20"}';

  for (const ch of [
    "\x00", "\x07", "\x08", "\x0b", "\x0c", "\x1b", "\x1f",
    "\x7f", "\x85", "\xa0", "\xad",
    "\u2028", "\u2029", "\u202a", "\u202e", "\u2060", "\u2061",
  ]) {
    const csv = `state,miles\nT${ch}X,100\n`;
    const jsErr = core.runTool(csv, { fuelText: baseFuel, ratesText: baseRates, json: true });
    const pyErr = runCliExpectError(["--json"], { trips: csv, fuel: baseFuel, rates: baseRates }, { trips: ".csv", fuel: ".json", rates: ".json" });
    assert.equal(jsErr, pyErr, `pyRepr mismatch for U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`);
  }
});

test("pyRepr matches Python CLI quoting and remaining Zs/Cf escapes", () => {
  const core = loadPureCore();
  const baseFuel = '[{"state":"TX","gallons":20}]';
  const baseRates = '{"TX":"0.20"}';

  for (const val of [
    "T'X",
    'T"X',
    `T'"X`,
    "T\u0600X",
    "T\u061cX",
    "T\u06ddX",
    "T\u070fX",
    "T\u0890X",
    "T\u08e2X",
    "T\u1680X",
    "T\u180eX",
    "T\u2000X",
    "T\u200aX",
    "T\u205fX",
    "T\u3000X",
    "T\ufff9X",
    "T\ufffbX",
  ]) {
    const trips = JSON.stringify([{ state: val, miles: 100 }]);
    const jsErr = core.runTool(trips, { fuelText: baseFuel, ratesText: baseRates, json: true });
    const pyErr = runCliExpectError(["--json"], { trips, fuel: baseFuel, rates: baseRates });
    assert.equal(jsErr, pyErr, `pyRepr mismatch for ${JSON.stringify(val)}`);
  }
});

test("duplicate CSV column error uses pyRepr to match Python CLI", () => {
  const core = loadPureCore();
  const baseFuel = "state,gallons\nTX,20\n";
  const baseRates = '{"TX":"0.20"}';

  for (const col of ["foo'bar", 'foo"bar', "a\u200bb"]) {
    const q = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const trips = `state,miles,${q(col)},${q(col.toUpperCase())}\nTX,100,1,2\n`;
    const jsErr = core.runTool(trips, { fuelText: baseFuel, ratesText: baseRates, json: true });
    const pyErr = runCliExpectError(["--json"], { trips, fuel: baseFuel, rates: baseRates }, { trips: ".csv", fuel: ".csv", rates: ".json" });
    assert.equal(jsErr, pyErr, `duplicate CSV column mismatch for ${JSON.stringify(col)}`);
  }
});

test("looksLikeCsv routes U+0085-prefixed JSON to JSON parser matching Python CLI", () => {
  const core = loadPureCore();
  const trips = '\u0085[{"state":"TX","miles":100}]';
  const fuel = '[{"state":"TX","gallons":20}]';
  const rates = '{"TX":"0.20"}';
  const jsErr = core.runTool(trips, { fuelText: fuel, ratesText: rates, json: true });
  const pyErr = runCliExpectError(["--json"], { trips, fuel, rates });
  assert.match(jsErr, /^error: trips: invalid JSON:/);
  assert.match(pyErr, /^error: trips: invalid JSON:/);
});

test("looksLikeCsv and loadJsonText use pyTrim for BOM and Python whitespace parity", () => {
  const fs = require("node:fs");
  const vm = require("node:vm");
  const html = fs.readFileSync("index.html", "utf8");
  const m = html.match(/<script id="core">([\s\S]*?)<\/script>/);
  assert.ok(m, "core script block not found");
  const ctx = { window: {} };
  vm.runInNewContext(m[1], ctx);

  // Double-BOM JSON routes to JSON parser (rejected as invalid JSON).
  assert.equal(ctx.looksLikeCsv("\ufeff\ufeff[{\"state\":\"TX\",\"miles\":1}]"), false);
  // Double-BOM CSV with comma routes to CSV parser (matching Python CLI error).
  assert.equal(ctx.looksLikeCsv("\ufeff\ufeffstate,miles\nTX,100\n"), true);
  // Double-BOM header without comma does not strip the second BOM.
  assert.equal(ctx.looksLikeCsv("\ufeff\ufeffstate\nTX"), false);
  // Python-only whitespace (\u001f, \u0085) IS stripped by pyTrim in looksLikeCsv.
  assert.equal(ctx.looksLikeCsv("\u001fstate\nTX"), true);
  assert.equal(ctx.looksLikeCsv("\u0085state\nTX"), true);
  assert.equal(ctx.looksLikeCsv("\u001fstate\u0085\nTX"), true);
  // Python-only whitespace before JSON routes to JSON parser.
  assert.equal(ctx.looksLikeCsv("\u001f[{\"state\":\"TX\",\"miles\":1}]"), false);
  assert.equal(ctx.looksLikeCsv("\u0085[{\"state\":\"TX\",\"miles\":1}]"), false);
  // No bare .trim() calls remain in index.html.
  assert.equal(/\.trim\(/.test(html), false, "index.html should use pyTrim instead of .trim()");
});
