import test from "node:test";
import assert from "node:assert/strict";
import {chromium} from "playwright-core";
import {existsSync} from "node:fs";
import {join} from "node:path";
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
