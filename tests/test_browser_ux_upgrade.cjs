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
  class ClassList {
    constructor() { this.set = new Set(); }
    add(name) { this.set.add(name); }
    remove(name) { this.set.delete(name); }
    contains(name) { return this.set.has(name); }
  }
  class Element {
    constructor(id, textContent = "") {
      this.id = id;
      this._value = "";
      this.textContent = textContent;
      this.checked = false;
      this.disabled = false;
      this.hidden = false;
      this.open = false;
      this.files = [];
      this.classList = new ClassList();
      this.listeners = new Map();
      this.attrs = new Map();
    }
    setAttribute(name, val) { this.attrs.set(name, String(val)); }
    getAttribute(name) { return this.attrs.has(name) ? this.attrs.get(name) : null; }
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
    dispatch(event, extra = {}) {
      const ev = Object.assign({ target: this, preventDefault() {} }, extra);
      for (const listener of this.listeners.get(event) || []) listener(ev);
    }
  }
  const ids = [
    "file", "fuel-file", "rates-file",
    "file-dropzone", "fuel-file-dropzone", "rates-file-dropzone",
    "file-status", "fuel-file-status", "rates-file-status",
    "input", "fuel", "rates", "quarter", "state", "check", "json",
    "output", "csv-preview-details", "csv-preview",
    "summary-strip", "kpi-mpg", "kpi-quarter", "kpi-miles", "kpi-gallons", "kpi-tax", "kpi-tax-note", "check-badge",
    "run", "sample", "reset", "copy", "copy-status", "download", "download-csv", "raw-csv",
  ];
  const els = Object.fromEntries(ids.map((id) => [id, new Element(id)]));
  els.download.disabled = true;
  els["download-csv"].disabled = true;
  els.copy.disabled = true;
  els["csv-preview-details"].hidden = true;
  els["summary-strip"].hidden = true;
  els["check-badge"].hidden = true;
  const readers = [];
  const downloads = [];
  const blobs = new Map();
  const copied = [];
  let nextURL = 0;
  class Reader {
    constructor() { readers.push(this); }
    readAsArrayBuffer(file) { if (file.failSync) throw new Error("mock read failure"); this.file = file; }
    finish(text) { this.result = text; if (this.onload) this.onload(); }
    fail() { if (this.onerror) this.onerror(); }
    abort() { if (this.onabort) this.onabort(); }
  }
  const document = {
    getElementById: (id) => els[id] || null,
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
    navigator: {
      clipboard: {
        writeText(text) {
          copied.push(text);
          return Promise.resolve();
        },
      },
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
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
      revokeObjectURL(url) { blobs.delete(url); },
    },
  };
  vm.createContext(context);
  scripts.forEach((script) => vm.runInContext(script, context));
  return { els, context, readers, downloads, copied };
}

test("accessible dropzone, reset, copy, and CSV preview markup are present", () => {
  assert.match(html, /id="file-dropzone"[^>]*data-dropzone="trips"/);
  assert.match(html, /id="fuel-file-dropzone"[^>]*data-dropzone="fuel"/);
  assert.match(html, /id="rates-file-dropzone"[^>]*data-dropzone="rates"/);
  assert.match(html, /id="file-status"[^>]*aria-live="polite"/);
  assert.match(html, /id="fuel-file-status"[^>]*aria-live="polite"/);
  assert.match(html, /id="rates-file-status"[^>]*aria-live="polite"/);
  assert.match(html, /id="reset"[^>]*>Clear all<\/button>/);
  assert.match(html, /id="copy"[^>]*disabled>Copy report<\/button>/);
  assert.match(html, /id="output"[^>]*aria-live="polite"/);
  assert.match(html, /id="csv-preview-details"[^>]*hidden/);
  assert.match(html, /id="csv-preview"[^>]*aria-live="polite"/);
});

test("drag-and-drop dropzone toggles drag-active and routes dropped files through race-safe loader", () => {
  const h = harness();
  const dz = h.els["fuel-file-dropzone"];
  dz.dispatch("dragenter");
  assert.equal(dz.classList.contains("drag-active"), true);
  dz.dispatch("dragleave");
  assert.equal(dz.classList.contains("drag-active"), false);

  dz.dispatch("dragenter");
  dz.dispatch("drop", {
    dataTransfer: { files: [{ name: "q3-fuel.csv" }] },
  });
  assert.equal(dz.classList.contains("drag-active"), false);
  assert.equal(h.els.run.disabled, true);
  assert.match(h.els["fuel-file-status"].textContent, /Reading q3-fuel\.csv/);

  h.readers.at(-1).finish("state,gallons\nTX,280\nOK,170\nNM,60\nAZ,90\n");
  assert.equal(h.els.run.disabled, false);
  assert.equal(h.els["fuel-file-status"].textContent, "Loaded: q3-fuel.csv");
  assert.match(h.els.fuel.value, /TX,280/);
});

test("Clear all resets inputs, options, status chips, pending reads, and CSV preview", () => {
  const h = harness();
  h.els.quarter.value = "2026-Q3";
  h.els.state.value = "TX";
  h.els.check.checked = true;
  h.els.run.dispatch("click");
  assert.equal(h.els["csv-preview-details"].hidden, false);
  assert.equal(h.els.copy.disabled, false);

  h.els["file-dropzone"].dispatch("drop", { dataTransfer: { files: [{ name: "trips.csv" }] } });
  const staleReader = h.readers.at(-1);
  assert.equal(h.els.run.disabled, true);

  h.els.reset.dispatch("click");
  assert.equal(h.els.input.value, "");
  assert.equal(h.els.fuel.value, "");
  assert.equal(h.els.rates.value, "");
  assert.equal(h.els.quarter.value, "");
  assert.equal(h.els.state.value, "");
  assert.equal(h.els.check.checked, false);
  assert.equal(h.els.json.checked, false);
  assert.equal(h.els["file-status"].textContent, "");
  assert.equal(h.els.run.disabled, false);
  assert.equal(h.els.copy.disabled, true);
  assert.equal(h.els.download.disabled, true);
  assert.equal(h.els["download-csv"].disabled, true);
  assert.equal(h.els["csv-preview-details"].hidden, true);
  assert.equal(h.els["csv-preview"].textContent, "");

  staleReader.finish("state,miles\nTX,100\n");
  assert.equal(h.els.input.value, "");
});

test("Ctrl+Enter runs report, populates CSV preview, and Copy writes fresh report", async () => {
  const h = harness();
  h.els.input.dispatch("keydown", { ctrlKey: true, key: "Enter" });
  assert.match(h.els.output.textContent, /Fleet MPG: 8\.00/);
  assert.equal(h.els["csv-preview-details"].hidden, false);
  assert.match(h.els["csv-preview"].textContent, /^state,miles,taxable_gallons,tax_paid_gallons,net_gallons,rate,tax_due/m);
  assert.equal(h.els.copy.disabled, false);

  h.els.copy.dispatch("click");
  await new Promise((r) => setImmediate(r));
  assert.equal(h.copied.length, 1);
  assert.match(h.copied[0], /Fleet MPG: 8\.00/);
  assert.equal(h.els.copy.textContent, "Copied!");

  h.els.quarter.value = "2026-Q4";
  h.els.quarter.dispatch("input");
  assert.equal(h.els["csv-preview-details"].hidden, true);
  assert.equal(h.els.copy.disabled, true);
});

test("index.html includes description, canonical, OpenGraph, and Twitter metadata", () => {
  assert.match(html, /<meta name="description" content="[^"]+">/);
  assert.match(html, /<link rel="canonical" href="https:\/\/aamirtechs\.github\.io\/ifta-mileage-doctor\/">/);
  assert.match(html, /<meta property="og:title" content="ifta-mileage-doctor/);
  assert.match(html, /<meta property="og:description" content="[^"]+">/);
  assert.match(html, /<meta property="og:url" content="https:\/\/aamirtechs\.github\.io\/ifta-mileage-doctor\/">/);
  assert.match(html, /<meta name="twitter:card" content="summary">/);
});

test("stale clipboard resolve after edit or reset does not flash Copied! label", async () => {
  const h = harness();
  let resolveWrite;
  let timers = 0;
  h.context.setTimeout = () => ++timers;
  h.context.navigator.clipboard.writeText = () => new Promise((r) => { resolveWrite = r; });

  h.els.run.dispatch("click");
  h.els.copy.dispatch("click");
  assert.equal(typeof resolveWrite, "function");

  h.els.quarter.value = "2026-Q4";
  h.els.quarter.dispatch("input");
  assert.equal(h.els.copy.textContent, "Copy report");
  assert.equal(h.els.copy.disabled, true);

  resolveWrite();
  await new Promise((r) => setImmediate(r));
  assert.equal(h.els.copy.textContent, "Copy report");
  assert.equal(timers, 0);

  let rejectWrite;
  h.context.navigator.clipboard.writeText = () => new Promise((_, rej) => { rejectWrite = rej; });
  h.els.run.dispatch("click");
  h.els.copy.dispatch("click");
  h.els.reset.dispatch("click");
  rejectWrite(new Error("denied"));
  await new Promise((r) => setImmediate(r));
  assert.equal(h.els.copy.textContent, "Copy report");
  assert.equal(timers, 0);
});

test("KPI summary strip populates on run, highlights credits/check status, and clears on edit", () => {
  const h = harness();
  assert.equal(h.els["summary-strip"].hidden, true);
  assert.match(html, /<textarea id="fuel" placeholder="[^"]*JSON or CSV[^"]*"[^>]*>/);
  assert.match(html, /<textarea id="rates" placeholder="[^"]*rates JSON[^"]*"[^>]*>/);
  assert.match(html, /File read cancelled\. Paste trips JSON\/CSV or select a file\./);

  h.els.quarter.value = "2026-Q3";
  h.els.check.checked = true;
  h.els.run.dispatch("click");
  assert.equal(h.els["summary-strip"].hidden, false);
  assert.equal(h.els["kpi-mpg"].textContent, "8.00");
  assert.equal(h.els["kpi-quarter"].textContent, "2026-Q3");
  assert.equal(h.els["kpi-miles"].textContent, "4800.00");
  assert.equal(h.els["kpi-gallons"].textContent, "600.00");
  assert.equal(h.els["kpi-tax"].textContent, "-0.55");
  assert.equal(h.els["kpi-tax"].classList.contains("credit"), true);
  assert.equal(h.els["kpi-tax-note"].textContent, "Credit of 0.55");
  assert.equal(h.els["check-badge"].hidden, false);
  assert.equal(h.els["check-badge"].textContent, "CHECK PASSED");
  assert.equal(h.els["check-badge"].classList.contains("pass"), true);

  // Missing rate shows n/a and CHECK FAILED badge
  h.els.rates.value = '{"TX":0.20,"OK":0.19,"NM":0.21}';
  h.els.rates.dispatch("input");
  assert.equal(h.els["summary-strip"].hidden, true);
  h.els.run.dispatch("click");
  assert.equal(h.els["summary-strip"].hidden, false);
  assert.equal(h.els["kpi-tax"].textContent, "n/a");
  assert.match(h.els["kpi-tax-note"].textContent, /Missing rate: AZ/);
  assert.equal(h.els["check-badge"].textContent, "CHECK FAILED");
  assert.equal(h.els["check-badge"].classList.contains("fail"), true);

  // Negative zero grand total tax (-0.00) must render as Balanced, not a credit
  h.els.input.value = '[{"state":"TX","miles":100},{"state":"OK","miles":100}]';
  h.els.fuel.value = '[{"state":"TX","gallons":20},{"state":"OK","gallons":10}]';
  h.els.rates.value = '{"TX":0.00,"OK":0.00}';
  h.els.state.value = "TX";
  h.els.run.dispatch("click");
  assert.equal(h.els["kpi-tax"].textContent, "0.00");
  assert.equal(h.els["kpi-tax"].classList.contains("credit"), false);
  assert.equal(h.els["kpi-tax"].classList.contains("due"), false);
  assert.equal(h.els["kpi-tax-note"].textContent, "Balanced");

  // Reset hides and clears KPI strip
  h.els.reset.dispatch("click");
  assert.equal(h.els["summary-strip"].hidden, true);
  assert.equal(h.els["check-badge"].hidden, true);
  assert.equal(h.els["kpi-mpg"].textContent, "—");
});

test("Raw numeric CSV toggle defaults to spreadsheet-safe and matches CLI raw CSV on opt-in", () => {
  assert.match(html, /<input type="checkbox" id="raw-csv" aria-describedby="raw-csv-hint">\s*Raw numeric CSV/);
  const h = harness();
  assert.equal(h.els["raw-csv"].checked, false);

  h.els.run.dispatch("click");
  assert.match(h.els["csv-preview"].textContent, /'-15\.00/);
  assert.match(h.els["csv-preview"].textContent, /'-3\.90/);

  h.els["download-csv"].dispatch("click");
  assert.equal(h.downloads.length, 1);
  assert.match(h.downloads[0].bytes, /'-15\.00/);
  assert.match(h.downloads[0].bytes, /'-3\.90/);

  // Opting into raw numeric CSV updates preview and download without invalidating report
  h.els["raw-csv"].checked = true;
  h.els["raw-csv"].dispatch("change");
  assert.equal(h.els["download-csv"].disabled, false);
  assert.match(h.els["csv-preview"].textContent, /,-15\.00,/);
  assert.match(h.els["csv-preview"].textContent, /,-3\.90$/m);
  assert.doesNotMatch(h.els["csv-preview"].textContent, /'-15\.00/);

  h.els["download-csv"].dispatch("click");
  assert.equal(h.downloads.length, 2);
  assert.match(h.downloads[1].bytes, /,-15\.00,/);
  assert.match(h.downloads[1].bytes, /,-3\.90\n/);
  assert.doesNotMatch(h.downloads[1].bytes, /'-15\.00/);

  // Clear all resets toggle back to default spreadsheet-safe mode
  h.els.reset.dispatch("click");
  assert.equal(h.els["raw-csv"].checked, false);
});

test("Copy report falls back to execCommand when navigator.clipboard is unavailable (offline file://)", () => {
  const vm = require("node:vm");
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
      style: {},
      classList: { add() {}, remove() {}, toggle() {}, contains() { return false; } },
      setAttribute() {},
      getAttribute() { return ""; },
      addEventListener(type, fn) { (listeners[type] ||= []).push(fn); },
      dispatch(type, evt = {}) {
        for (const fn of listeners[type] || []) {
          fn({ preventDefault() {}, stopPropagation() {}, target: this, ...evt });
        }
      },
      click() { this.dispatch("click"); },
      select() {},
    };
  };
  for (const id of [
    "file", "fuel-file", "rates-file", "drop-trips", "drop-fuel", "drop-rates",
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
  const appended = [];
  const removed = [];
  let timers = [];
  let execResult = true;
  const scripts = [...html.matchAll(/<script(?![^>]*type=["']application\/ld\+json["'])(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const ctx = {
    console,
    navigator: {},
    setTimeout(fn) { timers.push(fn); return timers.length; },
    clearTimeout() {},
    document: {
      getElementById(id) { return els[id] || null; },
      querySelectorAll() { return []; },
      createElement(tag) {
        const node = makeEl(tag);
        node.selected = false;
        node.select = () => { node.selected = true; };
        return node;
      },
      execCommand(cmd) {
        assert.equal(cmd, "copy");
        return execResult;
      },
      body: {
        appendChild(n) { appended.push(n); },
        removeChild(n) { removed.push(n); },
      },
    },
  };
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(scripts[0], ctx);
  vm.runInContext(scripts[1], ctx);

  els.sample.click();
  els.run.click();
  els.copy.click();
  assert.equal(els.copy.textContent, "Copied!");
  assert.equal(appended.length, 1);
  assert.equal(removed.length, 1);
  assert.equal(appended[0].selected, true);
  assert.equal(appended[0].value, els.output.textContent + "\n");
  timers.pop()();
  assert.equal(els.copy.textContent, "Copy report");

  // When execCommand fails, show explicit "Copy unavailable" and reset
  execResult = false;
  els.copy.click();
  assert.equal(els.copy.textContent, "Copy unavailable");
  assert.equal(removed.length, 2);
  timers.pop()();
  assert.equal(els.copy.textContent, "Copy report");
});

test("aria-live error/copy-feedback banners update and reset cleanly on valid recalculation", async () => {
  assert.match(html, /id="copy-status"[^>]*role="status"[^>]*aria-live="polite"/);
  assert.match(html, /id="output"[^>]*aria-live="polite"[^>]*role="status"/);

  const h = harness();
  // Trigger invalid input error -> output switches to alert/assertive + error class
  h.els.input.value = "not valid json";
  h.els.run.dispatch("click");
  assert.match(h.els.output.textContent, /^error: /);
  assert.equal(h.els.output.getAttribute("role"), "alert");
  assert.equal(h.els.output.getAttribute("aria-live"), "assertive");
  assert.equal(h.els.output.classList.contains("output-error"), true);
  assert.equal(h.els["copy-status"].textContent, "");

  // Valid recalculation clears error state back to polite status
  h.els.sample.dispatch("click");
  h.els.run.dispatch("click");
  assert.match(h.els.output.textContent, /Fleet MPG: 8\.00/);
  assert.equal(h.els.output.getAttribute("role"), "status");
  assert.equal(h.els.output.getAttribute("aria-live"), "polite");
  assert.equal(h.els.output.classList.contains("output-error"), false);

  // Copy success announces via #copy-status and clears on edit/reset
  h.els.copy.dispatch("click");
  await new Promise((r) => setImmediate(r));
  assert.equal(h.els["copy-status"].textContent, "Report copied to clipboard.");

  h.els.quarter.value = "2026-Q4";
  h.els.quarter.dispatch("input");
  assert.equal(h.els["copy-status"].textContent, "");

  // Copy rejection announces failure via #copy-status
  h.context.navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  h.els.run.dispatch("click");
  h.els.copy.dispatch("click");
  await new Promise((r) => setImmediate(r));
  assert.equal(h.els["copy-status"].textContent, "Could not copy report to clipboard.");

  h.els.reset.dispatch("click");
  assert.equal(h.els["copy-status"].textContent, "");
  assert.equal(h.els.output.getAttribute("role"), "status");
  assert.equal(h.els.output.getAttribute("aria-live"), "polite");
});

test("SEO lang/title/meta and file dropzone aria-label landmarks are present", () => {
  assert.match(html, /<html lang="en">/);
  assert.match(html, /<title>ifta-mileage-doctor · AamirTechs Tools<\/title>/);
  assert.match(html, /<meta name="description" content="[^"]*IFTA[^"]*">/);
  assert.match(html, /<label for="file">Trips JSON or CSV file/);
  assert.match(html, /<label for="fuel-file">Fuel JSON or CSV file/);
  assert.match(html, /<label for="rates-file">Rates JSON file/);
  assert.match(html, /id="file-dropzone"[^>]*role="region"[^>]*aria-label="Trips file dropzone"/);
  assert.match(html, /id="fuel-file-dropzone"[^>]*role="region"[^>]*aria-label="Fuel file dropzone"/);
  assert.match(html, /id="rates-file-dropzone"[^>]*role="region"[^>]*aria-label="Rates file dropzone"/);
});

test("noscript fallback provides offline Python CLI command and dropzones keep single focus stop", () => {
  assert.match(html, /<noscript>[\s\S]*?python3 ifta_mileage_doctor\.py examples\/trips\.json --fuel examples\/fuel\.json --rates examples\/rates\.json[\s\S]*?<\/noscript>/);
  assert.match(html, /\.dropzone:focus-within\s*\{/);
  assert.doesNotMatch(html, /id="file-dropzone"[^>]*tabindex=/);
  assert.doesNotMatch(html, /id="fuel-file-dropzone"[^>]*tabindex=/);
  assert.doesNotMatch(html, /id="rates-file-dropzone"[^>]*tabindex=/);
});

test("skip link, theme-color, and robots meta tags are present while keeping 2 scripts", () => {
  assert.match(html, /<meta name="robots" content="index, follow">/);
  assert.match(html, /<meta name="theme-color" content="#0b1f3a">/);
  assert.match(html, /<a class="skip-link" href="#main-content">Skip to calculator<\/a>/);
  assert.match(html, /<main id="main-content">/);
  assert.equal(scripts.length, 2);
});

test("interactive controls define high-contrast :focus-visible outline", () => {
  assert.match(html, /button:focus-visible, a:focus-visible, input:focus-visible, textarea:focus-visible, summary:focus-visible \{[^}]*outline: 3px solid #d4a72c;/);
  assert.equal(scripts.length, 2);
});

test("header highlights offline zero-upload mode and JSON/CSV support above the fold", () => {
  assert.match(html, /<header>[\s\S]*?100% offline in your browser[\s\S]*?zero uploads[\s\S]*?<\/header>/);
  assert.equal(scripts.length, 2);
});

test("print stylesheet produces a clean PDF/print report by hiding input chrome", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /@media print\s*\{/);
  assert.match(html, /\.dropzone[\s\S]*display:\s*none\s*!important;/);
  assert.match(html, /@media print\s*\{[\s\S]*\.checkrow,\s*\.buttons,\s*\.shortcut-hint[\s\S]*display:\s*none\s*!important;/);
  assert.match(html, /@media print\s*\{[\s\S]*\.kpi-card\s*\{/);
  assert.doesNotMatch(html, /\.controls\b|\.summary-card\b/);
  assert.match(html, /pre#output\s*\{[^}]*background:\s*#ffffff;/);
  const scriptMatches = html.match(/<script\b(?![^>]*type=["']application\/ld\+json["'])/gi) || [];
  assert.equal(scriptMatches.length, 2);
});

test("setCopyFeedback clears any existing copyResetTimer before scheduling a new one", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "..", "index.html"), "utf8");
  const match = html.match(/function setCopyFeedback\([\s\S]*?\n\}/);
  assert.ok(match, "setCopyFeedback not found");
  const clearIdx = match[0].indexOf("clearTimeout(copyResetTimer)");
  const setIdx = match[0].indexOf("copyResetTimer = setTimeout");
  assert.ok(clearIdx > -1 && setIdx > clearIdx, "clearTimeout must precede setTimeout");
});

test("loader.cancel resets dragDepth so drag-active cannot get stuck", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "..", "index.html"), "utf8");
  const match = html.match(/function attachFileLoader\([\s\S]*?\n\}/);
  assert.ok(match, "attachFileLoader not found");
  assert.match(match[0], /dragDepth:\s*0/);
  assert.match(match[0], /cancel:\s*function\s*\(\)\s*\{[\s\S]*?loader\.dragDepth\s*=\s*0;/);
  assert.doesNotMatch(match[0], /\bvar dragDepth\b/);
});

test("toggling raw-csv invalidates stale report when inputs changed without event", () => {
  const h = harness();
  h.els.run.dispatch("click");
  assert.equal(h.els["download-csv"].disabled, false);
  h.els.quarter.value = "2099-Q4";
  h.els["raw-csv"].checked = true;
  h.els["raw-csv"].dispatch("change");
  assert.equal(h.els["download-csv"].disabled, true);
  assert.equal(h.els.download.disabled, true);
  assert.equal(h.els.copy.disabled, true);
  assert.equal(h.els.output.textContent, "Inputs changed. Run to create a new report.");
});

test("KPI summary strip lists unaccounted fuel states with unknown tax alongside missing rates", () => {
  const h = harness();
  h.els.input.value = JSON.stringify([{ state: "TX", miles: 100 }]);
  h.els.fuel.value = JSON.stringify([{ state: "TX", gallons: 10 }, { state: "OK", gallons: 10 }]);
  h.els.rates.value = JSON.stringify({ TX: 0.2 });
  h.els.run.dispatch("click");
  assert.equal(h.els["kpi-tax"].textContent, "n/a");
  assert.equal(h.els["kpi-tax-note"].textContent, "Missing rate: OK");
});

test("state filter input does not truncate pasted whitespace or invalid codes via maxlength", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /<input type="text" id="state" placeholder="TX"[^>]*>/);
  assert.doesNotMatch(html, /id="state"[^>]*maxlength=/);
});

test("runReport handles falsy or non-string runTool return without throwing", () => {
  for (const bad of [null, undefined, ""]) {
    const h = harness();
    h.context.window.runTool = () => bad;
    h.els.run.dispatch("click");
    assert.equal(h.els.output.textContent, "Could not create a report from these inputs.");
    assert.equal(h.els.output.classList.contains("output-error"), true);
    assert.equal(h.els.download.disabled, true);
    assert.equal(h.els["download-csv"].disabled, true);
    assert.equal(h.els.copy.disabled, true);
  }
});

test("KPI check badge reflects full fleet when filtered by state", () => {
  const h = harness();
  h.els.input.value = JSON.stringify([{ state: "TX", miles: 100 }, { state: "OK", miles: 100 }]);
  h.els.fuel.value = JSON.stringify([{ state: "TX", gallons: 10 }, { state: "OK", gallons: 10 }]);
  h.els.rates.value = JSON.stringify({ TX: 0.2 });
  h.els.state.value = "TX";
  h.els.check.checked = true;
  h.els.run.dispatch("click");
  assert.match(h.els.output.textContent, /CHECK FAILED: missing rate for state\(s\) with miles: OK/);
  assert.equal(h.els["check-badge"].textContent, "CHECK FAILED");
  assert.equal(h.els["check-badge"].classList.contains("fail"), true);
  assert.equal(h.els["check-badge"].classList.contains("pass"), false);

  h.els.input.value = JSON.stringify([{ state: "TX", miles: 100 }]);
  h.els.fuel.value = JSON.stringify([{ state: "TX", gallons: 10 }, { state: "OK", gallons: 10 }]);
  h.els.rates.value = JSON.stringify({ TX: 0.2, OK: 0.19 });
  h.els.json.checked = true;
  h.els.run.dispatch("click");
  assert.equal(h.els["check-badge"].textContent, "CHECK FAILED");
  assert.equal(h.els["check-badge"].classList.contains("fail"), true);
});

test("runReport handles non-string runToolCsv return without throwing", () => {
  for (const bad of [{}, 42, false]) {
    const h = harness();
    h.context.window.runToolCsv = () => bad;
    h.els.run.dispatch("click");
    assert.equal(h.els.download.disabled, false);
    assert.equal(h.els["download-csv"].disabled, true);
    assert.equal(h.els.copy.disabled, false);
  }
});

test("Copy report catches synchronous clipboard.writeText throw", () => {
  const h = harness();
  h.context.navigator = {
    clipboard: {
      writeText() { throw new Error("SecurityError"); }
    }
  };
  h.els.run.dispatch("click");
  h.els.copy.dispatch("click");
  assert.equal(h.els.copy.textContent, "Copy failed");
  assert.equal(h.els["copy-status"].textContent, "Could not copy report to clipboard.");
});

test("file loader fails cleanly when FileReader yields null or undefined result", () => {
  for (const bad of [null, undefined]) {
    const h = harness();
    h.context.FileReader = class {
      readAsArrayBuffer() {
        this.result = bad;
        this.onload();
      }
    };
    h.els.file.dispatch("change", { target: { files: [{ name: "trips.json" }] } });
    assert.equal(h.els.input.value, "");
    assert.equal(h.els["file-status"].textContent, "Read failed");
    assert.equal(h.els.run.disabled, false);
    assert.equal(h.els.download.disabled, true);
  }
});

test("local offline Python CLI verification panel is present and keeps 2 scripts", () => {
  assert.match(html, /<details id="local-verify-details" class="preview-box">/);
  assert.doesNotMatch(html, /<details id="local-verify-details"[^>]*hidden/);
  assert.match(html, /python3 ifta_mileage_doctor\.py examples\/trips\.csv --fuel examples\/fuel\.csv --rates examples\/rates\.json --check/);
  assert.match(html, /python3 ifta_mileage_doctor\.py examples\/trips\.json --fuel examples\/fuel\.json --rates examples\/rates\.json --format csv/);
  assert.match(html, /@media print[\s\S]*#local-verify-details/);
  const scriptMatches = html.match(/<script\b(?![^>]*type=["']application\/ld\+json["'])/gi) || [];
  assert.equal(scriptMatches.length, 2);
});

test("runReport uses pyTrim for state check so Python-only whitespace skips extra fleet run", () => {
  for (const ws of ["\u001c", "\u001d", "\u001e", "\u001f", "\u0085"]) {
    const h = harness();
    h.els.input.value = JSON.stringify([{ state: "TX", miles: 100 }]);
    h.els.fuel.value = JSON.stringify([{ state: "TX", gallons: 10 }]);
    h.els.rates.value = JSON.stringify({ TX: 0.2 });
    h.els.state.value = ws;
    h.els.check.checked = true;
    const origRunTool = h.context.window.runTool;
    let calls = 0;
    h.context.window.runTool = function () {
      calls += 1;
      return origRunTool.apply(this, arguments);
    };
    h.els.run.dispatch("click");
    assert.equal(calls, 2, `Expected 2 runTool calls (report + JSON summary) for U+${ws.charCodeAt(0).toString(16).toUpperCase()}, got ${calls}`);
    assert.equal(h.els["check-badge"].textContent, "CHECK PASSED");
  }
});

test("structured text inputs disable spellcheck and autocomplete without truncating state", () => {
  for (const id of ["input", "fuel", "rates", "quarter", "state"]) {
    assert.match(html, new RegExp(`<[^>]*id="${id}"[^>]*spellcheck="false"[^>]*>`));
  }
  for (const id of ["quarter", "state"]) {
    assert.match(html, new RegExp(`<input[^>]*id="${id}"[^>]*autocomplete="off"[^>]*>`));
  }
  assert.match(html, /<input[^>]*id="state"[^>]*autocapitalize="characters"[^>]*>/);
  assert.doesNotMatch(html, /id="state"[^>]*maxlength=/);
});

test("structured textareas and filter inputs disable mobile autocorrect and JSON/CSV autocapitalize", () => {
  for (const id of ["input", "fuel", "rates"]) {
    assert.match(html, new RegExp(`<textarea[^>]*id="${id}"[^>]*autocapitalize="off"[^>]*>`));
    assert.match(html, new RegExp(`<textarea[^>]*id="${id}"[^>]*autocorrect="off"[^>]*>`));
  }
  for (const id of ["quarter", "state"]) {
    assert.match(html, new RegExp(`<input[^>]*id="${id}"[^>]*autocorrect="off"[^>]*>`));
  }
});
