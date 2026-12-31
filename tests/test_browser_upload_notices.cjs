"use strict";
const {readFileSync}=require("node:fs");
const {join}=require("node:path");
const vm=require("node:vm");
const assert=require("node:assert/strict");
const {test,afterEach}=require("node:test");

const html=readFileSync(process.env.IFTA_HTML||join(__dirname,"..","index.html"),"utf8");
const marker='var inputEl = document.getElementById("input");';
const start=html.indexOf(marker),end=html.indexOf("</script>",start);
assert.ok(start>=0&&end>start);
const ui=html.slice(start,end);
let prohibitedCalls=0;
function outsideScope(){prohibitedCalls++;throw new Error("calculation/export outside fixture");}
afterEach(()=>assert.equal(prohibitedCalls,0,"no calculation, copy, export or Blob invocation"));
function harness(){
  const fileIds=new Set(["file","fuel-file","rates-file"]),elements=new Map(),readers=[];
  class Element{
    constructor(id){
      this.id=id;this._value="";this.files=[];this.textContent="";this.checked=false;this.disabled=false;
      this.listeners=new Map();const classes=new Set();
      this.classList={add:v=>classes.add(v),remove:v=>classes.delete(v),contains:v=>classes.has(v)};
    }
    get value(){return this._value;}
    set value(v){this._value=v;if(v===""&&fileIds.has(this.id))this.files=[];}
    addEventListener(name,fn){const list=this.listeners.get(name)||[];list.push(fn);this.listeners.set(name,list);}
    emit(name,details={}){
      const event={target:this,preventDefault(){},...details};
      for(const fn of this.listeners.get(name)||[])fn(event);
      return event;
    }
  }
  function get(id){if(!elements.has(id))elements.set(id,new Element(id));return elements.get(id);}
  class Reader{
    constructor(){readers.push(this);}
    readAsArrayBuffer(f){if(f.failSync)throw new Error("synthetic read failure");}
    success(text="name,label\nsample,placeholder"){this.result=text;this.onload();}
    fail(){this.onerror();}
    abort(){this.onabort();}
  }
  vm.runInNewContext(ui,{
    document:{getElementById:get,createElement:outsideScope},
    FileReader:Reader,Blob:outsideScope,URL:{createObjectURL:outsideScope,revokeObjectURL:outsideScope},
    navigator:{clipboard:{writeText:outsideScope}},
    window:{runTool:outsideScope,runToolCsv:outsideScope,exportMeta:outsideScope},
    SAMPLE_TRIPS:"placeholder-a",SAMPLE_FUEL:"placeholder-b",SAMPLE_RATES:"placeholder-c"
  });
  return {
    get,notice:()=>get("output").textContent,local:id=>get(id+"-status").textContent,
    select(id,file={}){get(id).files=[file];get(id).emit("change");return readers.at(-1);},
    clear(id){get(id).files=[];get(id).emit("change");},
    edit(id,text){get(id).value=text;get(id).emit("input");},
    drop(id,file){const el=get(id+"-dropzone");el.emit("dragenter");assert.equal(el.classList.contains("drag-active"),true);
      el.emit("drop",{dataTransfer:{files:[file]}});assert.equal(el.classList.contains("drag-active"),false);return readers.at(-1);},
    buttons(pending){assert.equal(get("run").disabled,pending);for(const id of ["download","download-csv","copy"])assert.equal(get(id).disabled,true,id);}
  };
}
const failure=name=>new RegExp("Could not read "+name+" file");
const pending=name=>new RegExp("Reading "+name+" file");
const cancelled=name=>new RegExp("File read cancelled.*Paste "+name);

for(const outcome of ["fail","abort","clear"]){
  test("interleaved read "+outcome+" keeps independent output and inline error while another completes",()=>{
    const h=harness(),a=h.select("fuel-file",{name:"fixture-a.csv"}),b=h.select("rates-file",{name:"fixture-b.json"});
    if(outcome==="clear")h.clear("fuel-file");else a[outcome]();
    const expected=outcome==="clear"?cancelled("fuel"):failure("fuel");
    const local=outcome==="clear"?"Read cancelled":"Read failed";
    assert.equal(h.local("fuel-file"),local);
    assert.match(h.notice(),expected);assert.match(h.notice(),pending("rates"));h.buttons(true);
    b.success();a.success("late ignored");
    assert.match(h.notice(),expected);assert.doesNotMatch(h.notice(),pending("rates"));
    assert.equal(h.local("fuel-file"),local);assert.equal(h.local("rates-file"),"Loaded: fixture-b.json");
    assert.equal(h.get("fuel").value,"");h.buttons(false);
    h.edit("quarter","placeholder");assert.match(h.notice(),expected);
    h.edit("fuel","replacement");assert.doesNotMatch(h.notice(),expected);assert.equal(h.local("fuel-file"),"");
    assert.match(h.notice(),/Run to create/);
  });
}
test("all simultaneous reads and individual failures remain visible",()=>{
  const h=harness(),a=h.select("file"),b=h.select("fuel-file"),c=h.select("rates-file");
  for(const name of ["trips","fuel","rates"])assert.match(h.notice(),pending(name));
  a.fail();b.abort();c.success();
  assert.match(h.notice(),failure("trips"));assert.match(h.notice(),failure("fuel"));h.buttons(false);
  h.edit("input","new");assert.doesNotMatch(h.notice(),failure("trips"));assert.match(h.notice(),failure("fuel"));
  h.select("fuel-file").success();assert.doesNotMatch(h.notice(),failure("fuel"));assert.match(h.notice(),/Run to create/);
});
test("sync read error remains until retry; sample clears every notice",()=>{
  const h=harness();h.select("fuel-file",{failSync:true});h.select("rates-file").abort();
  assert.match(h.notice(),failure("fuel"));assert.match(h.notice(),failure("rates"));
  const retry=h.select("fuel-file");assert.doesNotMatch(h.notice(),failure("fuel"));
  assert.match(h.notice(),failure("rates"));assert.match(h.notice(),pending("fuel"));
  h.get("sample").emit("click");retry.success("late ignored");
  assert.doesNotMatch(h.notice(),/Could not read|Reading .* file|File read cancelled/);
  assert.match(h.notice(),/Run to create/);assert.equal(h.get("fuel").value,"placeholder-b");
  for(const id of ["file","fuel-file","rates-file"])assert.equal(h.local(id),"");
  h.buttons(false);
});
test("ordinary simultaneous reads and manual edit remain independently race-safe",()=>{
  const h=harness(),a=h.select("file"),b=h.select("fuel-file"),c=h.select("rates-file");
  h.edit("input","manual");a.success("ignored");b.success("ordinary-b");
  assert.equal(h.get("input").value,"manual");assert.equal(h.get("fuel").value,"ordinary-b");
  h.buttons(true);assert.match(h.notice(),pending("rates"));c.success("ordinary-c");
  assert.equal(h.get("rates").value,"ordinary-c");h.buttons(false);
  assert.equal(h.notice(),"Inputs changed. Run to create a new report.");
});
test("replacing a selection ignores old success and old error",()=>{
  const h=harness(),old=h.select("file"),fresh=h.select("file");
  old.fail();old.success("obsolete");assert.match(h.notice(),pending("trips"));h.buttons(true);
  fresh.success("latest");assert.equal(h.get("input").value,"latest");
  assert.equal(h.notice(),"Inputs changed. Run to create a new report.");h.buttons(false);
});
test("owner drag-and-drop keeps local status and only clears its own notice on retry",()=>{
  const h=harness(),a=h.drop("fuel-file",{name:"fixture.csv"}),b=h.select("rates-file",{name:"fixture.json"});
  assert.equal(h.local("fuel-file"),"Reading fixture.csv…");
  a.fail();b.success("placeholder result");
  assert.equal(h.local("fuel-file"),"Read failed");assert.equal(h.local("rates-file"),"Loaded: fixture.json");
  assert.match(h.notice(),failure("fuel"));a.success("ignored old drop");
  const retry=h.drop("fuel-file",{name:"retry.csv"});
  assert.doesNotMatch(h.notice(),failure("fuel"));assert.match(h.notice(),pending("fuel"));
  retry.success("placeholder retry");assert.equal(h.local("fuel-file"),"Loaded: retry.csv");
  assert.equal(h.get("fuel").value,"placeholder retry");h.buttons(false);assert.match(h.notice(),/Run to create/);
});
test("owner clear-all resets every local and global notice and ignores late callbacks",()=>{
  const h=harness(),a=h.select("file"),b=h.drop("fuel-file",{name:"fixture.csv"});
  a.abort();assert.match(h.notice(),failure("trips"));
  h.get("reset").emit("click");b.success("late ignored");
  for(const id of ["file","fuel-file","rates-file"])assert.equal(h.local(id),"");
  for(const id of ["input","fuel","rates"])assert.equal(h.get(id).value,"");
  assert.match(h.notice(),/Cleared all inputs/);h.buttons(false);
});
