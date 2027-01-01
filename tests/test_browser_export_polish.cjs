"use strict";
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const html = readFileSync(process.env.IFTA_HTML || join(__dirname, "..", "index.html"), "utf8");
const scripts = [...html.matchAll(/<script(?![^>]*type=["']application\/ld\+json["'])(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
assert.equal(scripts.length, 2);

function loadCore() {
  const context = { window: {} };
  vm.createContext(context);
  vm.runInContext(scripts[0], context, { filename: "index.html#core" });
  return context.window;
}

function harness() {
  class Element {
    constructor(id, textContent = "") {
      this.id = id;
      this._value = "";
      this.textContent = textContent;
      this.checked = false;
      this.disabled = false;
      this.files = [];
      this.listeners = new Map();
    }
    get value() { return this._value; }
    set value(val) {
      this._value = val;
      if (this.id === "file" && val === "") this.files = [];
    }
    addEventListener(event, fn) {
      const list = this.listeners.get(event) || [];
      list.push(fn);
      this.listeners.set(event, list);
    }
    dispatch(event) {
      for (const listener of this.listeners.get(event) || []) listener({ target: this });
    }
  }
  const els = Object.fromEntries(
    ["file", "input", "fuel", "rates", "quarter", "state", "check", "json", "output", "run", "sample", "download", "download-csv"]
      .map((id) => [id, new Element(id)])
  );
  els.download.disabled = /<button\b[^>]*id="download"[^>]*\bdisabled\b/.test(html);
  els["download-csv"].disabled = /<button\b[^>]*id="download-csv"[^>]*\bdisabled\b/.test(html);
  els.output.textContent = "Your IFTA return will appear here.";
  const downloads = [];
  const blobs = new Map();
  let nextURL = 0;
  class Reader {
    readAsArrayBuffer() {}
  }
  const document = {
    getElementById: (id) => els[id],
    createElement(name) {
      assert.equal(name, "a");
      return {
        click() {
          const blob = blobs.get(this.href);
          downloads.push({ name: this.download, type: blob.type, bytes: blob.bytes });
        },
      };
    },
  };
  const context = {
    window: {},
    document,
    FileReader: Reader,
    Blob: class {
      constructor(parts, options = {}) {
        this.bytes = parts.join("");
        this.type = options.type || "";
      }
    },
    URL: {
      createObjectURL(blob) {
        const url = "fixture:blob:" + ++nextURL;
        blobs.set(url, blob);
        return url;
      },
      revokeObjectURL(url) {
        blobs.delete(url);
      },
    },
  };
  vm.createContext(context);
  scripts.forEach((script) => vm.runInContext(script, context));
  function click(id) { els[id].dispatch("click"); }
  function edit(id, value, event = "input") {
    if (typeof value === "boolean") els[id].checked = value;
    else els[id].value = value;
    els[id].dispatch(event);
  }
  function seed() {
    edit("input", '[{"state":"AA","miles":20},{"state":"BB","miles":30}]');
    edit("fuel", '[{"state":"AA","gallons":2},{"state":"BB","gallons":8}]');
    edit("rates", '{"AA":"0.10","BB":"0.20"}');
  }
  return { els, context, downloads, click, edit, seed };
}

test("exportMeta returns .txt/text/plain for text and .json/application/json for JSON", () => {
  const core = loadCore();
  assert.deepEqual(
    JSON.parse(JSON.stringify(core.exportMeta(false))),
    { filename: "ifta-mileage-doctor-report.txt", mime: "text/plain" }
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(core.exportMeta(true))),
    { filename: "ifta-mileage-doctor-report.json", mime: "application/json" }
  );
});

test("csvSafeCell neutralizes all formula prefixes and quotes RFC 4180 specials", () => {
  const core = loadCore();
  for (const prefix of ["=", "+", "-", "@", "\t", "\r"]) {
    const out = core.csvSafeCell(prefix + "cmd");
    assert.ok(out.startsWith("'") || out.startsWith('"\''), `prefix ${JSON.stringify(prefix)} not neutralized: ${out}`);
  }
  assert.equal(core.csvSafeCell("=SUM(A1:A2)"), "'=SUM(A1:A2)");
  assert.equal(core.csvSafeCell("+123"), "'+123");
  assert.equal(core.csvSafeCell("-45.00"), "'-45.00");
  assert.equal(core.csvSafeCell("@user"), "'@user");
  assert.equal(core.csvSafeCell("\tlead"), "'\tlead");
  assert.equal(core.csvSafeCell("\rlead"), '"\'\rlead"');
  assert.equal(core.csvSafeCell('a,"b"'), '"a,""b"""');
  assert.equal(core.csvSafeCell("line1\nline2"), '"line1\nline2"');
  assert.equal(core.csvSafeCell("plain"), "plain");
  assert.equal(core.csvSafeCell(null), "");
  assert.equal(core.csvSafeCell(undefined), "");
});

test("runToolCsv emits sorted state rows, neutralizes negative values, and respects state filter", () => {
  const core = loadCore();
  const trips = '[{"state":"BB","miles":30},{"state":"AA","miles":20}]';
  const fuel = '[{"state":"AA","gallons":2},{"state":"BB","gallons":8}]';
  const rates = '{"AA":"0.10"}';
  const csv = core.runToolCsv(trips, { fuelText: fuel, ratesText: rates });
  const lines = csv.trimEnd().split("\n");
  assert.equal(lines[0], "state,miles,taxable_gallons,tax_paid_gallons,net_gallons,rate,tax_due");
  assert.equal(lines[1], "AA,20.00,4.00,2.00,2.00,0.10,0.20");
  assert.equal(lines[2], "BB,30.00,6.00,8.00,'-2.00,,");

  const filtered = core.runToolCsv(trips, { fuelText: fuel, ratesText: rates, state: "BB" });
  assert.deepEqual(filtered.trimEnd().split("\n"), [lines[0], lines[2]]);

  const absent = core.runToolCsv(trips, { fuelText: fuel, ratesText: rates, state: "ZZ" });
  assert.deepEqual(absent.trimEnd().split("\n"), [lines[0]]);
});

test("UI download uses .txt for text, .json/application/json for JSON, and .csv for CSV", () => {
  const h = harness();
  assert.equal(h.els.download.disabled, true);
  assert.equal(h.els["download-csv"].disabled, true);

  h.seed();
  h.click("run");
  assert.equal(h.els.download.disabled, false);
  assert.equal(h.els["download-csv"].disabled, false);

  h.click("download");
  assert.equal(h.downloads.at(-1).name, "ifta-mileage-doctor-report.txt");
  assert.equal(h.downloads.at(-1).type, "text/plain");

  h.click("download-csv");
  assert.equal(h.downloads.at(-1).name, "ifta-mileage-doctor-report.csv");
  assert.equal(h.downloads.at(-1).type, "text/csv;charset=utf-8");
  assert.ok(h.downloads.at(-1).bytes.includes("'-2.00"));

  h.edit("json", true, "change");
  assert.equal(h.els.download.disabled, true);
  assert.equal(h.els["download-csv"].disabled, true);
  h.click("run");
  h.click("download");
  assert.equal(h.downloads.at(-1).name, "ifta-mileage-doctor-report.json");
  assert.equal(h.downloads.at(-1).type, "application/json");
  assert.doesNotThrow(() => JSON.parse(h.downloads.at(-1).bytes));
});

test("stale inputs and errors block CSV download", () => {
  const h = harness();
  h.seed();
  h.click("run");
  assert.equal(h.els["download-csv"].disabled, false);

  h.els.quarter.value = "2026-Q4";
  const before = h.downloads.length;
  h.click("download-csv");
  assert.equal(h.downloads.length, before);
  assert.equal(h.els["download-csv"].disabled, true);

  h.edit("input", "[");
  h.click("run");
  assert.equal(h.els["download-csv"].disabled, true);
  h.click("download-csv");
  assert.equal(h.downloads.length, before);
});

test("triggerDownload always revokes object URL via try/finally", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "..", "index.html"), "utf8");
  const match = html.match(/function triggerDownload\([\s\S]*?\n\}/);
  assert.ok(match, "triggerDownload not found");
  assert.match(match[0], /try\s*\{\s*a\.click\(\);\s*\}\s*finally\s*\{\s*URL\.revokeObjectURL\(url\);\s*\}/);
});
