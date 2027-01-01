"use strict";
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const { test } = require("node:test");

const html = readFileSync(process.env.IFTA_HTML || join(__dirname, "..", "index.html"), "utf8");
const scripts = [...html.matchAll(/<script(?![^>]*type=["']application\/ld\+json["'])(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
assert.equal(scripts.length, 2);

function harness() {
  const fileIds = new Set(["file", "fuel-file", "rates-file"]);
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
      if (fileIds.has(this.id) && val === "") this.files = [];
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
    [
      "file", "fuel-file", "rates-file",
      "input", "fuel", "rates", "quarter", "state", "check", "json",
      "output", "run", "sample", "download", "download-csv",
    ].map((id) => [id, new Element(id)])
  );
  els.download.disabled = /<button\b[^>]*id="download"[^>]*\bdisabled\b/.test(html);
  els["download-csv"].disabled = /<button\b[^>]*id="download-csv"[^>]*\bdisabled\b/.test(html);
  els.output.textContent = "Your IFTA return will appear here.";
  const readers = [];
  const downloads = [];
  const blobs = new Map();
  let nextURL = 0;
  class Reader {
    constructor() { readers.push(this); }
    readAsArrayBuffer(file) { if (file.failSync) throw new Error("mock read failure"); this.file = file; }
    finishBytes(bytes) { this.result = bytes instanceof ArrayBuffer ? bytes : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength); if (this.onload) this.onload(); }
    finish(text) { this.result = text; if (this.onload) this.onload(); }
    fail() { if (this.onerror) this.onerror(); }
    abort() { if (this.onabort) this.onabort(); }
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
    TextDecoder,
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
  function loadFile(inputId, file = {}) {
    els[inputId].files = [file];
    els[inputId].dispatch("change");
    return readers.at(-1);
  }
  function seed() {
    edit("input", '[{"state":"TX","miles":100},{"state":"OK","miles":100}]');
    edit("fuel", '[{"state":"TX","gallons":10},{"state":"OK","gallons":10}]');
    edit("rates", '{"TX":"0.20","OK":"0.19"}');
  }
  function runValid() {
    seed();
    click("run");
    assert.equal(els.download.disabled, false);
    assert.equal(els["download-csv"].disabled, false);
  }
  function noDownloads() {
    const before = downloads.length;
    click("download");
    click("download-csv");
    assert.equal(downloads.length, before);
    assert.equal(els.download.disabled, true);
    assert.equal(els["download-csv"].disabled, true);
  }
  return { els, context, readers, downloads, click, edit, loadFile, seed, runValid, noDownloads };
}

test("fuel and rates file inputs declare expected accept attributes", () => {
  assert.match(html, /<input[^>]*id="fuel-file"[^>]*accept="[^"]*\.csv[^"]*"/);
  assert.match(html, /<input[^>]*id="fuel-file"[^>]*accept="[^"]*\.json[^"]*"/);
  assert.match(html, /<input[^>]*id="rates-file"[^>]*accept="[^"]*\.json[^"]*"/);
  const ratesTag = html.match(/<input[^>]*id="rates-file"[^>]*>/)[0];
  assert.doesNotMatch(ratesTag, /\.csv/);
});

test("fuel CSV and rates JSON file uploads populate fields and produce exportable report", () => {
  const h = harness();
  h.edit("input", "state,miles\nTX,200\nOK,100\n");
  const fuelReader = h.loadFile("fuel-file");
  assert.equal(h.els.run.disabled, true);
  assert.match(h.els.output.textContent, /Reading fuel file/);
  fuelReader.finish("state,gallons\nTX,20\nOK,10\n");
  assert.equal(h.els.run.disabled, false);

  const ratesReader = h.loadFile("rates-file");
  assert.equal(h.els.run.disabled, true);
  assert.match(h.els.output.textContent, /Reading rates file/);
  ratesReader.finish('{"TX":0.20,"OK":0.19}');
  assert.equal(h.els.run.disabled, false);

  h.click("run");
  assert.equal(h.els.download.disabled, false);
  assert.equal(h.els["download-csv"].disabled, false);
  assert.match(h.els.output.textContent, /Fleet MPG: 10\.00/);
  h.click("download-csv");
  assert.equal(h.downloads.at(-1).name, "ifta-mileage-doctor-report.csv");
  assert.match(h.downloads.at(-1).bytes, /TX,200\.00,20\.00,20\.00,0\.00,0\.20,0\.00/);
});

test("concurrent fuel and rates reads keep Run blocked until both finish", () => {
  const h = harness();
  h.runValid();
  const fuelReader = h.loadFile("fuel-file");
  const ratesReader = h.loadFile("rates-file");
  assert.equal(h.els.run.disabled, true);
  h.noDownloads();

  fuelReader.finish('[{"state":"TX","gallons":12}]');
  assert.equal(h.els.run.disabled, true);
  assert.match(h.els.output.textContent, /Reading rates file/);
  h.click("run");
  h.noDownloads();

  ratesReader.finish('{"TX":0.20}');
  assert.equal(h.els.run.disabled, false);
  assert.match(h.els.output.textContent, /Run to create/);
});

test("manual edit to fuel cancels only fuel read and leaves pending rates read intact", () => {
  const h = harness();
  h.seed();
  const fuelReader = h.loadFile("fuel-file");
  const ratesReader = h.loadFile("rates-file");

  h.edit("fuel", '[{"state":"TX","gallons":9}]');
  fuelReader.finish('[{"state":"TX","gallons":999}]');
  assert.equal(h.els.fuel.value, '[{"state":"TX","gallons":9}]');
  assert.equal(h.els.run.disabled, true);
  assert.match(h.els.output.textContent, /Reading rates file/);

  ratesReader.finish('{"TX":0.25}');
  assert.equal(h.els.rates.value, '{"TX":0.25}');
  assert.equal(h.els.run.disabled, false);
});

test("failed, aborted, and sync-rejected fuel/rates reads clear target and block export", () => {
  for (const [inputId, targetId, label] of [
    ["fuel-file", "fuel", "fuel"],
    ["rates-file", "rates", "rates"],
  ]) {
    for (const kind of ["error", "abort", "sync"]) {
      const h = harness();
      h.runValid();
      const reader = h.loadFile(inputId, { failSync: kind === "sync" });
      if (kind === "error") reader.fail();
      if (kind === "abort") reader.abort();
      assert.equal(h.els[targetId].value, "");
      assert.equal(h.els.run.disabled, false);
      assert.match(h.els.output.textContent, new RegExp(`Could not read ${label} file`));
      h.noDownloads();
    }
  }
});

test("clearing selection ignores late callback and Load sample cancels all pending reads", () => {
  const h = harness();
  h.runValid();
  const fuelReader = h.loadFile("fuel-file");
  h.els["fuel-file"].files = [];
  h.els["fuel-file"].dispatch("change");
  assert.equal(h.els.run.disabled, false);
  assert.match(h.els.output.textContent, /File read cancelled/);
  fuelReader.finish("stale-fuel");
  assert.equal(h.els.fuel.value, "");

  const r1 = h.loadFile("fuel-file");
  const r2 = h.loadFile("rates-file");
  assert.equal(h.els.run.disabled, true);
  h.click("sample");
  assert.equal(h.els.run.disabled, false);
  const sampleFuel = h.els.fuel.value;
  const sampleRates = h.els.rates.value;
  r1.finish("stale");
  r2.finish("stale");
  assert.equal(h.els.fuel.value, sampleFuel);
  assert.equal(h.els.rates.value, sampleRates);
});

test("FileReader uses readAsArrayBuffer + strict TextDecoder(ignoreBOM, fatal) matching CLI on single BOM, double BOM, and invalid UTF-8", () => {
  assert.match(html, /reader\.readAsArrayBuffer\(f\);/);
  assert.match(html, /new TextDecoder\("utf-8",\s*\{\s*ignoreBOM:\s*true,\s*fatal:\s*true\s*\}\)/);
  const enc = new TextEncoder();
  const bomBytes = new Uint8Array([0xEF, 0xBB, 0xBF]);
  const concat = (...arrays) => {
    const total = arrays.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrays) { out.set(a, offset); offset += a.length; }
    return out;
  };

  // 1. Single BOM accepted across trips.csv, fuel.csv, rates.json
  const h1 = harness();
  h1.loadFile("file").finishBytes(concat(bomBytes, enc.encode("state,miles\r\nTX,2400\r\nOK,1200\r\n")));
  h1.loadFile("fuel-file").finishBytes(concat(bomBytes, enc.encode("state,gallons\r\nTX,280\r\nOK,170\r\n")));
  h1.loadFile("rates-file").finishBytes(concat(bomBytes, enc.encode('{"TX":"0.20","OK":"0.19"}')));
  h1.click("run");
  assert.match(h1.els.output.textContent, /Grand total tax due: 0\.20/);
  assert.doesNotMatch(h1.els.output.textContent, /^error:/m);

  // 2. Double BOM preserved by ignoreBOM:true and rejected identically to CLI
  const h2 = harness();
  h2.loadFile("file").finishBytes(concat(bomBytes, bomBytes, enc.encode('[{"state":"TX","miles":2400}]' )));
  h2.loadFile("fuel-file").finishBytes(enc.encode('[{"state":"TX","gallons":280}]'));
  h2.loadFile("rates-file").finishBytes(enc.encode('{"TX":"0.20"}'));
  h2.click("run");
  assert.match(h2.els.output.textContent, /^error: trips: invalid JSON:/m);

  // 3. Invalid UTF-8 bytes rejected by fatal:true and routed to Read failed
  const h3 = harness();
  h3.runValid();
  h3.loadFile("rates-file").finishBytes(new Uint8Array([0xFF, 0xFE, 0x7B, 0x7D]));
  assert.equal(h3.els.rates.value, "");
  assert.equal(h3.els.run.disabled, false);
  assert.match(h3.els.output.textContent, /Could not read rates file/);
  h3.noDownloads();
});
