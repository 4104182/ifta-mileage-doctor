"use strict";
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const {test} = require("node:test");

// Pure browser-core input validation, with intentionally fictional labels.
// No real rates or tax computation assertions are used.
const html=readFileSync(process.env.IFTA_HTML || join(__dirname,"..","index.html"),"utf8");
const core=html.match(/<script id="core">([\s\S]*?)<\/script>/)[1];
const context=vm.createContext({window:{}});
vm.runInContext(core,context);
const run=(overrides={})=>{
  const options={fuelText:'[{"state":"AA","gallons":5},{"state":"BB","gallons":5}]',
    ratesText:'{"AA":"0.1","BB":"0.2"}',json:true,...overrides};
  const trips=overrides.tripsText || '[{"state":"AA","miles":20},{"state":"BB","miles":30}]';
  return context.window.runTool(trips,options);
};
for(const [name,rates] of [
 ["map folded",'{"AA":"0.1"," aa ":"0.2","BB":"0.3"}'],
 ["map folded escape",'{"aa":"0.1","\\u0041A":"0.2","BB":"0.3"}'],
 ["wrapped map",'{"rates":{" aa ":"0.1","AA":"0.2"}}'],
 ["list exact",'[{"state":"AA","rate":"0.1"},{"state":"AA","rate":"0.1"}]'],
 ["list folded",'[{"state":"aa","rate":"0.1"},{"state":" AA ","rate":"0.2"}]'],
 ["wrapped list",'{"rates":[{"state":"AA","rate":"0.1"},{"state":"aa","rate":"0.2"}]}']
]) {
 test("reject ambiguous normalized labels: "+name,()=>{
  assert.equal(run({ratesText:rates}),"error: rates: duplicate normalized state code AA\n");
 });
}
for(const [name,overrides] of [
 ["trips overflow",{tripsText:'[{"state":"AA","miles":1e309}]'}],
 ["fuel overflow",{fuelText:'[{"state":"AA","gallons":-1e309}]'}],
 ["map overflow",{ratesText:'{"AA":1e309,"BB":"0.2"}'}],
 ["list overflow",{ratesText:'[{"state":"AA","rate":-1e309},{"state":"BB","rate":"0.2"}]'}]
]) {
 test("unsupported numeric range returns input error: "+name,()=>{
  let result;
  assert.doesNotThrow(()=>{result=run(overrides);});
  assert.match(result,/^error: .+ is outside the supported finite number range\n$/);
 });
}
for (const number of ["NaN","Infinity","-Infinity"]) {
 test("existing nonfinite string rejection retained: "+number,()=>{
  assert.match(run({tripsText:JSON.stringify([{state:"AA",miles:number}])}),/^error: .+ is not a valid number:/);
 });
}
test("valid normalized labels in a map or list remain accepted",()=>{
  const map=run({ratesText:'{" aa ":"0.1","Bb":"0.2"}'});
  const list=run({ratesText:'[{"state":"AA","rate":"0.1"},{"state":" bb ","rate":"0.2"}]'});
  assert.ok(!map.startsWith("error:")); assert.equal(list,map);
});
test("repeated trip and fuel labels remain valid inputs",()=>{
  const result=run({
    tripsText:'[{"state":"aa","miles":"10"},{"state":" AA ","miles":"10"},{"state":"BB","miles":"30"}]',
    fuelText:'[{"state":"AA","gallons":"2"},{"state":" aa ","gallons":"3"},{"state":"BB","gallons":"5"}]'
  });
  assert.ok(!result.startsWith("error:")); assert.equal(result,run());
});

for (const [name, state] of [
 ["eszett", "\u00df"],
 ["long s", "\u017fa"],
 ["kelvin sign", "c\u212a"]
]) {
 test("reject non-ASCII state code before uppercasing: " + name, () => {
  const result = run({ tripsText: JSON.stringify([{ state, miles: "10" }]) });
  assert.match(result, /^error: trip 0: state must be a two-letter code, got /);
 });
}

test("JSON field presence checks use own properties rather than prototype lookup", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "..", "index.html"), "utf8");
  assert.match(html, /function hasOwn\(obj, key\)/);
  assert.doesNotMatch(html, /"(state|miles|gallons|rate|rates)" in (raw|data)/);
  assert.doesNotMatch(html, /\bkey in data\b/);
});

test("state and fleet_total_miles lookups use hasOwn", () => {
  const html = require("fs").readFileSync(require("path").join(__dirname, "..", "index.html"), "utf8");
  assert.doesNotMatch(html, /\bstate in ratesByState\b/);
  assert.doesNotMatch(html, /"fleet_total_miles" in result/);
  assert.doesNotMatch(html, /\bcode in result\.states\b/);
});

test("rejects duplicate JSON object members matching Python CLI", () => {
  const dupTrip = run({ tripsText: '[{"state":"TX","miles":100,"miles":200}]' });
  assert.match(dupTrip, /^error: trips: duplicate JSON object member\n$/);

  const dupRate = run({ ratesText: '{"TX":0.20,"TX":0.30}' });
  assert.match(dupRate, /^error: rates: duplicate JSON object member\n$/);

  const dupEscapedRate = run({ ratesText: '{"TX":0.20,"\\u0054X":0.30}' });
  assert.match(dupEscapedRate, /^error: rates: duplicate JSON object member\n$/);

  const siblingKeysOk = run({
    tripsText: '[{"state":"TX","miles":400},{"state":"OK","miles":400}]',
  });
  assert.doesNotMatch(siblingKeysOk, /^error:/);
});

test("rejects values exceeding Python 28-digit Decimal quantize precision and extreme exponents", () => {
  const fuel = JSON.stringify([{ state: "TX", gallons: 10 }]);
  const rates = JSON.stringify({ TX: 0.2 });

  const okAtLimit = run({
    tripsText: JSON.stringify([{ state: "TX", miles: "1e25" }]),
    fuelText: fuel,
    ratesText: rates,
  });
  assert.doesNotMatch(okAtLimit, /^error:/);

  const overLimit = run({
    tripsText: JSON.stringify([{ state: "TX", miles: "1e27" }]),
    fuelText: fuel,
    ratesText: rates,
  });
  assert.match(overLimit, /^error: numeric input exceeds supported arithmetic limits\n$/);

  const hugeExp = run({
    tripsText: JSON.stringify([{ state: "TX", miles: "1e1000000" }]),
    fuelText: fuel,
    ratesText: rates,
  });
  assert.match(hugeExp, /^error: numeric input exceeds supported arithmetic limits\n$/);
});

test("rejects extreme exponent spans when adding decimal values", () => {
  const fuel = JSON.stringify([{ state: "TX", gallons: 10 }]);
  const rates = JSON.stringify({ TX: 0.2 });

  const okSpan = run({
    tripsText: JSON.stringify([
      { state: "TX", miles: "1e25" },
      { state: "TX", miles: "1e-25" },
    ]),
    fuelText: fuel,
    ratesText: rates,
  });
  assert.doesNotMatch(okSpan, /^error:/);

  const extremeSpan = run({
    tripsText: JSON.stringify([
      { state: "TX", miles: "1e10000" },
      { state: "TX", miles: "1e-10000" },
    ]),
    fuelText: fuel,
    ratesText: rates,
  });
  assert.match(extremeSpan, /^error: numeric input exceeds supported arithmetic limits\n$/);
});

test("normalizes negative zero string rates to positive zero matching Python CLI", () => {
  const fromDict = run({
    tripsText: JSON.stringify([{ state: "TX", miles: 100 }]),
    fuelText: JSON.stringify([{ state: "TX", gallons: 10 }]),
    ratesText: '{"TX":"-0.00"}',
    json: true,
  });
  assert.equal(JSON.parse(fromDict).states.TX.rate, "0.00");

  const fromList = run({
    tripsText: JSON.stringify([{ state: "TX", miles: 100 }]),
    fuelText: JSON.stringify([{ state: "TX", gallons: 10 }]),
    ratesText: '[{"state":"TX","rate":"-0"}]',
    json: true,
  });
  assert.equal(JSON.parse(fromList).states.TX.rate, "0.00");
});

test("normalizes negative zero tax_due to positive zero matching Python CLI", () => {
  const out = run({
    tripsText: JSON.stringify([
      { state: "TX", miles: 100 },
      { state: "OK", miles: 100 },
    ]),
    fuelText: JSON.stringify([
      { state: "TX", gallons: 10 },
      { state: "OK", gallons: 30 },
    ]),
    ratesText: '{"TX":"0.20","OK":"0.00"}',
    json: true,
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.states.OK.net_gallons, "-10.00");
  assert.equal(parsed.states.OK.tax_due, "0.00");

  const filtered = run({
    tripsText: JSON.stringify([
      { state: "TX", miles: 100 },
      { state: "OK", miles: 100 },
    ]),
    fuelText: JSON.stringify([
      { state: "TX", gallons: 10 },
      { state: "OK", gallons: 30 },
    ]),
    ratesText: '{"TX":"0.20","OK":"0.00"}',
    state: "OK",
    json: true,
  });
  assert.equal(JSON.parse(filtered).grand_total_tax, "0.00");
});

test("normalizes blank quarter labels to null and trims non-empty quarter matching Python CLI", () => {
  const base = {
    tripsText: JSON.stringify([{ state: "TX", miles: 100 }]),
    fuelText: JSON.stringify([{ state: "TX", gallons: 10 }]),
    ratesText: '{"TX":"0.20"}',
  };
  assert.equal(JSON.parse(run({ ...base, quarter: "", json: true })).quarter, null);
  assert.equal(JSON.parse(run({ ...base, quarter: "   ", json: true })).quarter, null);
  assert.equal(run({ ...base, quarter: "   ", json: false }).split("\n")[0], "IFTA quarterly return");
  assert.equal(JSON.parse(run({ ...base, quarter: "  2026-Q3  ", json: true })).quarter, "2026-Q3");
});

test("rejects BOM-prefixed numeric strings matching Python CLI", () => {
  const out = run({ tripsText: JSON.stringify([{ state: "AA", miles: "\ufeff10" }, { state: "BB", miles: 30 }]) });
  assert.match(out, /^error: .*miles is not a valid number/);
});

test("parseState matches Python str.strip() on U+FEFF and U+0085", () => {
  for (const bad of ["\ufeffAA", "AA\ufeff", "\ufeff AA"]) {
    const out = run({ tripsText: JSON.stringify([{ state: bad, miles: 20 }, { state: "BB", miles: 30 }]) });
    assert.match(out, /^error: .*state must be a two-letter code/);
  }
  const ok = run({ tripsText: JSON.stringify([{ state: "\u0085AA", miles: 20 }, { state: "BB", miles: 30 }]) });
  assert.equal(JSON.parse(ok).total_miles, "50.00");
});

test("quarter and state filter match Python str.strip() on U+FEFF and U+0085", () => {
  assert.equal(JSON.parse(run({ quarter: "\u0085" })).quarter, null);
  assert.equal(JSON.parse(run({ quarter: "\ufeff2026-Q3" })).quarter, "\ufeff2026-Q3");
  assert.match(run({ state: "\ufeff" }), /^error: --state: state must be a two-letter code/);
  assert.equal(JSON.parse(run({ state: "\u0085AA" })).total_miles, "20.00");
});
