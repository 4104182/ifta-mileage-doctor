"use strict";
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const {test} = require("node:test");

// Synthetic DOM/FileReader/Blob stubs. Executes the actual inline browser
// scripts, with deterministic delayed file callbacks and no network.
const html = readFileSync(process.env.IFTA_HTML || join(__dirname, "..", "index.html"), "utf8");
const scripts = [...html.matchAll(/<script(?![^>]*type=["']application\/ld\+json["'])(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(match => match[1]);
assert.equal(scripts.length, 2);
function harness() {
  class Element {
    constructor(id, textContent = "") {
      this.id = id; this._value = ""; this.textContent = textContent;
      this.checked = false; this.disabled = false;
      this.files = []; this.listeners = new Map();
    }
    get value() { return this._value; }
    set value(val) {
      this._value = val;
      if (this.id === "file" && val === "") this.files = [];
    }
    addEventListener(event, fn) {
      const list = this.listeners.get(event) || [];
      list.push(fn); this.listeners.set(event, list);
    }
    dispatch(event) {
      for (const listener of this.listeners.get(event) || []) listener({target: this});
    }
  }
  const els = Object.fromEntries(
    ["file","input","fuel","rates","quarter","state","check","json","output","run","sample","download","download-csv"]
      .map(id => [id, new Element(id)])
  );
  els.download.disabled = /<button\b[^>]*id="download"[^>]*\bdisabled\b/.test(html);
  els["download-csv"].disabled = /<button\b[^>]*id="download-csv"[^>]*\bdisabled\b/.test(html);
  els.output.textContent = "Your IFTA return will appear here.";
  const readers = [], downloads = [], blobs = new Map(); let nextURL = 0;
  class Reader {
    constructor() { readers.push(this); }
    readAsArrayBuffer(file) { if (file.failSync) throw new Error("mock read failure"); this.file = file; }
    finish(text) { this.result = text; if (this.onload) this.onload(); }
    fail() { if (this.onerror) this.onerror(); }
    abort() { if (this.onabort) this.onabort(); }
  }
  const document = {
    getElementById: id => els[id],
    createElement(name) {
      assert.equal(name, "a");
      return {click() {downloads.push({name: this.download, bytes: blobs.get(this.href)});}};
    }
  };
  const context = {
    window: {}, document, FileReader: Reader,
    Blob: class { constructor(parts) { this.bytes = parts.join(""); } },
    URL: {
      createObjectURL(blob) { const url = "fixture:blob:" + ++nextURL; blobs.set(url, blob.bytes); return url; },
      revokeObjectURL(url) { blobs.delete(url); },
    }
  };
  vm.createContext(context); scripts.forEach(script => vm.runInContext(script, context));
  function click(id) { els[id].dispatch("click"); } // Exposes handler guards even on disabled buttons.
  function edit(id, value, event = "input") {
    if (typeof value === "boolean") els[id].checked = value; else els[id].value = value;
    els[id].dispatch(event);
  }
  function loadFile(file = {}) { els.file.files = [file]; els.file.dispatch("change"); return readers.at(-1); }
  function seed() {
    // Fictional codes/rates: this tests report lifecycle rather than tax calculations.
    edit("input", '[{"state":"AA","miles":20},{"state":"BB","miles":30}]');
    edit("fuel", '[{"state":"AA","gallons":5},{"state":"BB","gallons":5}]');
    edit("rates", '{"AA":"0.10","BB":"0.20"}');
  }
  function expected() {
    return context.window.runTool(els.input.value, {fuelText:els.fuel.value, ratesText:els.rates.value,
      quarter:els.quarter.value, state:els.state.value, check:els.check.checked, json:els.json.checked});
  }
  function runValid() {
    seed(); click("run");
    const bytes = expected();
    assert.equal(els.output.textContent, bytes.replace(/\n$/, ""));
    assert.equal(els.download.disabled, false);
    return bytes;
  }
  function noDownload() {
    const before = downloads.length; click("download"); assert.equal(downloads.length, before);
    assert.equal(els.download.disabled, true);
  }
  return {els, context, readers, downloads, click, edit, loadFile, seed, expected, runValid, noDownload};
}
test("empty/unrun and sample-loaded states cannot export a placeholder", () => {
  const h=harness(); h.noDownload(); h.runValid(); h.click("sample"); h.noDownload();
});
for (const [id,value,event] of [
  ["input",'[]',"input"],["fuel",'[]',"input"],["rates",'{}',"input"],["quarter","fictional-label","input"],
  ["state","AA","input"],["check",true,"change"],["json",true,"change"]
]) {
  test(id + ": edit invalidates prior report and blocks download", () => {
    const h=harness(); h.runValid(); h.edit(id,value,event);
    assert.match(h.els.output.textContent,/Run to create/);
    h.noDownload();
  });
}
test("input changed without event cannot export the cached result", () => {
  const h=harness(); h.runValid(); h.els.quarter.value="other"; h.noDownload();
});
test("ordinary text and JSON report bytes unchanged through export", () => {
  const h=harness(); const text=h.runValid(); h.click("download");
  assert.deepEqual(h.downloads.at(-1),{name:"ifta-mileage-doctor-report.txt",bytes:text});
  h.edit("json",true,"change"); h.click("run");
  const json=h.expected(); h.click("download"); assert.equal(h.downloads.at(-1).bytes,json);
  assert.equal(h.els.output.textContent,json.replace(/\n$/,""));
});
test("failed report cannot export an error or previous report",()=>{
  const h=harness(); h.runValid(); h.edit("input","["); h.click("run");
  assert.match(h.els.output.textContent,/^error:/); h.noDownload();
});
test("unexpected calculation exception cannot preserve an older export",()=>{
  const h=harness(); h.runValid();
  h.context.window.runTool=()=>{throw new Error("synthetic failure");};
  h.click("run"); assert.match(h.els.output.textContent,/Could not create/); h.noDownload();
});
test("a legitimate --check failure remains an exportable current report",()=>{
  const h=harness(); h.seed(); h.edit("rates",'{"AA":"0.10"}'); h.edit("check",true,"change");
  h.click("run"); assert.match(h.els.output.textContent,/CHECK FAILED:/);
  assert.equal(h.els.download.disabled,false); h.click("download");
  assert.equal(h.downloads.at(-1).bytes,h.expected());
});
test("new file selection invalidates report and blocks Run until completion",()=>{
  const h=harness(); h.runValid(); const read=h.loadFile();
  assert.equal(h.els.run.disabled,true); assert.equal(h.els.input.value,""); h.noDownload();
  h.click("run"); assert.match(h.els.output.textContent,/Reading trips file/); h.noDownload();
  const input='[{"state":"AA","miles":17}]'; read.finish(input);
  assert.equal(h.els.input.value,input); assert.equal(h.els.run.disabled,false); h.noDownload();
  h.click("run"); assert.equal(h.els.output.textContent,h.expected().replace(/\n$/,"")); assert.equal(h.els.download.disabled,false);
});
test("old file callback cannot override newer file selection or its output",()=>{
  const h=harness(); h.seed();
  const old=h.loadFile(), newer=h.loadFile(); old.finish("stale");
  assert.equal(h.els.input.value,""); assert.equal(h.els.run.disabled,true);
  newer.finish('[{"state":"AA","miles":12}]');
  h.click("run"); const report=h.els.output.textContent;
  old.finish("stale again"); old.fail(); old.abort();
  assert.notEqual(h.els.input.value,"stale again"); assert.equal(h.els.output.textContent,report);
});
test("pending earlier file cannot overwrite manual text, sample or new report",()=>{
  for (const choice of ["manual","sample"]) {
    const h=harness(); h.seed(); const old=h.loadFile();
    if (choice==="manual") h.edit("input",'[{"state":"AA","miles":21}]');
    else h.click("sample");
    const value=h.els.input.value;
    old.finish("old"); old.fail(); old.abort();
    assert.equal(h.els.input.value,value); assert.equal(h.els.run.disabled,false); h.noDownload();
  }
});
test("failed/aborted/synchronously rejected files cannot reuse earlier trips",()=>{
  for(const type of ["error","abort","sync"]) {
    const h=harness(); h.runValid(); const read=h.loadFile({failSync:type==="sync"});
    if(type==="error")read.fail(); if(type==="abort")read.abort();
    assert.equal(h.els.input.value,""); assert.equal(h.els.run.disabled,false);
    assert.match(h.els.output.textContent,/Could not read/); h.noDownload();
  }
});
test("another field changing during file read does not apply stale report or cancel current file",()=>{
  const h=harness(); h.seed(); const current=h.loadFile(); h.edit("quarter","new");
  assert.equal(h.els.run.disabled,true); h.noDownload();
  current.finish('[{"state":"AA","miles":25}]'); assert.match(h.els.input.value,/25/);
  h.click("run"); assert.equal(h.els.output.textContent,h.expected().replace(/\n$/,""));
});
test("clearing pending file selection ignores late callback",()=>{
  const h=harness(); h.runValid(); const read=h.loadFile(); h.els.file.files=[]; h.els.file.dispatch("change");
  read.finish("old"); assert.equal(h.els.input.value,""); assert.equal(h.els.run.disabled,false); h.noDownload();
});
