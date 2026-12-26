import { spawn } from "node:child_process";
import { access, mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";

import { chromium, type BrowserContext, type Download, type Locator, type Page } from "playwright-core";

import type { Config } from "./config.js";
import { StateStore } from "./state.js";
import type { AuthRecord, FlowMediaItem, PageInspection } from "./types.js";

const FLOW_URL = "https://flow.google.com/";
const isFlowHost = (hostname: string) => hostname === "flow.google.com" || hostname === "labs.google";
const isFlowUrl = (raw: string) => {
    try {
        const u = new URL(raw);
        return u.protocol === "https:" && isFlowHost(u.hostname);
    }
    catch {
        return false;
    }
};
type ImageInput = {projectUrl:string;prompt:string;destinationDir:string;fileName:string;
    referenceFilePath?:string;pollIntervalSeconds?:number;timeoutSeconds?:number;
    downloadAllCandidates?:boolean;signal?:AbortSignal};
export async function promptControl(page:Page) {
  const valid = page.locator("[contenteditable=true]:visible, textarea:visible:not([name*='captcha' i]):not([id*='captcha' i]), [role=textbox]:visible:not(textarea):not(input[type=password])")
    .filter({visible:true});
  await valid.first().waitFor({state:"visible",timeout:10000});
  const choices=[];
  for(const box of await valid.all()) {
    if(!(await box.isEditable()) || await box.evaluate(e=>!!e.closest("[aria-hidden=true],[inert],[id*='captcha' i],[name*='captcha' i]"))) continue;
    choices.push(box);
  }
  const named=[];
  for (const box of choices) if(await box.evaluate(e=>/prompt|描述|提示|create|生成|想要/i.test(["placeholder","aria-label","data-placeholder"].map(k=>e.getAttribute(k)).join(" "))))named.push(box);
  const result=named.length?named:choices;
  if(result.length!==1)throw Error("Expected one visible editable Flow prompt");
  return result[0]!;
}
export async function submitControl(page:Page,box:Locator){
  const form=box.locator("xpath=ancestor::form[1]");
  const root=await form.count()?form:page;
  const button=root.getByRole("button",{name:/^(?:(?:arrow_forward|send|sparkle)\s*)?(?:开始生成|生成|创建|Generate(?: image)?|Create(?: image)?)$/i}).filter({visible:true});
  await button.first().waitFor({state:"visible",timeout:10000});
  if(await button.count()!==1||!await button.isEnabled())throw Error("Ambiguous or disabled generation button");
  return button;
}

const CREDIT_ACTION = /^(generate|create|生成|制作|产生)(\s|$)/i;
const BLOCKED_AUTH_ACTION = /(password|passkey|verification|验证码|验证|sign\s*out|log\s*out|退出登录|登出)/i;

type VisibleControl = { locator: Locator; label: string; frame: number };

export class FlowBrowserAdapter {
  private context?: BrowserContext;
  private page?: Page;

  constructor(private readonly config: Config, private readonly store: StateStore) {}

  async startLogin(projectId: string): Promise<AuthRecord> {
    const state = await this.store.read();
    if (!state.projects.some((project) => project.id === projectId)) throw new Error(`Project not found: ${projectId}`);
    await this.close();
    const loginBrowser = spawn(this.config.browserExecutable, [
      `--user-data-dir=${this.config.profileDir}`,
      "--no-first-run",
      "--no-default-browser-check",
      FLOW_URL,
    ], { detached: true, stdio: "ignore", windowsHide: false });
    loginBrowser.unref();
    const next = await this.store.update((draft) => {
      draft.auth = {
        status: "awaiting_user_fresh_sign_in",
        initiatedAt: new Date().toISOString(),
        lastUrl: FLOW_URL,
        lastMessage: "请在普通 Chrome 中亲自完成全新登录。进入 Flow 后关闭此专用 Chrome 的所有窗口，再让 AI 确认登录。不要把密码或验证码发送给 AI。",
      };
    });
    return next.auth;
  }

  async getAuthStatus(): Promise<AuthRecord> {
    if (!this.context || !this.page || this.page.isClosed()) return (await this.store.read()).auth;
    const detected = await this.detectAuthentication();
    const state = await this.store.read();
    const status = detected === "login_required" ? "login_required" : state.auth.status === "ready" ? "ready" : "signed_in_unconfirmed";
    const next = await this.store.update((draft) => {
      draft.auth.status = status;
      draft.auth.lastUrl = this.page!.url();
      draft.auth.lastMessage = status === "login_required"
        ? "请在可见浏览器中完成 Google 登录。"
        : status === "ready" ? "登录检查点已完成。" : "浏览器已登录；仍需用户确认全新登录、会员资格和可用额度。";
    });
    return next.auth;
  }

  async confirmLogin(input: {
    projectId: string;
    userConfirmedFreshSignIn: boolean;
    membershipConfirmed: boolean;
    creditsAvailableConfirmed: boolean;
  }): Promise<AuthRecord> {
    if (!input.userConfirmedFreshSignIn) throw new Error("Fresh sign-in must be completed and confirmed by the user.");
    if (!input.membershipConfirmed || !input.creditsAvailableConfirmed) {
      throw new Error("Google Flow membership/access and usable credits must be confirmed before generation.");
    }
    const state = await this.store.read();
    if (!state.projects.some((project) => project.id === input.projectId)) throw new Error(`Project not found: ${input.projectId}`);
    try {
      const page = await this.ensurePage();
      if (!isFlowUrl(page.url())) await page.goto(FLOW_URL, { waitUntil: "domcontentloaded", timeout: 45_000 });
      if ((await this.detectAuthentication()) === "login_required") throw new Error("Google still shows a login page. Complete login in the normal Chrome window first.");
    } catch (error) {
      if (/profile.*in use|processsingleton|user data directory.*in use|singletonlock/i.test((error as Error).message)) {
        throw new Error("The login Chrome is still running. Close all windows using the dedicated Flow profile, then confirm login again.", { cause: error });
      }
      throw error;
    }
    const next = await this.store.update((draft) => {
      draft.auth.status = "ready";
      draft.auth.confirmedAt = new Date().toISOString();
      draft.auth.freshLoginForProjectId = input.projectId;
      draft.auth.lastUrl = this.page?.url();
      draft.auth.lastMessage = "Fresh login, membership/access, and usable credits were user-confirmed.";
    });
    return next.auth;
  }

  async inspectPage(): Promise<PageInspection> {
    const page = await this.ensurePage();
    const buttons = await this.visibleControls("button, [role='button'], a[href], [tabindex]:not([tabindex='-1']), summary, input[type='button'], input[type='submit']");
    const textboxes = await this.visibleControls("textarea, input[type='text'], input:not([type]), [contenteditable='true'], [role='textbox']");
    let fileInputCount = 0;
    for (const frame of page.frames()) fileInputCount += await frame.locator("input[type='file']").count();
    const bodyText = await page.locator("body").innerText().catch(() => "");
    return {
      url: page.url(),
      title: await page.title(),
      visibleText: bodyText.replace(/\s+/g, " ").trim().slice(0, 12_000),
      buttons: buttons.slice(0, 120).map((control, index) => ({ index, label: control.label, frame: control.frame })),
      textboxes: await Promise.all(textboxes.slice(0, 40).map(async (control, index) => ({
        index,
        label: control.label,
        multiline: await control.locator.evaluate((element) => element.tagName === "TEXTAREA" || element.getAttribute("aria-multiline") === "true"),
        frame: control.frame,
      }))),
      fileInputCount,
      media: await this.inspectMedia(),
      failureCount: (bodyText.match(/\bwarning\s+Failed\b|生成失败/gi) ?? []).length,
    };
  }

  async openFlowProject(projectUrl: string): Promise<PageInspection> {
    this.validateFlowProjectUrl(projectUrl);
    const page = await this.ensurePage();
    await page.goto(projectUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.waitForTimeout(3_000);
    return this.inspectPage();
  }

  async openMedia(input: { projectUrl: string; mediaId?: string; title?: string }): Promise<{ media: FlowMediaItem; page: PageInspection }> {
    await this.openFlowProject(input.projectUrl);
    const media = await this.findMedia(input);
    const page = await this.ensurePage();
    await page.goto(media.href, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await page.getByRole("button", { name: /Download|下载/i }).first().waitFor({ state: "visible", timeout: 30_000 });
    await page.waitForTimeout(500);
    return { media, page: await this.inspectPage() };
  }

  async waitForMedia(input: {
    projectUrl: string;
    baselineMediaIds: string[];
    baselineFailureCount: number;
    expectedKind: "image" | "video";
    timeoutSeconds: number;
    pollIntervalSeconds: number;
  }): Promise<{ status: "complete" | "failed" | "timeout"; media?: FlowMediaItem; observations: number; page: PageInspection }> {
    const page = await this.ensurePage();
    if (new URL(page.url()).origin !== new URL(input.projectUrl).origin || new URL(page.url()).pathname.replace(/\/$/, "") !== new URL(input.projectUrl).pathname.replace(/\/$/, "")) await this.openFlowProject(input.projectUrl);
    const baseline = new Set(input.baselineMediaIds);
    const deadline = Date.now() + input.timeoutSeconds * 1_000;
    let failedObservations = 0;
    let observations = 0;
    let inspection = await this.inspectPage();
    while (Date.now() <= deadline) {
      observations += 1;
      inspection = await this.inspectPage();
      const created = inspection.media.find((item) =>
        item.kind === input.expectedKind && !baseline.has(item.tileId) && (!item.providerMediaId || !baseline.has(item.providerMediaId)));
      if (created) return { status: "complete", media: created, observations, page: inspection };
      failedObservations = inspection.failureCount > input.baselineFailureCount ? failedObservations + 1 : 0;
      if (failedObservations >= 3) return { status: "failed", observations, page: inspection };
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await page.waitForTimeout(Math.min(input.pollIntervalSeconds * 1_000, remaining));
      if (observations % 6 === 0) await page.reload({ waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => undefined);
      await page.waitForTimeout(1_500);
    }
    return { status: "timeout", observations, page: inspection };
  }

  async fillTextbox(input: { text: string; label?: string; index?: number }): Promise<PageInspection> {
    const page = await this.ensurePage();
    if (new URL(page.url()).hostname === "accounts.google.com") throw new Error("Credential entry is user-only. Type login details directly in the visible browser.");
    const controls = await this.visibleControls("textarea, input[type='text'], input:not([type]), [contenteditable='true'], [role='textbox']");
    const target = this.chooseControl(controls, input.label, input.index, "textbox");
    if (BLOCKED_AUTH_ACTION.test(target.label)) throw new Error("MCP refuses to fill credential or verification fields.");
    await target.locator.fill(input.text);
    return this.inspectPage();
  }

  async uploadFile(input: { filePath: string; inputIndex?: number }): Promise<PageInspection> {
    const page = await this.ensurePage();
    const absolute = path.resolve(input.filePath);
    await access(absolute);
    const inputs: Locator[] = [];
    for (const frame of page.frames()) {
      const locator = frame.locator("input[type='file']");
      for (let index = 0; index < await locator.count(); index += 1) inputs.push(locator.nth(index));
    }
        if (inputs.length === 0) {
            const findUploadTrigger = () => page
                .getByRole("button", { name: /上传媒体|upload\s*上传|upload\s*media|upload\s*image|^upload$/i })
                .or(page.getByRole("menuitem", { name: /上传媒体|upload\s*上传|upload\s*media|upload\s*image|^upload$/i }))
                .last();
            let uploadBtn = findUploadTrigger();
            if (!(await uploadBtn.isVisible().catch(() => false))) {
                const addAssetBtn = page.getByRole("button", { name: /在提示框中添加素材|add.*asset|attach/i }).first();
                if (await addAssetBtn.isVisible().catch(() => false)) {
                    await addAssetBtn.click();
                    await page.waitForTimeout(700);
                    uploadBtn = findUploadTrigger();
                }
            }
            if (await uploadBtn.isVisible().catch(() => false)) {
                const [chooser] = await Promise.all([
                    page.waitForEvent("filechooser", { timeout: 15_000 }),
                    uploadBtn.click(),
                ]);
                await chooser.setFiles(absolute);
                await page.waitForTimeout(3_000);
                return this.inspectPage();
            }
            throw new Error("No file input is currently present. Inspect or open the upload control first.");
        }
    const index = input.inputIndex ?? 0;
    if (!inputs[index]) throw new Error(`File input index ${index} does not exist.`);
    await inputs[index].setInputFiles(absolute);
    return this.inspectPage();
  }

  async bindAssetToPrompt(input: { assetLabel: string; promptLabel: string }): Promise<PageInspection> {
    const sources = await this.visibleControls("button, [role='button'], a[href], [tabindex]:not([tabindex='-1'])");
    let source: VisibleControl;
    try { source = this.chooseControl(sources, input.assetLabel, undefined, "asset"); }
    catch (error) {
      const textMatches = await this.visibleExactText(input.assetLabel);
      if (textMatches.length !== 1) throw error;
      source = textMatches[0];
    }
    const prompts = await this.visibleControls("textarea, input[type='text'], input:not([type]), [contenteditable='true'], [role='textbox']");
    const prompt = this.chooseControl(prompts, input.promptLabel, undefined, "prompt textbox");
    await source.locator.dragTo(prompt.locator, { timeout: 30_000 });
    await this.page?.waitForTimeout(1_500);
    return this.inspectPage();
  }

  async clickControl(input: { label?: string; index?: number; allowCreditSpend: boolean }): Promise<PageInspection> {
    const controls = await this.visibleControls("button, [role='button'], a[href], [tabindex]:not([tabindex='-1']), summary, input[type='button'], input[type='submit']");
    let target: VisibleControl;
    try { target = this.chooseControl(controls, input.label, input.index, "button"); }
    catch (error) {
      if (!input.label || input.index !== undefined) throw error;
      const textMatches = await this.visibleExactText(input.label);
      if (textMatches.length !== 1) throw error;
      target = textMatches[0];
    }
    if (BLOCKED_AUTH_ACTION.test(target.label)) throw new Error("Signing out and credential-related actions are user-only.");
    if (CREDIT_ACTION.test(target.label) && !input.allowCreditSpend) throw new Error("This control may spend Google Flow credits. Set allowCreditSpend=true only after user approval.");
    await target.locator.click();
    await this.page?.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => undefined);
    try { return await this.inspectPage(); }
    catch {
      const page = await this.ensurePage();
      return { url: page.url(), title: await page.title().catch(() => ""), visibleText: "", buttons: [], textboxes: [], fileInputCount: 0, media: [], failureCount: 0 };
    }
  }

  async downloadAsset(input: { label?: string; index?: number; destinationDir: string; fileName?: string }): Promise<{ path: string; suggestedFileName: string; sourceUrl: string }> {
    const page = await this.ensurePage();
    const controls = await this.visibleControls("button, [role='button'], a[href], [tabindex]:not([tabindex='-1']), summary, input[type='button'], input[type='submit']");
    let target: VisibleControl;
    try { target = this.chooseControl(controls, input.label, input.index, "download control"); }
    catch (error) {
      if (!input.label || input.index !== undefined) throw error;
      const textMatches = await this.visibleExactText(input.label);
      if (textMatches.length !== 1) throw error;
      target = textMatches[0];
    }
    const downloadPromise = page.waitForEvent("download", { timeout: 30_000 });
    await target.locator.click();
    const download = await downloadPromise;
    return this.saveDownload(download, input.destinationDir, input.fileName, page.url());
  }

  async downloadMedia(input: { projectUrl: string; mediaId?: string; title?: string; destinationDir: string; fileName?: string }): Promise<{ path: string; suggestedFileName: string; sourceUrl: string; media: FlowMediaItem; bytes: number }> {
        this.validateFlowProjectUrl(input.projectUrl);
        const page = await this.ensurePage();
        if (new URL(page.url()).origin !== new URL(input.projectUrl).origin || new URL(page.url()).pathname.replace(/\/$/, "") !== new URL(input.projectUrl).pathname.replace(/\/$/, ""))
            await this.openFlowProject(input.projectUrl);
        const media = await this.findMedia(input);
        let openedDetail = false;
        if (media.href && media.href.includes("/edit/")) {
            await page.goto(media.href, { waitUntil: "domcontentloaded", timeout: 45_000 });
            await page.getByRole("button", { name: /Download|下载/i }).first().waitFor({ state: "visible", timeout: 30_000 }).catch(() => undefined);
            openedDetail = true;
        }
        else if (media.href) {
            const targetImg = page.locator(`img[src="${media.href.replace(/"/g, '\\"')}"]`).first();
            if (await targetImg.isVisible().catch(() => false)) {
                await targetImg.click();
                await page.waitForTimeout(1_200);
                openedDetail = true;
            }
        }
        const downloadControl = page.getByRole("button", { name: /Download|下载/i }).first();
        let download: Download | undefined;
        if (await downloadControl.isVisible().catch(() => false)) {
            download = await Promise.all([
                page.waitForEvent("download", { timeout: 10_000 }).catch(() => undefined),
                downloadControl.click(),
            ]).then(([value]) => value);
            if (!download) {
                const menuItem = page.getByText(/2K|Original|Original size|原始|原图|1080p|720p/i).first();
                if (await menuItem.isVisible().catch(() => false)) {
                    download = await Promise.all([
                        page.waitForEvent("download", { timeout: 30_000 }).catch(() => undefined),
                        menuItem.click(),
                    ]).then(([value]) => value);
                }
            }
        }
        if (download) {
            const saved = await this.saveDownload(download, input.destinationDir, input.fileName, page.url());
            return { ...saved, media, bytes: (await stat(saved.path)).size };
        }
        // Fallback: fetch full-res image directly from browser session if lightbox download button wasn't exposed
        if (media.href && /^https:\/\/([a-z0-9-]+\.)*(googleusercontent\.com|googleapis\.com|google\.com)\//i.test(media.href)) {
            const res = await page.context().request.get(media.href);
            if (res.ok()) {
                const buf = await res.body();
                if (buf.length > 1024) {
                    const destinationDir = path.resolve(input.destinationDir);
                    await mkdir(destinationDir, { recursive: true });
                    const ext = (res.headers()["content-type"] ?? "").includes("png") ? ".png" : ".jpg";
                    const requestedName = input.fileName ? path.basename(input.fileName) : `${media.tileId}${ext}`;
                    const destination = path.join(destinationDir, requestedName);
                    await writeFile(destination, buf);
                    return { path: destination, suggestedFileName: requestedName, sourceUrl: media.href, media, bytes: buf.length };
                }
            }
        }
        if (!openedDetail)
            throw new Error("Flow media detail page does not expose a visible Download control.");
        throw new Error("Flow did not produce a download.");
    }
  async runImageJob(input:ImageInput) {
    let state: "not_submitted"|"unknown"|"submitted"|"download_failed"="not_submitted";
    const downloads: {path:string;bytes:number;tileId:string;sourceUrl:string}[]=[];
    try {
        input.signal?.throwIfAborted();
        const startedAt = Date.now();
        const page = await this.ensurePage();
        this.validateFlowProjectUrl(input.projectUrl);
        if (new URL(page.url()).origin !== new URL(input.projectUrl).origin || new URL(page.url()).pathname.replace(/\/$/, "") !== new URL(input.projectUrl).pathname.replace(/\/$/, "")) {
            await page.goto(input.projectUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
            await page.waitForTimeout(3_000);
        }
        // Wait for composer to hydrate
        const addAssetBtn = page.getByRole("button", { name: /在提示框中添加素材|add.*asset/i }).first();
        await addAssetBtn.waitFor({ state: "visible", timeout: 25_000 }).catch(() => undefined);
        // Ensure direct Image composer rather than Flow Agent chat mode
        const bodySnap = await page.locator("body").innerText().catch(() => "");
        if (!bodySnap.includes("Nano Banana") && bodySnap.includes("接下来做什么")) {
            const modeBtn = page.getByRole("button", { name: /Flow 智能体/i }).first();
            if (await modeBtn.isVisible().catch(() => false)) {
                await modeBtn.click();
                await page.waitForTimeout(1_000);
            }
        }
        // Clear any leftover reference/prompt from prior run
        const clearBtn = page.getByRole("button", { name: /清除提示|clear prompt/i }).first();
        if (await clearBtn.isVisible().catch(() => false)) {
            await clearBtn.click().catch(() => undefined);
            await page.waitForTimeout(400);
        }
        // Upload & attach reference image if provided
        if (input.referenceFilePath) {
            const absolute = path.resolve(input.referenceFilePath);
            await access(absolute);
            const baseName = path.basename(absolute);
            if (await addAssetBtn.isVisible().catch(() => false)) {
                await addAssetBtn.click();
                await page.waitForTimeout(800);
            }
            const uploadBtn = page
                .getByRole("button", { name: /上传媒体|upload\s*上传|upload\s*media|upload\s*image|^upload$/i })
                .or(page.getByRole("menuitem", { name: /上传媒体|upload\s*上传|upload\s*media|upload\s*image|^upload$/i }))
                .last();
            await uploadBtn.waitFor({ state: "visible", timeout: 10_000 });
            const [chooser] = await Promise.all([
                page.waitForEvent("filechooser", { timeout: 15_000 }),
                uploadBtn.click(),
            ]);
            await chooser.setFiles(absolute);
            // Wait until upload finishes (button contains baseName and NOT "正在上传")
            const uploadDeadline = Date.now() + 35_000;
            let attached = false;
            while (Date.now() < uploadDeadline) {
                await page.waitForTimeout(1_000);
                const candidate = page.getByText(baseName, { exact: false }).first();
                if (await candidate.isVisible().catch(() => false)) {
                    const txt = (await candidate.innerText().catch(() => "")).trim();
                    if (txt && !/正在上传|uploading/i.test(txt)) {
                        await candidate.click();
                        await page.waitForTimeout(500);
                        const confirmAttach = page.getByRole("button", { name: /添加到提示|add to prompt/i }).first();
                        if (await confirmAttach.isVisible().catch(() => false)) {
                            await confirmAttach.click();
                            await page.waitForTimeout(1_000);
                        }
                        attached = true;
                        break;
                    }
                }
            }
            if (!attached)
                throw new Error(`Uploaded "${baseName}" did not finish attaching within 35s.`);
        }
        // Capture baseline AFTER reference upload so the reference tile itself is excluded
        const baselineIds = new Set((await this.inspectMedia()).flatMap((m) => [m.tileId, m.providerMediaId].filter(Boolean)));
        if(!isFlowUrl(page.url()))throw Error("Unexpected project origin");
        const textbox=await promptControl(page);
        await textbox.fill(input.prompt);
        const submit=await submitControl(page,textbox);
        input.signal?.throwIfAborted();
        state="unknown";
        await submit.click({timeout:15000});
        state="submitted";
        const deadline=Date.now()+Math.max(20,input.timeoutSeconds??180)*1000;
        const count=input.downloadAllCandidates?2:1;
        const found=new Map<string,FlowMediaItem>();
        let polls=0;
        while(Date.now()<deadline && found.size<count){
          input.signal?.throwIfAborted();
          await page.waitForTimeout(Math.max(3,input.pollIntervalSeconds??6)*1000);
          polls++;
          for(const m of (await this.inspectMedia()).slice(0,4)){
            const key=m.providerMediaId||m.tileId;
            if(m.kind==="image" && key && !baselineIds.has(m.tileId) && !baselineIds.has(key))found.set(key,m);
          }
        }
        const parsed=path.parse(input.fileName);
        const items=[...found.values()].slice(0,count).map((m,i)=>({mediaId:m.tileId,fileName:i?parsed.name+"_b"+(parsed.ext||".png"):input.fileName}));
        for (const [i,item] of items.entries()){
          input.signal?.throwIfAborted();
          try {
            const saved=await this.downloadMedia({...item,projectUrl:input.projectUrl,destinationDir:input.destinationDir});
            downloads.push({path:saved.path,bytes:saved.bytes,tileId:item.mediaId,sourceUrl:saved.sourceUrl});
          }catch{
            return {state:"download_failed" as const,status:"download_failed",downloads,pending:items.slice(i),polls};
          }
        }
        return {state,status:downloads.length===count?"complete":"timeout",candidateCount:found.size,downloads,polls,elapsedMs:Date.now()-startedAt};
    } catch(e) {
      throw Object.assign(e instanceof Error?e:Error("Flow failure"),{state});
    }
  }

  async close(): Promise<void> {
    const context = this.context;
    this.context = undefined;
    this.page = undefined;
    await context?.close();
  }

  private async ensurePage(): Promise<Page> {
    if (!this.context) {
      const context = await chromium.launchPersistentContext(this.config.profileDir, {
        executablePath: this.config.browserExecutable,
        headless: false,
        viewport: null,
        acceptDownloads: true,
        ignoreDefaultArgs: ["--no-sandbox"],
        args: ["--no-first-run", "--disable-default-apps"],
      });
      this.context = context;
      context.once("close", () => {
        if (this.context === context) { this.context = undefined; this.page = undefined; }
      });
    }
    if (!this.page || this.page.isClosed()) {
      this.page = this.context.pages().find((candidate) => isFlowUrl(candidate.url())) ?? this.context.pages()[0] ?? await this.context.newPage();
    }
    return this.page;
  }

  private async inspectMedia(): Promise<FlowMediaItem[]> {
    const page = await this.ensurePage();
    const results: FlowMediaItem[] = [];
    for (const frame of page.frames()) {
      const tiles = frame.locator("[data-tile-id]");
      const count = Math.min(await tiles.count(), 200);
      for (let index = 0; index < count; index += 1) {
        const tile = tiles.nth(index);
        if (!(await tile.isVisible().catch(() => false))) continue;
        const item = await tile.evaluate((element) => {
          const domTileId = element.getAttribute("data-tile-id") ?? "";
          const anchor = element.querySelector("a[href*='/project/'][href*='/edit/']") as HTMLAnchorElement | null;
          const href = anchor ? new URL(anchor.href, location.origin).toString() : "";
          const tileId = href ? new URL(href).pathname.split("/").filter(Boolean).at(-1) ?? domTileId.replace(/^fe_id_/, "") : domTileId.replace(/^fe_id_/, "");
          const video = element.querySelector("video") as HTMLVideoElement | null;
          const image = element.querySelector("img") as HTMLImageElement | null;
          const source = video?.getAttribute("src") ?? image?.getAttribute("src") ?? "";
          let providerMediaId: string | undefined;
          try { providerMediaId = new URL(source, location.origin).searchParams.get("name") ?? undefined; } catch { providerMediaId = undefined; }
          const leaf = Array.from(element.querySelectorAll("div")).find((node) => {
            const value = node.textContent?.replace(/\s+/g, " ").trim() ?? "";
            return value.length > 2 && node.children.length === 0 && !/^(play|play_arrow|play_circle)$/i.test(value);
          });
          return {
            tileId,
            providerMediaId,
            title: leaf?.textContent?.replace(/\s+/g, " ").trim() ?? image?.getAttribute("alt") ?? tileId,
            kind: video ? "video" as const : image ? "image" as const : "unknown" as const,
            href,
          };
        });
        if (item.tileId && item.href) results.push(item);
      }
            if (results.length === 0) {
                const imgs = await frame.evaluate(() => {
                    const out: FlowMediaItem[] = [];
                    const nodes = Array.from(document.querySelectorAll("img"));
                    for (const img of nodes) {
                        const src = img.currentSrc || img.getAttribute("src") || "";
                        if (!src || src.startsWith("data:image/svg") || src.includes("googleusercontent.com/a/"))
                            continue;
                        const rect = img.getBoundingClientRect();
                        if (rect.width < 96 || rect.height < 96)
                            continue;
                        if (img.naturalWidth > 0 && img.naturalWidth < 200)
                            continue;
                        const anchor = img.closest<HTMLAnchorElement>("a[href*='/project/']");
                        const href = anchor ? new URL(anchor.href, location.origin).toString() : src;
                        let key = "";
                        try {
                            const u = new URL(src, location.origin);
                            key = u.searchParams.get("name") || u.pathname.split("/").filter(Boolean).slice(-2).join("_");
                        }
                        catch {
                            key = src.slice(-32);
                        }
                        key = key.replace(/[^a-zA-Z0-9_-]/g, "_").slice(-48) || `img_${out.length}`;
                        const alt = (img.getAttribute("alt") || "").trim();
                        out.push({
                            tileId: key,
                            providerMediaId: key,
                            title: alt || key,
                            kind: "image",
                            href,
                        });
                    }
                    return out;
                }).catch(() => []);
                for (const item of imgs)
                    results.push(item);
            }
    }
    return [...new Map(results.map((item) => [item.href, item])).values()];
  }

  private async findMedia(input: { mediaId?: string; title?: string }): Promise<FlowMediaItem> {
    const normalizedTitle = input.title?.trim().toLocaleLowerCase();
    let lastMatches: FlowMediaItem[] = [];
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const items = await this.inspectMedia();
      lastMatches = items.filter((item) =>
        (input.mediaId && (item.tileId === input.mediaId || item.providerMediaId === input.mediaId)) ||
        (normalizedTitle && item.title.toLocaleLowerCase().includes(normalizedTitle)));
      if (lastMatches.length === 1) return lastMatches[0];
      if (lastMatches.length > 1) break;
      await (await this.ensurePage()).waitForTimeout(2_000);
    }
    throw new Error(`Expected one Flow media item, found ${lastMatches.length}. Inspect flow_inspect_page.media and use tileId or providerMediaId.`);
  }

  private async saveDownload(download: Download, destinationDirInput: string, fileName: string | undefined, sourceUrl: string) {
    const suggestedFileName = download.suggestedFilename();
    const requestedName = fileName ? path.basename(fileName) : suggestedFileName;
    if (!requestedName || requestedName === "." || requestedName === "..") throw new Error("Invalid download file name.");
    const destinationDir = path.resolve(destinationDirInput);
    await mkdir(destinationDir, { recursive: true });
    const destination = path.join(destinationDir, requestedName);
    await download.saveAs(destination);
    if ((await stat(destination)).size <= 0) throw new Error("Flow download completed with an empty file.");
    return { path: destination, suggestedFileName, sourceUrl };
  }

  private validateFlowProjectUrl(projectUrl: string): void {
        const url = new URL(projectUrl);
        const validNew = url.hostname === "flow.google.com" && url.pathname.startsWith("/project/");
        const validLegacy = url.hostname === "labs.google" && url.pathname.startsWith("/fx/tools/flow/project/");
        if (url.protocol !== "https:" || (!validNew && !validLegacy)) {
      throw new Error("Only official Google Flow project URLs are allowed.");
    }
  }

  private async detectAuthentication(): Promise<"login_required" | "signed_in"> {
    const page = await this.ensurePage();
    const hostname = new URL(page.url()).hostname;
    if (hostname === "accounts.google.com" || !isFlowHost(hostname)) return "login_required";
    const signInLinks = page.locator("a[href*='accounts.google.com']").filter({ hasText: /sign in|登录|登入/i });
    return await signInLinks.count() ? "login_required" : "signed_in";
  }

  private async visibleControls(selector: string): Promise<VisibleControl[]> {
    const page = await this.ensurePage();
    const controls: VisibleControl[] = [];
    const frames = page.frames();
    for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
      const locator = frames[frameIndex].locator(selector);
      const count = Math.min(await locator.count(), 200);
      for (let index = 0; index < count; index += 1) {
        const item = locator.nth(index);
        if (!(await item.isVisible().catch(() => false))) continue;
        const label = await this.controlLabel(item);
        if (label) controls.push({ locator: item, label, frame: frameIndex });
      }
    }
    return controls;
  }

  private async controlLabel(locator: Locator): Promise<string> {
    return locator.evaluate((element) => {
      const html = element as HTMLElement;
      const label = html.getAttribute("aria-label") ?? html.getAttribute("placeholder") ?? html.getAttribute("title") ?? html.innerText ?? html.textContent ?? "";
      return label.replace(/\s+/g, " ").trim().slice(0, 300);
    }).catch(() => "");
  }

  private async visibleExactText(label: string): Promise<VisibleControl[]> {
    const page = await this.ensurePage();
    const collect = async (exact: boolean): Promise<VisibleControl[]> => {
      const matches: VisibleControl[] = [];
      const frames = page.frames();
      for (let frameIndex = 0; frameIndex < frames.length; frameIndex += 1) {
        const locator = frames[frameIndex].getByText(label, { exact });
        const count = Math.min(await locator.count(), 20);
        for (let index = 0; index < count; index += 1) {
          const item = locator.nth(index);
          if (await item.isVisible().catch(() => false)) matches.push({ locator: item, label, frame: frameIndex });
        }
      }
      return matches;
    };
    const exactMatches = await collect(true);
    return exactMatches.length > 0 ? exactMatches : collect(false);
  }

  private chooseControl(controls: VisibleControl[], label: string | undefined, index: number | undefined, kind: string): VisibleControl {
    if (typeof index === "number") {
      if (!controls[index]) throw new Error(`${kind} index ${index} does not exist.`);
      return controls[index];
    }
    if (!label) throw new Error(`Provide an exact ${kind} label or index from flow_inspect_page.`);
    const normalized = label.trim().toLocaleLowerCase();
    const matches = controls.filter((control) => control.label.toLocaleLowerCase() === normalized);
    if (matches.length !== 1) throw new Error(`Expected exactly one ${kind} labelled "${label}", found ${matches.length}. Inspect the page and use an index.`);
    return matches[0];
  }
}