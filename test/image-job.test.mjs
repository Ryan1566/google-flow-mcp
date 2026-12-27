import test from "node:test";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {existsSync} from "node:fs";
import {mkdtemp,readFile,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {FlowBrowserAdapter,promptControl,submitControl} from "../dist/src/flow-adapter.js";
test("Flow composer ignores captcha, waits for delayed second result and clicks once", async t=>{
 const executablePath=[process.env.ProgramFiles,process.env["ProgramFiles(x86)"]].filter(Boolean).flatMap(p=>["Google/Chrome/Application/chrome.exe","Microsoft/Edge/Application/msedge.exe"].map(n=>join(p,n))).find(existsSync);
 const browser=await chromium.launch({executablePath,headless:true});
 t.after(()=>browser.close());
 const page=await browser.newPage();
 const projectUrl="https://flow.google.com/project/test";
 await page.route("**/*",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:`
 <button>Add asset</button><form onsubmit="return false"><textarea placeholder="Prompt"></textarea>
 <textarea hidden name="g-recaptcha-response"></textarea><button onclick="window.clicks=(window.clicks||0)+1">开始生成</button>
 <button onclick="window.wrong=true">Create project</button></form><input role="textbox" type="password"><button>Generate</button>`}));
 await page.goto(projectUrl);
 const flow=new FlowBrowserAdapter({});
 flow.ensurePage=async()=>page;
 page.waitForTimeout=async()=>{};
 let polls=0;
 flow.inspectMedia=async()=>[...Array(Math.min(2,polls++))].map((_,i)=>({kind:"image",tileId:"t"+i}));
 flow.downloadMedia=async({mediaId})=>({path:mediaId,bytes:3000});
 const out=await flow.runImageJob({projectUrl,prompt:"test",fileName:"out.png",downloadAllCandidates:true});
 assert.equal(out.downloads.length,2);
 assert.equal(out.state,"submitted");
 assert.deepEqual(await page.evaluate(()=>[window.clicks,!!window.wrong,...Array.from(document.querySelectorAll("textarea")).map(x=>x.value)]),[1,false,"test",""]);
 await page.evaluate(()=>document.querySelector("form").insertAdjacentHTML("beforeend","<button>Generate</button>"));
 const box=await promptControl(page);
 await assert.rejects(submitControl(page,box),/Ambiguous/);
});

const projectRoot=fileURLToPath(new URL("..",import.meta.url));
const chromeExecutable=[process.env.ProgramFiles,process.env["ProgramFiles(x86)"]].filter(Boolean).flatMap(p=>["Google/Chrome/Application/chrome.exe","Microsoft/Edge/Application/msedge.exe"].map(n=>join(p,n))).find(existsSync);

function fixtureHtml({models=["Nano Banana 2","Nano Banana 3"],initial={model:"Nano Banana 2",aspect:"16:9",resolution:"1K",thinking:"low",count:"x4"},resetOnUpload=false,confirmAttachment=true,settingsTrace=false}={}){
 const aspects=["1:1","16:9","9:16"];
 const modelButtons=models.map(model=>`<button type="button" data-setting="model" data-value="${model}">${model}</button>`).join("");
 const aspectButtons=aspects.map(aspect=>`<button type="button" data-setting="aspect" data-value="${aspect}">${aspect}</button>`).join("");
 const resolutionButtons=["1K","2K"].map(resolution=>`<button type="button" data-setting="resolution" data-value="${resolution}">${resolution}</button>`).join("");
 const thinkingButtons=["low","medium","high","deep"].map(thinking=>`<button type="button" data-setting="thinking" data-value="${thinking}">${thinking}</button>`).join("");
 const countButtons=["x1","x2","x3","x4"].map(count=>`<button type="button" data-setting="count" data-value="${count}">${count}</button>`).join("");
 const stateJson=JSON.stringify(initial).replace(/</g,"\\u003c");
 return `<!doctype html><html><body>
<button id="settings-trigger" type="button" onclick="togglePanel()"></button>
<div id="settings-panel" role="dialog" style="display:none">
 <button id="model-btn" type="button"></button>
 <div id="model-options">${modelButtons}</div>
 <button id="aspect-btn" type="button"></button>
 <div id="aspect-options">${aspectButtons}</div>
 <div id="resolution-options">${resolutionButtons}</div>
 <div id="thinking-options">${thinkingButtons}</div>
 <div id="count-options">${countButtons}</div>
</div>
<form onsubmit="return false">
 <button type="button">Add asset</button>
 <button id="upload-btn" type="button" onclick="document.getElementById('file-input').click()">Upload image</button>
 <input id="file-input" type="file" style="position:fixed;left:-10000px;top:-10000px" onchange="handleUpload(this)">
 <div id="chips"></div>
 <textarea placeholder="Prompt"></textarea>
 <button type="button" onclick="window.clicks=(window.clicks||0)+1">开始生成</button>
</form>
<script>
window.clicks=0;
window.uploads=[];
if(${JSON.stringify(settingsTrace)})window.settingsTrace=[];
const state=${stateJson};
const resetOnUpload=${JSON.stringify(resetOnUpload)};
const confirmAttachment=${JSON.stringify(confirmAttachment)};
const traceSettings=${JSON.stringify(settingsTrace)};
function render(){
 document.getElementById("settings-trigger").textContent=state.model;
 document.getElementById("model-btn").textContent=state.model;
 document.getElementById("aspect-btn").textContent=state.aspect;
 document.querySelectorAll("button[data-setting]").forEach(function(btn){
  const active=state[btn.dataset.setting]===btn.dataset.value;
  btn.setAttribute("aria-pressed",active?"true":"false");
  btn.classList.toggle("active",active);
 });
}
function togglePanel(){
 const panel=document.getElementById("settings-panel");
 if(traceSettings)window.settingsTrace.push(panel.style.display==="none"?"open":"close");
 panel.style.display=panel.style.display==="none"?"block":"none";
}
function handleUpload(input){
 const file=input.files&&input.files[0];
 if(!file)return;
 window.uploads.push(file.name);
 if(resetOnUpload){
  state.model="Nano Banana 2";
  state.thinking="low";
  render();
 }
 if(confirmAttachment){
  const chip=document.createElement("span");
  chip.setAttribute("data-flow-attached-ref","1");
  chip.textContent=file.name;
  document.getElementById("chips").appendChild(chip);
 }
 input.value="";
}
document.querySelectorAll("button[data-setting]").forEach(function(btn){
 btn.addEventListener("click",function(){
  if(traceSettings)window.settingsTrace.push("apply:"+btn.dataset.setting+"="+btn.dataset.value);
  state[btn.dataset.setting]=btn.dataset.value;
  render();
 });
});
render();
</script>
</body></html>`;
}

async function launchTestBrowser(t){
 const browser=await chromium.launch({executablePath:chromeExecutable,headless:true});
 t.after(()=>browser.close());
 return browser;
}

async function openFixturePage(t,browser,html){
 const page=await browser.newPage();
 t.after(()=>page.close().catch(()=>undefined));
 await page.route("**/*",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:html}));
 const projectUrl="https://flow.google.com/project/test";
 await page.goto(projectUrl);
 page.waitForTimeout=async()=>{};
 return {page,projectUrl};
}

function adapterFor(page){
 const flow=new FlowBrowserAdapter({});
 flow.ensurePage=async()=>page;
 return flow;
}

const preflightSettings={model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1};
const initialX2={model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinking:"high",count:"x2"};

async function activeFixtureSettings(page){
 return page.evaluate(()=>Object.fromEntries([...document.querySelectorAll('button[data-setting][aria-pressed="true"]')].map(btn=>[btn.dataset.setting,btn.dataset.value])));
}

async function assertPreflightZeroCost(result,page){
 assert.equal(result.submitClicked,false);
 assert.equal(result.creditsSpent,0);
 assert.equal(await page.evaluate(()=>window.clicks),0);
 assert.deepEqual(await page.evaluate(()=>window.uploads),[]);
 assert.equal(result.adapterVersion,"1.1.0");
 assert.equal(result.capabilities.preflight,true);
 assert.equal(new Date(result.checkedAt).toISOString(),result.checkedAt);
}

function singleNewImage(flow,tileId="new-tile-1"){
 let calls=0;
 flow.inspectMedia=async()=>{
  calls++;
  return calls===1?[]:[{kind:"image",tileId}];
 };
 flow.downloadMedia=async({mediaId})=>({path:mediaId+".png",bytes:1234});
}

test("locks Nano Banana 3 + 1:1 + 2K + high + x1 and verifies observed settings",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 singleNewImage(flow);
 const out=await flow.runImageJob({projectUrl,prompt:"locked settings",destinationDir:"/tmp/out",fileName:"out.png",model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1});
 assert.equal(out.state,"submitted");
 assert.equal(out.status,"complete");
 assert.equal(out.settingsVerified,true);
 assert.deepEqual(out.requestedSettings,{mode:"image",model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1});
 assert.deepEqual(out.observedSettings,{mode:"image",model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1});
 assert.equal(out.downloads.length,1);
 assert.equal(await page.evaluate(()=>window.clicks),1);
});

test("refuses Nano Banana 2 fallback when Nano Banana 3 is requested",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({models:["Nano Banana 2"]}));
 const flow=adapterFor(page);
 flow.downloadMedia=async()=>{throw new Error("download should not be called");};
 await assert.rejects(flow.runImageJob({projectUrl,prompt:"fallback model",destinationDir:"/tmp/out",fileName:"out.png",model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1}),err=>{
  assert.equal(err.code,"SETTINGS_MISMATCH");
  assert.equal(err.state,"not_submitted");
  assert.match(err.message,/SETTINGS_MISMATCH/);
  assert.equal(err.requestedSettings.model,"Nano Banana 3");
  return true;
 });
 assert.equal(await page.evaluate(()=>window.clicks),0);
});

test("refuses submit when model and thinking level reset after upload",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({resetOnUpload:true}));
 const flow=adapterFor(page);
 flow.downloadMedia=async()=>{throw new Error("download should not be called");};
 const reference={path:join(projectRoot,"package.json"),uploadName:"reset-ref.png"};
 await assert.rejects(flow.runImageJob({projectUrl,prompt:"reset after upload",destinationDir:"/tmp/out",fileName:"out.png",referenceFilePaths:[reference],model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1}),err=>{
  assert.equal(err.code,"SETTINGS_MISMATCH");
  assert.equal(err.state,"not_submitted");
  assert.match(err.message,/SETTINGS_MISMATCH/);
  assert.equal(err.requestedSettings.model,"Nano Banana 3");
  assert.equal(err.requestedSettings.thinkingLevel,"high");
  assert.equal(err.observedSettings.model,"Nano Banana 2");
  assert.equal(err.observedSettings.thinkingLevel,"low");
  assert.deepEqual(err.attachedReferences.map(ref=>ref.uploadName),["reset-ref.png"]);
  return true;
 });
 assert.equal(await page.evaluate(()=>window.clicks),0);
 assert.deepEqual(await page.evaluate(()=>window.uploads),["reset-ref.png"]);
});

test("uploads 2 and 3 references in order with unique uploadNames and verifies attachedReferences",async t=>{
 const browser=await launchTestBrowser(t);
 for(const count of [2,3]){
  const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
  const flow=adapterFor(page);
  singleNewImage(flow);
  const files=["package.json","README.md","LICENSE"].slice(0,count);
  const references=files.map((file,index)=>({path:join(projectRoot,file),uploadName:`unique-ref-${index+1}.png`}));
  const out=await flow.runImageJob({projectUrl,prompt:`references ${count}`,destinationDir:"/tmp/out",fileName:"out.png",referenceFilePaths:references});
  assert.equal(out.state,"submitted");
  assert.equal(out.downloads.length,1);
  assert.deepEqual(out.attachedReferences,references.map((ref,index)=>({index:index+1,role:"reference",uploadName:ref.uploadName,path:ref.path,sha256:undefined})));
  assert.deepEqual(await page.evaluate(()=>window.uploads),references.map(ref=>ref.uploadName));
  assert.equal(await page.evaluate(()=>document.querySelector("textarea").value),`references ${count}`);
 }
});

test("rejects more than three references with TOO_MANY_REFERENCES",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 const references=["package.json","README.md","LICENSE","tsconfig.json"].map((file,index)=>({path:join(projectRoot,file),uploadName:`overflow-ref-${index+1}.png`}));
 await assert.rejects(flow.runImageJob({projectUrl,prompt:"too many refs",destinationDir:"/tmp/out",fileName:"out.png",referenceFilePaths:references}),err=>{
  assert.equal(err.code,"TOO_MANY_REFERENCES");
  assert.equal(err.state,"not_submitted");
  return true;
 });
 assert.equal(await page.evaluate(()=>window.clicks),0);
 assert.deepEqual(await page.evaluate(()=>window.uploads),[]);
});

test("rejects unconfirmed reference attachment with REFERENCE_BINDING_UNVERIFIED",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({confirmAttachment:false}));
 const flow=adapterFor(page);
 const reference={path:join(projectRoot,"package.json"),uploadName:"unconfirmed-ref.png"};
 const realNow=Date.now;
 let offset=0;
 Date.now=()=>realNow()+offset;
 page.waitForTimeout=async ms=>{offset+=ms;};
 try{
  await assert.rejects(flow.runImageJob({projectUrl,prompt:"unconfirmed ref",destinationDir:"/tmp/out",fileName:"out.png",referenceFilePaths:[reference]}),err=>{
   assert.equal(err.code,"REFERENCE_BINDING_UNVERIFIED");
   assert.equal(err.state,"not_submitted");
   assert.match(err.message,/REFERENCE_BINDING_UNVERIFIED/);
   return true;
  });
 }finally{
  Date.now=realNow;
 }
 assert.equal(await page.evaluate(()=>window.clicks),0);
 assert.deepEqual(await page.evaluate(()=>window.uploads),["unconfirmed-ref.png"]);
 assert.equal(await page.locator("[data-flow-attached-ref]").count(),0);
});

test("reports ambiguous output and downloads nothing when two unknown new images appear for candidateCount 1",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 let calls=0;
 flow.inspectMedia=async()=>{
  calls++;
  return calls===1?[]:[{kind:"image",tileId:"unknown-1"},{kind:"image",tileId:"unknown-2"}];
 };
 let downloads=0;
 flow.downloadMedia=async()=>{downloads++;throw new Error("download should not be called");};
 const out=await flow.runImageJob({projectUrl,prompt:"ambiguous output",destinationDir:"/tmp/out",fileName:"out.png",candidateCount:1});
 assert.equal(out.state,"ambiguous_output");
 assert.equal(out.status,"ambiguous_output");
 assert.equal(out.code,"AMBIGUOUS_OUTPUT");
 assert.equal(out.expectedCount,1);
 assert.equal(out.candidateCount,2);
 assert.equal(out.ambiguousMedia.length,2);
 assert.equal(out.downloads.length,0);
 assert.equal(downloads,0);
 assert.equal(out.settingsVerified,true);
 assert.equal(out.observedSettings.candidateCount,1);
 assert.equal(await page.evaluate(()=>window.clicks),1);
});

const basicJob = {prompt:"test", destinationDir:"downloads", fileName:"out.png"};
const testRef = {path:join(projectRoot,"package.json"), uploadName:"sample.png"};

test("unknown prompt and existing references are never cleared or overwritten", async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 await page.evaluate(()=>{
  document.querySelector("textarea").value="my draft";
  document.querySelector("form").insertAdjacentHTML("beforeend",'<button type="button" onclick="window.cleared=true">清除提示</button>');
 });
 const job={projectUrl,...basicJob,referenceFilePaths:[testRef]};
 await assert.rejects(flow.runImageJob(job),{code:"PROMPT_DRAFT_CONFLICT",state:"not_submitted"});
 assert.equal(await page.locator("textarea").inputValue(),"my draft");
 await page.locator("textarea").fill("");
 await page.locator("#chips").evaluate(el=>el.innerHTML="<span data-flow-attached-ref>old.png</span>");
 await assert.rejects(flow.runImageJob(job),{code:"REFERENCE_BINDING_UNVERIFIED",state:"not_submitted"});
 assert.deepEqual(await page.evaluate(()=>[!!window.cleared,window.clicks,window.uploads]),[false,0,[]]);
});

test("Chinese labels, icon buttons and explicit selection states override order and stale classes",async t=>{
 const browser=await launchTestBrowser(t);
 const html=fixtureHtml().replace('id="settings-trigger"', 'id="settings-trigger" aria-label="模型设置"')
 .replace('<button id="model-btn"', '<button type="button" role="tab" aria-selected="true" aria-label="图片">image</button><button id="model-btn"')
 .replace('btn.setAttribute("aria-pressed",active?"true":"false");',`
  const key=btn.dataset.setting;
  if(key==="thinking"){
   btn.setAttribute("aria-label",{low:"低",medium:"中",high:"高",deep:"深入透彻"}[btn.dataset.value]);
   btn.textContent="psychology";
  }
  if(key==="count")btn.textContent=btn.dataset.value.replace("x","× ");
  if(key==="resolution"||key==="model") btn.setAttribute("aria-checked",String(active));
  else if(key==="aspect"||key==="thinking")btn.setAttribute("aria-selected",String(active));
  else btn.dataset.state=active?"on":"off";
 `).replace('btn.classList.toggle("active",active);','btn.classList.add("selected");');
 const {page,projectUrl}=await openFixturePage(t,browser,html);
 const flow=adapterFor(page);
 singleNewImage(flow);
 const settings={model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1};
 const result=await flow.runImageJob({projectUrl,...basicJob,...settings});
 assert.deepEqual(result.observedSettings,{mode:"image",...settings});
 assert.equal(await page.evaluate(()=>window.clicks),1);
});

test("old library matches, wrong auto-selected cards and replacements never prove binding",async t=>{
 const browser=await launchTestBrowser(t);
 for(const html of [
  fixtureHtml().replace('<div id="chips">','<div>sample.png</div><div id="chips">'),
  fixtureHtml().replace("chip.textContent=file.name;",'chip.textContent="old.png";'),
  fixtureHtml().replace('<textarea placeholder','<textarea oninput="document.querySelector(\'#chips span\').textContent=\'other.png\'" placeholder'),
 ]){
  const {page,projectUrl}=await openFixturePage(t,browser,html);
  const flow=adapterFor(page);
  await assert.rejects(flow.runImageJob({projectUrl,...basicJob,referenceFilePaths:[testRef]}),
   {code:"REFERENCE_BINDING_UNVERIFIED",state:"not_submitted"});
  assert.equal(await page.evaluate(()=>window.clicks),0);
 }
});

test("duplicate basenames get distinct staged names and explicit collisions are rejected before upload",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 singleNewImage(flow);
 await assert.rejects(flow.runImageJob({projectUrl,...basicJob,referenceFilePaths:[testRef,testRef]}),
  {code:"REFERENCE_BINDING_UNVERIFIED",state:"not_submitted"});
 const out=await flow.runImageJob({projectUrl,...basicJob,referenceFilePaths:[testRef.path,testRef.path]});
 const names=out.attachedReferences.map(r=>r.uploadName);
 assert.equal(new Set(names).size,2);
 assert.deepEqual(await page.evaluate(()=>window.uploads),names);
});

test("a delayed extra image outside the first twelve tiles blocks all downloads",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 const old=Array.from({length:15},(_,i)=>({tileId:"old-"+i,kind:"image"}));
 let calls=0,downloads=0;
 flow.inspectMedia=async()=>[...old,...["one","two"].slice(0,calls++).map(tileId=>({tileId,kind:"image"}))];
 flow.downloadMedia=async()=>{downloads++;};
 const out=await flow.runImageJob({projectUrl,...basicJob,candidateCount:1});
 assert.equal(out.code,"AMBIGUOUS_OUTPUT");
 assert.equal(downloads,0);
 assert.equal("pending" in out,false);
 assert.equal(await page.evaluate(()=>window.clicks),1);
});

test("download_failed retains completed files and resumes only the pending media ID without resubmission",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 let calls=0;
 flow.inspectMedia=async()=>calls++===0?[]:["one","two"].map(tileId=>({tileId,kind:"image"}));
 const attempts=[];
 flow.downloadMedia=async({mediaId,fileName})=>{
  attempts.push(mediaId);
  if(attempts.length===2)throw Error("interrupted download");
  return {path:fileName,bytes:3000,sourceUrl:mediaId};
 };
 const out=await flow.runImageJob({projectUrl,...basicJob,candidateCount:2});
 assert.equal(out.status,"download_failed");
 assert.equal(out.state,"download_failed");
 assert.deepEqual(out.downloads.map(d=>d.tileId),["one"]);
 assert.deepEqual(out.pending,[{mediaId:"two",fileName:"out_2.png"}]);
 const retry=await flow.downloadMedia({projectUrl,destinationDir:basicJob.destinationDir,...out.pending[0]});
 assert.equal(retry.path,"out_2.png");
 assert.deepEqual(attempts,["one","two","two"]);
 assert.equal(await page.evaluate(()=>window.clicks),1);
});

test("adapter, capabilities and MCP image input agree",async()=>{
 const {ADAPTER_CAPABILITIES:c,ADAPTER_VERSION}=await import("../dist/src/flow-adapter.js");
 const {imageJobSchema}=await import("../dist/src/server.js");
 assert.equal(ADAPTER_VERSION,"1.1.0");
 assert.equal(c.adapterVersion,ADAPTER_VERSION);
 assert.equal(c.preflight,true);
 assert.equal(new FlowBrowserAdapter({}).capabilities(),c);
 const valid={...basicJob,projectId:"550e8400-e29b-41d4-a716-446655440000",userApprovedCreditSpend:true,
  referenceFilePaths:[{...testRef,role:"style",referenceId:0,sha256:"abc"}],model:"Nano Banana 3",aspect:"1:1",verifySettings:true,strictAttribution:true};
 for(const [key,values] of Object.entries({resolution:c.resolutions,thinkingLevel:c.thinkingLevels,candidateCount:c.candidateCounts})){
  for(const value of values)assert.equal(imageJobSchema.parse({...valid,[key]:value})[key],value);
 }
 for(const patch of [{candidateCount:5},{resolution:"4K"},{thinkingLevel:"max"},{referenceFilePaths:Array(c.maxReferences+1).fill("a")},
  {referenceFilePath:"b"},{projectUrl:"https://example.com"},{signal:{}},{userApprovedCreditSpend:false}]){
  assert.equal(imageJobSchema.safeParse({...valid,...patch}).success,false);
 }
});

test("download recovery never falls back to a title when the requested ID is missing",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 flow.inspectMedia=async()=>[{kind:"image",tileId:"wrong",title:"same title"}];
 await assert.rejects(flow.downloadMedia({projectUrl,mediaId:"missing",title:"same title",destinationDir:"downloads"}),
  /Expected one Flow media item, found 0/);
 assert.equal(await page.evaluate(()=>window.clicks),0);
});

test("failure during submit is unknown, failure while polling stays submitted",async t=>{
 const browser=await launchTestBrowser(t);
 for(const state of ["unknown","submitted"]){
  const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
  const flow=adapterFor(page);
  let calls=0;
  flow.inspectMedia=async()=>{
   if(calls++===0)return [];
   throw Error("lost poll");
  };
  if(state==="unknown"){
   const proto=Object.getPrototypeOf(page.locator("button"));
   const click=proto.click;
   t.mock.method(proto,"click",async function(...args){
    await click.apply(this,args);
    throw Error("lost acknowledgement");
   },{times:1});
  }
  await assert.rejects(flow.runImageJob({projectUrl,...basicJob}),{
   state,message:state==="unknown"?"lost acknowledgement":"lost poll",
  });
  assert.equal(await page.evaluate(()=>window.clicks),1);
 }
});

test("live Angular CDK overlay, header 设置 button, uploading->ready option, flow-ingredient-chip and ProseMirror multiline prompt",async t=>{
 const browser=await launchTestBrowser(t);
 const html=`<!doctype html><meta charset="utf-8"><style>.hidden{display:none}</style>
  <button type="button" aria-label="设置">settings_2</button>
  <div class="prompt-box-body">
    <div id="ingredient-bar"></div>
    <div role="textbox" contenteditable="true" aria-label="您希望创作什么？" class="ProseMirror"></div>
    <button type="button" id="add-asset" aria-label="在提示框中添加素材">add</button>
    <button type="button" id="settings-trigger" class="settings-trigger-button" aria-label="设置触发器">🍌 Nano Banana 3 crop_square x2</button>
    <button type="button" id="submit-btn" aria-label="开始生成">arrow_forward</button>
  </div>
  <div id="settings-pane" class="cdk-overlay-pane hidden">
    <button type="button" role="radio" aria-checked="true">image 图片</button>
    <button type="button" role="radio" aria-checked="false">videocam 视频</button>
    <button type="button" aria-haspopup="menu" aria-label="宽高比：1:1">1:1 arrow_drop_down</button>
    <button type="button" aria-haspopup="menu" aria-label="选择模型系列">🍌 Nano Banana 3 arrow_drop_down</button>
    <button type="button" role="radio" aria-checked="false">1K</button>
    <button type="button" role="radio" aria-checked="true">2K</button>
    <button type="button" role="radio" aria-checked="false">低</button>
    <button type="button" role="radio" aria-checked="false">中</button>
    <button type="button" role="radio" aria-checked="true">高</button>
    <button type="button" role="radio" aria-checked="false">深入透彻</button>
    <button type="button" role="radio" data-cnt="1" aria-checked="false">x1</button>
    <button type="button" role="radio" data-cnt="2" aria-checked="true">x2</button>
  </div>
  <div id="asset-pane" class="cdk-overlay-pane hidden">
    <button type="button" id="upload-btn">upload 上传媒体</button>
    <input type="file" id="file-in" style="display:none">
    <div id="asset-list"></div>
  </div>
  <script>
    window.clicks=0; window.uploads=[];
    const sp=document.getElementById("settings-pane");
    const ap=document.getElementById("asset-pane");
    document.getElementById("settings-trigger").onclick=()=>sp.classList.toggle("hidden");
    sp.querySelectorAll("[data-cnt]").forEach(btn=>btn.onclick=()=>{
      sp.querySelectorAll("[data-cnt]").forEach(b=>b.setAttribute("aria-checked",String(b===btn)));
      document.getElementById("settings-trigger").textContent="🍌 Nano Banana 3 crop_square "+btn.textContent;
    });
    document.getElementById("add-asset").onclick=()=>ap.classList.remove("hidden");
    document.getElementById("upload-btn").onclick=()=>document.getElementById("file-in").click();
    document.getElementById("file-in").onchange=e=>{
      const f=e.target.files[0]; if(!f)return;
      window.uploads.push(f.name);
      const opt=document.createElement("button");
      opt.type="button"; opt.setAttribute("role","option"); opt.className="asset-item";
      opt.textContent="正在上传 "+f.name+" 图片";
      document.getElementById("asset-list").prepend(opt);
      setTimeout(()=>{
        opt.textContent="image "+f.name+" 图片";
        opt.onclick=()=>{
          ap.classList.add("hidden");
          const chip=document.createElement("flow-ingredient-chip");
          chip.className="reference-ingredient-chip";
          chip.innerHTML='<button aria-label="素材" aria-busy="false"><img alt="素材图片" class="chip-image" src="https://flow.google.com/asb/tok_'+window.uploads.length+'=s512-rw"></button>';
          document.getElementById("ingredient-bar").appendChild(chip);
        };
      },150);
      e.target.value="";
    };
    document.getElementById("submit-btn").onclick=()=>{window.clicks++;};
  </script>`;
 const {page,projectUrl}=await openFixturePage(t,browser,html);
 const flow=adapterFor(page);
 singleNewImage(flow);
 const out=await flow.runImageJob({
  projectUrl,
  prompt:"Line 1\\nLine 2\\nLine 3",
  destinationDir:"downloads",
  fileName:"out.png",
  model:"Nano Banana 3",
  aspect:"1:1",
  resolution:"2K",
  thinkingLevel:"high",
  candidateCount:1,
  referenceFilePaths:[
   {path:join(projectRoot,"package.json"),role:"base",uploadName:"R01_BASE.png"},
   {path:join(projectRoot,"tsconfig.json"),role:"style",uploadName:"R02_STYLE.png"},
  ],
 });
 assert.equal(out.settingsVerified,true);
 assert.deepEqual(out.observedSettings,{mode:"image",model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1});
 assert.deepEqual(out.attachedReferences.map(r=>r.uploadName),["R01_BASE.png","R02_STYLE.png"]);
 assert.equal(await page.evaluate(()=>window.clicks),1);
});

test("saveDownload losslessly converts Flow JPEG download to PNG when .png fileName is requested",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,"<!doctype html><meta charset='utf-8'><body></body>");
 const flow=adapterFor(page);
 const jpegB64=await page.evaluate(async()=>{
  const c=new OffscreenCanvas(32,24);
  const ctx=c.getContext("2d");
  ctx.fillStyle="#00ff00";ctx.fillRect(0,0,32,24);
  ctx.fillStyle="#d89c6a";ctx.fillRect(8,4,16,16);
  const b=await c.convertToBlob({type:"image/jpeg",quality:0.95});
  const a=new Uint8Array(await b.arrayBuffer());
  return btoa(String.fromCharCode(...a));
 });
 const outDir=await mkdtemp(join(tmpdir(),"flow-jpg2png-"));
 t.after(()=>rm(outDir,{recursive:true,force:true}));
 const fakeDownload={
  suggestedFilename:()=>"flow-2k.jpg",
  saveAs:async dest=>writeFile(dest,Buffer.from(jpegB64,"base64")),
 };
 const saved=await flow.saveDownload(fakeDownload,outDir,"converted.png",projectUrl);
 const pngBuf=await readFile(saved.path);
 assert.equal(pngBuf[0],0x89);assert.equal(pngBuf[1],0x50);assert.equal(pngBuf[2],0x4e);assert.equal(pngBuf[3],0x47);
 assert.equal(pngBuf.readUInt32BE(16),32);
 assert.equal(pngBuf.readUInt32BE(20),24);
});

test("Stage 0 preflight image settings: read-only exact match is clean and spends nothing",async t=>{
 const browser=await launchTestBrowser(t);
 const initial={...initialX2,count:"x1"};
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({initial}));
 const flow=adapterFor(page);
 const before=await activeFixtureSettings(page);
 const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:false});
 assert.equal(result.ok,true);
 assert.equal(result.code,"OK");
 assert.deepEqual(result.requestedSettings,{mode:"image",...preflightSettings});
 assert.deepEqual(result.observedSettings,result.requestedSettings);
 assert.equal(result.draftPresent,false);
 assert.equal(result.existingAttachments,0);
 assert.equal(result.settingsVerified,true);
 assert.equal(result.composerClean,true);
 assert.equal(result.settingsChanged,false);
 await assertPreflightZeroCost(result,page);
 assert.deepEqual(await activeFixtureSettings(page),before);
 assert.equal(await page.locator("#settings-panel").evaluate(panel=>panel.style.display),"none");
});

test("Stage 0 preflight image settings: read-only x2 vs x1 reports SETTINGS_MISMATCH and preserves x2",async t=>{
 const browser=await launchTestBrowser(t);
 const initial=initialX2;
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({initial}));
 const flow=adapterFor(page);
 const before=await activeFixtureSettings(page);
 assert.deepEqual(before,initialX2);
 const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:false});
 assert.equal(result.ok,false);
 assert.equal(result.code,"SETTINGS_MISMATCH");
 assert.equal(result.settingsVerified,false);
 assert.equal(result.settingsChanged,false);
 await assertPreflightZeroCost(result,page);
 assert.deepEqual(await activeFixtureSettings(page),before);
 assert.equal(await page.locator('button[data-setting="count"][data-value="x2"]').getAttribute("aria-pressed"),"true");
 assert.equal(await page.locator('button[data-setting="count"][data-value="x1"]').getAttribute("aria-pressed"),"false");
});

test("Stage 0 preflight image settings: apply x2 to x1 closes and reopens the panel for read-only verification",async t=>{
 const browser=await launchTestBrowser(t);
 const initial=initialX2;
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({initial,settingsTrace:true}));
 const flow=adapterFor(page);
 const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:true});
 assert.equal(result.ok,true);
 assert.equal(result.settingsChanged,true);
 assert.equal(result.settingsVerified,true);
 assert.equal(result.composerClean,true);
 await assertPreflightZeroCost(result,page);
 assert.deepEqual(await activeFixtureSettings(page),{...initialX2,count:"x1"});
 assert.equal(await page.locator("#settings-panel").evaluate(panel=>panel.style.display),"none");
 const trace=await page.evaluate(()=>window.settingsTrace);
 assert.deepEqual(trace,["open","close","open","apply:count=x1","close","open","close"]);
 const again=await flow.preflightImageSettings({projectUrl,...preflightSettings,model:" nano   BANANA 3 ",apply:true});
 assert.equal(again.ok,true);
 assert.equal(again.settingsChanged,false);
 assert.deepEqual(await page.evaluate(()=>window.settingsTrace),[...trace,"open","close"]);
 await assertPreflightZeroCost(again,page);
});

test("Stage 0 preflight image settings: manual draft blocks apply without changing settings or leaking prompt",async t=>{
 const browser=await launchTestBrowser(t);
 const initial={model:"Nano Banana 2",aspect:"16:9",resolution:"1K",thinking:"low",count:"x2"};
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({initial}));
 const flow=adapterFor(page);
 const draft="PRIVATE_DRAFT_SENTINEL 请保留 https://flow.google.com/private/draft?token=draft-secret-9981";
 await page.locator("textarea").fill(draft);
 const before=await activeFixtureSettings(page);
 const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:true});
 assert.equal(result.ok,false);
 assert.equal(result.code,"PROMPT_DRAFT_CONFLICT");
 assert.equal(result.draftPresent,true);
 assert.equal(result.composerClean,false);
 assert.equal(result.settingsChanged,false);
 await assertPreflightZeroCost(result,page);
 assert.deepEqual(await activeFixtureSettings(page),before);
 assert.equal(await page.locator("textarea").inputValue(),draft);
 const serialized=JSON.stringify(result);
 for(const secret of ["PRIVATE_DRAFT_SENTINEL","draft-secret-9981","https://flow.google.com/private/draft"])assert.equal(serialized.includes(secret),false);
});

test("Stage 0 preflight image settings: existing flow-ingredient-chip blocks apply without changing settings or leaking attachment",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 const chipHtml='<flow-ingredient-chip class="reference-ingredient-chip"><button type="button" aria-label="素材" aria-busy="false"><img alt="素材图片" class="chip-image" src="https://flow.google.com/asb/secret-chip-token=s512-rw"></button><span>private-attachment-name.png</span></flow-ingredient-chip>';
 await page.locator("#chips").evaluate((el,html)=>{el.innerHTML=html;},chipHtml);
 const beforeChip=await page.locator("#chips").evaluate(el=>el.innerHTML);
 const before=await activeFixtureSettings(page);
 const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:true});
 assert.equal(result.ok,false);
 assert.equal(result.code,"EXISTING_ATTACHMENTS");
 assert.equal(result.existingAttachments,1);
 assert.equal(result.composerClean,false);
 assert.equal(result.settingsChanged,false);
 await assertPreflightZeroCost(result,page);
 assert.deepEqual(await activeFixtureSettings(page),before);
 assert.equal(await page.locator("#chips flow-ingredient-chip").count(),1);
 assert.equal(await page.locator("#chips").evaluate(el=>el.innerHTML),beforeChip);
 assert.deepEqual(await page.evaluate(()=>window.uploads),[]);
 const serialized=JSON.stringify(result);
 for(const secret of ["private-attachment-name.png","secret-chip-token","/asb/"])assert.equal(serialized.includes(secret),false);
});

test("Stage 0 preflight image settings: login link and accounts.google.com require login without spending",async t=>{
 const browser=await launchTestBrowser(t);
 const assertLoginRequired=async(page,projectUrl,label)=>{
  const flow=adapterFor(page);
  const before=await activeFixtureSettings(page);
  const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:true});
  assert.equal(result.ok,false,label);
  assert.equal(result.code,"LOGIN_REQUIRED",label);
  assert.equal(result.authenticated,false,label);
  assert.equal(result.projectReachable,false);
  assert.equal(result.settingsVerified,false);
  for(const key of ["composerClean","draftPresent","existingAttachments"])assert.equal(result[key],null);
  await assertPreflightZeroCost(result,page);
  assert.deepEqual(await activeFixtureSettings(page),before,label);
 };
 const loginLinkHtml=fixtureHtml().replace("</body>",'<a href="https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fflow.google.com%2Fproject%2Ftest">登录</a></body>');
 const linkCase=await openFixturePage(t,browser,loginLinkHtml);
 await assertLoginRequired(linkCase.page,linkCase.projectUrl,"login link");

 const projectUrl="https://flow.google.com/project/test";
 const loginUrl="https://accounts.google.com/ServiceLogin?continue=https%3A%2F%2Fflow.google.com%2Fproject%2Ftest";
 const page=await browser.newPage();
 t.after(()=>page.close().catch(()=>undefined));
 await page.route("**/*",route=>route.fulfill({contentType:"text/html; charset=utf-8",body:fixtureHtml()}));
 const goto=page.goto.bind(page);
 page.goto=async (url,options)=>goto(url===projectUrl?loginUrl:url,options);
 await page.goto(projectUrl);
 page.waitForTimeout=async()=>{};
 assert.equal(new URL(page.url()).hostname,"accounts.google.com");
 await assertLoginRequired(page,projectUrl,"accounts.google.com");
});

test("Stage 0 preflight reports the persisted count when closing settings undoes the change",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml({initial:initialX2}));
 await page.evaluate(()=>document.querySelector("#settings-trigger").addEventListener("click",()=>{
  if(document.querySelector("#settings-panel").style.display==="none"){state.count="x2";render();}
 }));
 const result=await adapterFor(page).preflightImageSettings({projectUrl,...preflightSettings,apply:true});
 assert.equal(result.code,"SETTINGS_MISMATCH");
 assert.equal(result.observedSettings.candidateCount,2);
 assert.equal(result.settingsChanged,false);
 assert.equal(result.settingsVerified,false);
 await assertPreflightZeroCost(result,page);
});

test("Stage 0 preflight rejects unsafe triggers, ambiguous prompts and wrong projects",async t=>{
 const browser=await launchTestBrowser(t);
 const {page,projectUrl}=await openFixturePage(t,browser,fixtureHtml());
 const flow=adapterFor(page);
 const check=async code=>{
  const result=await flow.preflightImageSettings({projectUrl,...preflightSettings,apply:true});
  assert.equal(result.ok,false);
  assert.equal(result.code,code);
  assert.equal(result.settingsChanged,false);
  await assertPreflightZeroCost(result,page);
 };
 await page.evaluate(()=>{
  document.querySelector("#settings-trigger").remove();
  document.querySelector("form button:last-child").textContent="Generate with Nano Banana 3";
 });
 await check("SETTINGS_UNVERIFIED");
 await page.evaluate(()=>document.querySelector("textarea").insertAdjacentHTML("afterend",'<textarea placeholder="Prompt"></textarea>'));
 await check("COMPOSER_UNAVAILABLE");
 await page.evaluate(()=>history.replaceState(null,"","/project/other"));
 page.goto=async()=>null;
 await check("PROJECT_UNREACHABLE");
});

test("Stage 0 preflight shares the image job lock and releases it after navigation aborts",async()=>{
 const projectUrl="https://flow.google.com/project/test";
 const controller=new AbortController();
 const input={projectUrl,...preflightSettings,signal:controller.signal};
 const page={url:()=>"about:blank",goto:async(url,{signal})=>{
  assert.equal(url,projectUrl);
  assert.equal(signal,controller.signal);
  controller.abort();
  signal.throwIfAborted();
 }};
 const flow=adapterFor(page);
 const pending=flow.preflightImageSettings(input);
 const busy=flow.runImageJob({});
 await assert.rejects(busy,{code:"FLOW_BUSY"});
 await assert.rejects(pending,{name:"AbortError"});
 await assert.rejects(flow.preflightImageSettings(input),{name:"AbortError"});
 flow.ensurePage=async()=>{throw Error("stop before navigation");};
 const job=flow.runImageJob({projectUrl,prompt:""});
 const blocked=flow.preflightImageSettings(input);
 await assert.rejects(job,/stop before navigation/);
 await assert.rejects(blocked,{code:"FLOW_BUSY"});
});

test("downloadMedia scopes 2K menu selection to cdk-overlay-pane and ignores prompt text containing 2K/原图 behind backdrop",async t=>{
 const browser=await launchTestBrowser(t);
 const html=`<!doctype html><meta charset="utf-8"><style>
  .backdrop{position:fixed;inset:0;z-index:10;background:rgba(0,0,0,0.1)}
  .cdk-overlay-pane{position:fixed;top:60px;left:60px;z-index:20;background:#fff;padding:8px}
  .hidden{display:none}
 </style>
 <span class="text-part">美术专职创作约束：保留原始输出 2K 原图 square PNG</span>
 <button type="button" id="dl">下载</button>
 <div id="bd" class="backdrop hidden"></div>
 <div id="menu" class="cdk-overlay-pane hidden" role="menu">
  <button type="button" role="menuitem" id="opt-1k">1K</button>
  <button type="button" role="menuitem" id="opt-2k">2K 原始尺寸</button>
 </div>
 <script>
  document.getElementById("dl").onclick=()=>{
   document.getElementById("bd").classList.remove("hidden");
   document.getElementById("menu").classList.remove("hidden");
  };
  document.getElementById("opt-2k").onclick=()=>{
   const a=document.createElement("a");
   a.download="flow-2k.png";
   a.href="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
   document.body.appendChild(a);a.click();a.remove();
  };
 </script>`;
 const {page,projectUrl}=await openFixturePage(t,browser,html);
 const flow=adapterFor(page);
 flow.findMedia=async()=>({kind:"image",tileId:"t1",title:"t1",href:projectUrl+"/edit/t1"});
 const outDir=await mkdtemp(join(tmpdir(),"flow-dl-menu-"));
 t.after(()=>rm(outDir,{recursive:true,force:true}));
 const saved=await flow.downloadMedia({projectUrl,mediaId:"t1",destinationDir:outDir,fileName:"ok.png"});
 const buf=await readFile(saved.path);
 assert.equal(buf[0],0x89);assert.equal(buf[1],0x50);
});

test("content-addressed sha256 ref avoids prior library name collision and reuses verified media identity on subsequent jobs",async t=>{
 const browser=await launchTestBrowser(t);
 const html=`<!doctype html><meta charset="utf-8"><style>.hidden{display:none}</style>
  <div class="prompt-box-body">
    <div id="ingredient-bar"></div>
    <div role="textbox" contenteditable="true" aria-label="您希望创作什么？" class="ProseMirror"></div>
    <button type="button" id="add-asset" aria-label="在提示框中添加素材">add</button>
    <button type="button" id="settings-trigger" class="settings-trigger-button" aria-label="设置触发器">🍌 Nano Banana 3 crop_square x1</button>
    <button type="button" id="submit-btn" aria-label="开始生成">arrow_forward</button>
  </div>
  <div id="settings-pane" class="cdk-overlay-pane hidden">
    <button type="button" role="radio" aria-checked="true">image 图片</button>
    <button type="button" aria-haspopup="menu" aria-label="宽高比：1:1">1:1 arrow_drop_down</button>
    <button type="button" aria-haspopup="menu" aria-label="选择模型系列">🍌 Nano Banana 3 arrow_drop_down</button>
    <button type="button" role="radio" aria-checked="true">2K</button>
    <button type="button" role="radio" aria-checked="true">高</button>
    <button type="button" role="radio" aria-checked="true">x1</button>
  </div>
  <div id="asset-pane" class="cdk-overlay-pane hidden">
    <button type="button" id="upload-btn">upload 上传媒体</button>
    <input type="file" id="file-in" style="display:none">
    <div id="asset-list">
      <button type="button" role="option" class="asset-item">image R01_BASE_UPLOAD_bef81c52b8e3.png 图片</button>
    </div>
  </div>
  <script>
    window.clicks=0; window.uploads=[]; window.tokens={};
    const sp=document.getElementById("settings-pane");
    const ap=document.getElementById("asset-pane");
    document.getElementById("settings-trigger").onclick=()=>sp.classList.toggle("hidden");
    document.getElementById("add-asset").onclick=()=>ap.classList.remove("hidden");
    document.getElementById("upload-btn").onclick=()=>document.getElementById("file-in").click();
    function bindOpt(opt, fname, tok){
      opt.onclick=()=>{
        ap.classList.add("hidden");
        const chip=document.createElement("flow-ingredient-chip");
        chip.className="reference-ingredient-chip";
        chip.innerHTML='<button aria-label="素材" aria-busy="false"><img alt="素材图片" class="chip-image" src="https://flow.google.com/asb/'+tok+'=s512-rw"></button>';
        document.getElementById("ingredient-bar").appendChild(chip);
      };
    }
    document.getElementById("file-in").onchange=e=>{
      const f=e.target.files[0]; if(!f)return;
      window.uploads.push(f.name);
      const tok="tok_"+window.uploads.length;
      window.tokens[f.name]=tok;
      const opt=document.createElement("button");
      opt.type="button"; opt.setAttribute("role","option"); opt.className="asset-item";
      opt.textContent="image "+f.name+" 图片";
      bindOpt(opt, f.name, tok);
      document.getElementById("asset-list").prepend(opt);
      e.target.value="";
    };
    document.getElementById("submit-btn").onclick=()=>{window.clicks++;};
  </script>`;
 const {page,projectUrl}=await openFixturePage(t,browser,html);
 const flow=adapterFor(page);
 let runIdx=0;
 flow.inspectMedia=async()=>runIdx%2===0?[]:[{kind:"image",tileId:"gen-"+runIdx,title:"gen-"+runIdx}];
 flow.downloadMedia=async({destinationDir,fileName})=>{
  const p=join(destinationDir,fileName);
  return {path:p,bytes:10,sourceUrl:projectUrl};
 };
 const ref={path:join(projectRoot,"package.json"),role:"base",uploadName:"R01_BASE_UPLOAD_bef81c52b8e3.png",sha256:"bef81c52b8e3bdfc0e8b54b11665e3b09a93bda8fb52e1f67a29b7acada184a7"};
 const baseReq={projectUrl,destinationDir:"downloads",fileName:"out.png",model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1,referenceFilePaths:[ref]};
 // Run 1: logical name collides with existing unverified library item -> auto-stages under unique name and records verified identity
 runIdx=0;
 flow.inspectMedia=async()=>++runIdx===1?[]:[{kind:"image",tileId:"gen-1",title:"gen-1"}];
 const r1=await flow.runImageJob({...baseReq,prompt:"part 1"});
 assert.equal(r1.attachedReferences[0].uploadName,ref.uploadName);
 assert.ok(r1.attachedReferences[0].stagedUploadName && r1.attachedReferences[0].stagedUploadName!==ref.uploadName);
 assert.equal(r1.attachedReferences[0].reused,undefined);
 assert.equal(await page.evaluate(()=>window.uploads.length),1);
 // Clear composer for Run 2 (keeping Flow library intact!) -> Run 2 must REUSE recorded asset with 0 new uploads!
 await page.evaluate(()=>{document.getElementById("ingredient-bar").innerHTML=""; document.querySelector(".ProseMirror").innerText="";});
 runIdx=0;
 flow.inspectMedia=async()=>++runIdx===1?[{kind:"image",tileId:"gen-1",title:"gen-1"}]:[{kind:"image",tileId:"gen-1",title:"gen-1"},{kind:"image",tileId:"gen-2",title:"gen-2"}];
 const r2=await flow.runImageJob({...baseReq,prompt:"part 2"});
 assert.equal(r2.attachedReferences[0].uploadName,ref.uploadName);
 assert.equal(r2.attachedReferences[0].stagedUploadName,r1.attachedReferences[0].stagedUploadName);
 assert.equal(r2.attachedReferences[0].reused,true);
 assert.equal(await page.evaluate(()=>window.uploads.length),1);
});

test("3-slot binding waits for delayed chip img.src hydration and async confirm button across reuse + 2 fresh uploads",async t=>{
 const browser=await launchTestBrowser(t);
 const html=`<!doctype html><meta charset="utf-8"><style>.hidden{display:none}</style>
  <div class="prompt-box-body">
    <div id="ingredient-bar"></div>
    <div role="textbox" contenteditable="true" aria-label="您希望创作什么？" class="ProseMirror"></div>
    <button type="button" id="add-asset" aria-label="在提示框中添加素材">add</button>
    <button type="button" id="settings-trigger" class="settings-trigger-button" aria-label="设置触发器">🍌 Nano Banana 3 crop_square x1</button>
    <button type="button" id="submit-btn" aria-label="开始生成">arrow_forward</button>
  </div>
  <div id="settings-pane" class="cdk-overlay-pane hidden">
    <button type="button" role="radio" aria-checked="true">image 图片</button>
    <button type="button" aria-haspopup="menu" aria-label="宽高比：1:1">1:1 arrow_drop_down</button>
    <button type="button" aria-haspopup="menu" aria-label="选择模型系列">🍌 Nano Banana 3 arrow_drop_down</button>
    <button type="button" role="radio" aria-checked="true">2K</button>
    <button type="button" role="radio" aria-checked="true">高</button>
    <button type="button" role="radio" aria-checked="true">x1</button>
  </div>
  <div id="asset-pane" class="cdk-overlay-pane hidden">
    <button type="button" id="upload-btn">upload 上传媒体</button>
    <input type="file" id="file-in" style="display:none">
    <div id="confirm-wrap"></div>
    <div id="asset-list"></div>
  </div>
  <script>
    window.clicks=0; window.uploads=[]; let picked=null;
    const sp=document.getElementById("settings-pane");
    const ap=document.getElementById("asset-pane");
    const cw=document.getElementById("confirm-wrap");
    document.getElementById("settings-trigger").onclick=()=>sp.classList.toggle("hidden");
    document.getElementById("add-asset").onclick=()=>{cw.innerHTML="";picked=null;ap.classList.remove("hidden");};
    document.getElementById("upload-btn").onclick=()=>document.getElementById("file-in").click();
    function selectOpt(tok){
      picked=tok;
      setTimeout(()=>{
        cw.innerHTML='<button type="button" id="confirm-add">添加到提示</button>';
        document.getElementById("confirm-add").onclick=()=>{
          ap.classList.add("hidden"); cw.innerHTML="";
          // Mount chip FIRST with aria-busy="false" and NO img src yet (hydration delay!), then populate src 250ms later
          const chip=document.createElement("flow-ingredient-chip");
          chip.className="reference-ingredient-chip";
          chip.innerHTML='<button aria-label="素材" aria-busy="false"><img alt="素材图片" class="chip-image"></button>';
          document.getElementById("ingredient-bar").appendChild(chip);
          const url="https://flow.google.com/asb/"+picked+"=s512-rw";
          setTimeout(()=>{chip.querySelector("img").setAttribute("src",url);},250);
        };
      },120);
    }
    document.getElementById("file-in").onchange=e=>{
      const f=e.target.files[0]; if(!f)return;
      window.uploads.push(f.name);
      const tok="slot_"+window.uploads.length;
      const opt=document.createElement("button");
      opt.type="button"; opt.setAttribute("role","option"); opt.className="asset-item";
      opt.innerHTML='<img class="asset-thumbnail-image" src="https://flow.google.com/asb/'+tok+'=s512-rw"><span>image '+f.name+' 图片</span>';
      opt.onclick=()=>selectOpt(tok);
      document.getElementById("asset-list").prepend(opt);
      e.target.value="";
    };
    document.getElementById("submit-btn").onclick=()=>{window.clicks++;};
  </script>`;
 const {page,projectUrl}=await openFixturePage(t,browser,html);
 const flow=adapterFor(page);
 let calls=0;
 flow.inspectMedia=async()=>++calls===1?[]:[{kind:"image",tileId:"g1",title:"g1"}];
 flow.downloadMedia=async({destinationDir,fileName})=>({path:join(destinationDir,fileName),bytes:10,sourceUrl:projectUrl});
 const refs=[
  {path:join(projectRoot,"package.json"),role:"base",uploadName:"R01.png",sha256:"sha_slot_1"},
  {path:join(projectRoot,"README.md"),role:"structure",uploadName:"R02.png",sha256:"sha_slot_2"},
  {path:join(projectRoot,"tsconfig.json"),role:"structure",uploadName:"R03.png",sha256:"sha_slot_3"},
 ];
 const out1=await flow.runImageJob({projectUrl,prompt:"3 slots run 1",destinationDir:"downloads",fileName:"o.png",
  model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1,referenceFilePaths:refs});
 assert.equal(out1.attachedReferences.length,3);
 assert.equal(await page.evaluate(()=>window.uploads.length),3);
 // Run 2: clear composer, all 3 slots reuse via async 添加到提示 + delayed chip img hydration with 0 new uploads!
 await page.evaluate(()=>{document.getElementById("ingredient-bar").innerHTML=""; document.querySelector(".ProseMirror").innerText="";});
 calls=0;
 flow.inspectMedia=async()=>++calls===1?[{kind:"image",tileId:"g1",title:"g1"}]:[{kind:"image",tileId:"g1",title:"g1"},{kind:"image",tileId:"g2",title:"g2"}];
 const out2=await flow.runImageJob({projectUrl,prompt:"3 slots run 2",destinationDir:"downloads",fileName:"o.png",
  model:"Nano Banana 3",aspect:"1:1",resolution:"2K",thinkingLevel:"high",candidateCount:1,referenceFilePaths:refs});
 assert.equal(out2.attachedReferences.length,3);
 assert.deepEqual(out2.attachedReferences.map(r=>r.reused),[true,true,true]);
 assert.equal(await page.evaluate(()=>window.uploads.length),3);
});
