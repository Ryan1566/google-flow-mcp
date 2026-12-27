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

function fixtureHtml({models=["Nano Banana 2","Nano Banana 3"],initial={model:"Nano Banana 2",aspect:"16:9",resolution:"1K",thinking:"low",count:"x4"},resetOnUpload=false,confirmAttachment=true}={}){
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
const state=${stateJson};
const resetOnUpload=${JSON.stringify(resetOnUpload)};
const confirmAttachment=${JSON.stringify(confirmAttachment)};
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
