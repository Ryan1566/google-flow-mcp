import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { access, copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium, type BrowserContext, type Download, type Locator, type Page } from "playwright-core";

import type { Config } from "./config.js";
import { StateStore } from "./state.js";
import type { AuthRecord, FlowMediaItem, PageInspection } from "./types.js";

export const ADAPTER_VERSION = "1.1.0";
export const ADAPTER_CAPABILITIES = Object.freeze({
    adapterVersion: ADAPTER_VERSION,
    maxReferences: 3,
    verifySettings: true,
    verifyAttachments: true,
    thinkingLevels: Object.freeze(["low", "medium", "high", "deep"] as const),
    resolutions: Object.freeze(["1K", "2K"] as const),
    candidateCounts: Object.freeze([1, 2, 3, 4] as const),
    mediaEdit: false,
    preflight: true,
});

export type ThinkingLevel = typeof ADAPTER_CAPABILITIES.thinkingLevels[number];
export type FlowResolution = typeof ADAPTER_CAPABILITIES.resolutions[number];
export type FlowSettingsSnapshot = {
    mode?: "image" | "video" | null;
    model?: string | null;
    aspect?: string | null;
    resolution?: FlowResolution | null;
    thinkingLevel?: ThinkingLevel | null;
    candidateCount?: number | null;
};
export type ReferenceInput = {
    path: string;
    role?: string;
    uploadName?: string;
    sha256?: string;
    referenceId?: number;
};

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
const normalizeModelName = (raw: string) => raw.replace(/[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu, "").replace(/arrow_drop_down/gi, "").replace(/\s+/g, " ").trim();
const THINKING_MATCHERS: Record<ThinkingLevel, RegExp> = {
    low: /^(?:低|low)$/i,
    medium: /^(?:中|medium)$/i,
    high: /^(?:高|high)$/i,
    deep: /^(?:深入透彻|deep|thorough|max)$/i,
};
const parseThinkingLevel = (raw: string): ThinkingLevel | null => {
    const clean = raw.trim();
    for (const [level, re] of Object.entries(THINKING_MATCHERS) as [ThinkingLevel, RegExp][]) {
        if (re.test(clean)) return level;
    }
    return null;
};

export type ImagePreflightInput = {
    projectUrl: string;
    model: string;
    aspect: string;
    resolution: FlowResolution;
    thinkingLevel: ThinkingLevel;
    candidateCount: typeof ADAPTER_CAPABILITIES.candidateCounts[number];
    apply?: boolean;
    signal?: AbortSignal;
};

type PreflightCode = "OK" | "LOGIN_REQUIRED" | "PROJECT_UNREACHABLE" | "COMPOSER_UNAVAILABLE"
  | "PROMPT_DRAFT_CONFLICT" | "EXISTING_ATTACHMENTS" | "SETTINGS_MISMATCH" | "SETTINGS_UNVERIFIED";

export type ImageInput = {
    projectUrl: string;
    prompt: string;
    destinationDir: string;
    fileName: string;
    jobId?: string;
    referenceFilePath?: string;
    referenceFilePaths?: Array<string | ReferenceInput>;
    model?: string;
    aspect?: string;
    resolution?: FlowResolution;
    thinkingLevel?: ThinkingLevel;
    candidateCount?: typeof ADAPTER_CAPABILITIES.candidateCounts[number];
    verifySettings?: boolean;
    strictAttribution?: boolean;
    pollIntervalSeconds?: number;
    timeoutSeconds?: number;
    downloadAllCandidates?: boolean;
    signal?: AbortSignal;
};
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
  for (const box of choices) if(await box.evaluate(e=>/prompt|描述|提示|create|生成|想要|创作/i.test(["placeholder","aria-label","data-placeholder"].map(k=>e.getAttribute(k)).join(" "))))named.push(box);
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

type Setting = keyof FlowSettingsSnapshot;
const settingKeys = ["mode", "model", "aspect", "resolution", "thinkingLevel", "candidateCount"] as const;
const settingsSelector = "button, [role=radio], [role=tab], [role=option], [role=menuitemradio], [role=menuitem], [role=combobox], [aria-checked], [aria-selected], [data-state]";
const mismatch = (reason: string) => Object.assign(new Error("SETTINGS_MISMATCH: " + reason), { code: "SETTINGS_MISMATCH" });
const unverified = (reason: string) => Object.assign(new Error("REFERENCE_BINDING_UNVERIFIED: " + reason), { code: "REFERENCE_BINDING_UNVERIFIED" });

function parseSetting(raw: string): FlowSettingsSnapshot {
  const text = normalizeModelName(raw)
    .replace(/^(?:model|aspect(?: ratio)?|resolution|thinking(?: level)?|模型|宽高比|比例|分辨率|思考(?:等级|水平)?)\s*[:：]?\s*/i, "")
    .replace(/^(?:check(?:_circle)?|crop_\w+|aspect_ratio)\s*/i, "").trim();
  if (/^(?:image\s*)?(?:图片|图像|image)$/i.test(text)) return { mode: "image" };
  if (/^(?:videocam\s*)?(?:视频|video)$/i.test(text)) return { mode: "video" };
  if (/^(?:Nano\s*Banana|Imagen)\b/i.test(text)) return { model: text };
  const aspect = text.match(/(?:^|\s)(\d+\s*[:：]\s*\d+)(?:$|\s)/);
  if (aspect) return { aspect: aspect[1].replace(/\s/g, "").replace("：", ":") };
  if (/^[12]k$/i.test(text)) return { resolution: text.toUpperCase() as FlowResolution };
  const count = text.match(/^(?:[x×]\s*([1-4])|([1-4])\s*[x×])$/i);
  if (count) return { candidateCount: Number(count[1] || count[2]) };
  const thinkingLevel = parseThinkingLevel(text);
  return thinkingLevel ? { thinkingLevel } : {};
}

async function settingControls(scope: Locator) {
  const elements = scope.locator(settingsSelector).filter({ visible: true });
  const rows = await elements.evaluateAll(nodes => nodes.map(node => {
    const states = ["aria-checked", "aria-selected", "aria-pressed", "data-state"]
      .map(k => node.getAttribute(k) ?? "");
    const active = states.some(v => /^(on|checked|active|selected|true)$/i.test(v));
    const inactive = states.some(v => /^(off|unchecked|inactive|unselected|false)$/i.test(v));
    return {
      labels: [node.getAttribute("aria-label"), (node as HTMLElement).innerText, node.getAttribute("title")],
      selected: inactive ? false : active ? true : null,
      dropdown: node.matches("[role=combobox],[aria-haspopup],button:not([role])"),
    };
  }));
  return rows.map(({ labels, ...state }, index) => {
    const value: FlowSettingsSnapshot = {};
    for (const label of labels) {
      if (label) Object.assign(value, parseSetting(label));
    }
    return { ...state, value, locator: elements.nth(index) };
  });
}

function sameSetting(key: Setting, a: unknown, b: unknown) {
  if (typeof a === "string" && typeof b === "string") {
    if (key === "model") return normalizeModelName(a).toLowerCase() === normalizeModelName(b).toLowerCase();
    if (key === "aspect") return a.trim() === b.trim();
  }
  return a === b;
}

export function imageSettingsMatch(requested: FlowSettingsSnapshot, observed: FlowSettingsSnapshot) {
  return requested.mode === "image" && observed.mode === "image" &&
    settingKeys.every(key => requested[key] != null && sameSetting(key, requested[key], observed[key]));
}

// Settings can be identified by a model name, which can also occur on a generation button.
async function clickSetting(control: Locator, timeout = 3000) {
  const element = await control.elementHandle({ timeout });
  try {
    const unsafe = await element.evaluate(el => {
      const button = el.closest("button, input, [role=button]") ?? el;
      if (button.matches("[type=submit i], [type=image i], [formaction]") ||
          (button instanceof HTMLButtonElement && button.form && button.type === "submit")) return true;
      return [button.getAttribute("aria-label"), button.getAttribute("title"), button.textContent]
        .some(label => /\b(?:generate|create|submit|send|arrow_forward)\b|生成(?!设置)|创建|提交|发送/i.test(label ?? ""));
    });
    if (unsafe) throw mismatch("Unsafe settings control.");
    await element.click({ timeout });
  } finally {
    await element.dispose();
  }
}

function sameProject(page: Page, projectUrl: string) {
  const actual = new URL(page.url());
  const target = new URL(projectUrl);
  return actual.origin === target.origin && actual.pathname.replace(/\/$/, "") === target.pathname.replace(/\/$/, "");
}

async function promptValue(box: Locator) {
  return box.evaluate(el => el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement
    ? el.value : (el as HTMLElement).innerText).then(value => value.replace(/\r\n/g, "\n"));
}

function normalizePromptText(text: string) {
  return text.replace(/\r\n/g, "\n").replace(/\n{2,}/g, "\n").trim();
}

type AttachedCard = { labels: string[]; opaqueSrc: string | null; busy: boolean };
type BoundChip = { name: string; opaqueSrc?: string };
type CachedUploadedRef = { stagedName: string; opaqueSrc?: string; updatedAt: string };

function canonicalProjectKey(projectUrl: string) {
  const u = new URL(projectUrl);
  return u.origin + u.pathname.replace(/\/$/, "");
}

async function loadRefCache(cachePath: string | null): Promise<Record<string, CachedUploadedRef>> {
  if (!cachePath) return {};
  try {
    const raw = JSON.parse(await readFile(cachePath, "utf8"));
    return raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  } catch {
    return {};
  }
}

async function saveRefCache(cachePath: string | null, data: Record<string, CachedUploadedRef>): Promise<void> {
  if (!cachePath) return;
  try {
    await mkdir(path.dirname(cachePath), { recursive: true });
    await writeFile(cachePath, JSON.stringify(data, null, 2), "utf8");
  } catch {
    // Cache persistence is best-effort; upload verification remains authoritative.
  }
}

async function attachedCards(page: Page, box: Locator): Promise<AttachedCard[]> {
  const form = box.locator("xpath=ancestor::*[self::form or @data-flow-composer][1]");
  const root = await form.count() ? form : page.locator("body");
  const cards = page.locator("[data-flow-attached-ref], [data-attached-asset], flow-ingredient-chip.reference-ingredient-chip, flow-ingredient-chip")
    .or(root.locator("[aria-label^='移除'], [aria-label^='remove ' i], [aria-label='remove' i]"))
    .filter({ visible: true });
  return cards.evaluateAll(nodes => nodes
    .filter(el => !el.closest(".cdk-overlay-pane") && !nodes.some(other => other !== el && other.contains(el)))
    .map(el => {
      const attrs = ["data-flow-attached-ref", "data-attached-asset", "data-filename", "data-file-name", "title", "alt", "aria-label"];
      const labels = [(el as HTMLElement).innerText, ...[el, ...el.querySelectorAll("img, [title], [aria-label], [data-filename], [data-file-name]")]
        .flatMap(n => attrs.map(attr => n.getAttribute(attr) || ""))]
        .flatMap(v => [v.trim(), v.trim().replace(/^(?:remove(?: (?:asset|attachment|image|reference))?|移除(?:素材|图片|参考图)?)[:：\s]*/i, "")]);
      const isIngredient = el.tagName.toLowerCase() === "flow-ingredient-chip" || !!el.querySelector("img.chip-image");
      const imgSrc = isIngredient ? (el.querySelector("img")?.getAttribute("src") ?? null) : null;
      const ariaBusy = el.getAttribute("aria-busy") === "true" || !!el.querySelector("[aria-busy='true']");
      // A live Flow <flow-ingredient-chip> whose <img> src has not hydrated yet is still loading, not a foreign attachment.
      const busy = ariaBusy || (isIngredient && !imgSrc);
      return { labels, opaqueSrc: imgSrc, busy };
    }));
}

async function checkCards(page: Page, box: Locator, expected: BoundChip[], allowPending = false) {
  const cards = await attachedCards(page, box);
  if (cards.length > expected.length) {
    throw unverified(`Unexpected attachment count in composer (expected <=${expected.length}, actual ${cards.length}).`);
  }
  for (let i = 0; i < cards.length; i++) {
    const card = cards[i];
    const want = expected[i];
    if (card.busy) {
      if (allowPending) return false;
      throw unverified(`Attachment chip at slot ${i + 1} is still busy.`);
    }
    const ok = want.opaqueSrc ? card.opaqueSrc === want.opaqueSrc : card.labels.includes(want.name);
    if (!ok) {
      throw unverified(`Unexpected attachment or filename at slot ${i + 1} in the composer.`);
    }
  }
  if (cards.length === expected.length) return true;
  if (allowPending && cards.length === expected.length - 1) return false;
  throw unverified(`Missing attachment in the composer (expected ${expected.length}, actual ${cards.length}).`);
}

async function clickConfirmIfShown(page: Page, waitMs = 1200): Promise<boolean> {
  const confirm = page.getByRole("button", { name: /添加到提示|add to prompt/i });
  await confirm.first().waitFor({ state: "visible", timeout: waitMs }).catch(() => undefined);
  if (await confirm.count() === 1 && await confirm.isEnabled()) {
    await confirm.click();
    return true;
  }
  return false;
}

async function ensureAssetPickerClosed(page: Page): Promise<void> {
  const pane = page.locator(".cdk-overlay-pane:visible");
  if (!await pane.count()) return;
  await pane.first().waitFor({ state: "hidden", timeout: 1500 }).catch(async () => {
    await page.keyboard.press("Escape").catch(() => undefined);
    await pane.first().waitFor({ state: "hidden", timeout: 1500 }).catch(() => undefined);
  });
}

async function attachReference(
  page: Page,
  box: Locator,
  sourcePath: string,
  tempDir: string,
  logicalName: string,
  sha256: string | undefined,
  priorRecord: CachedUploadedRef | undefined,
  boundSoFar: BoundChip[],
  signal?: AbortSignal
): Promise<{ chip: BoundChip; stagedName: string; reused: boolean }> {
  await ensureAssetPickerClosed(page);
  const add = page.getByRole("button", { name: /在提示框中添加素材|添加素材|add.*asset/i });
  if (await add.count()) {
    await add.click();
    await page.waitForTimeout(300);
  }
  const exactFor = (n: string) => page.getByText(n, { exact: true }).filter({ visible: true });
  const optionFor = (n: string) => page.locator(".cdk-overlay-pane button[role=option], .cdk-overlay-pane .asset-item").filter({ hasText: n }).filter({ visible: true });
  const nameExists = async (n: string) => Boolean(
    await exactFor(n).count() || await optionFor(n).count() ||
    await page.getByAltText(n, { exact: true }).count() || await page.getByTitle(n, { exact: true }).count()
  );

  // Path 1: Verified reuse by (projectUrl + sha256) when we previously uploaded this exact file & recorded its Flow media identity.
  if (sha256 && priorRecord?.stagedName) {
    const reuseOpts = optionFor(priorRecord.stagedName);
    const reuseExact = exactFor(priorRecord.stagedName);
    const target = (await reuseOpts.count() === 1) ? reuseOpts.first()
      : (await reuseOpts.count() === 0 && await reuseExact.count() === 1) ? reuseExact.first() : null;
    if (target) {
      const txt = await target.innerText().catch(() => "");
      if (!/正在上传|uploading/i.test(txt)) {
        const optImg = target.locator("img");
        const optionThumbSrc = (await optImg.count()) ? await optImg.first().getAttribute("src", { timeout: 250 }).catch(() => null) : null;
        // Prefer the live signed thumbnail URL from the unique matched option (Flow rotates /asb/ signed URLs over time).
        const expectedSrc = optionThumbSrc ?? priorRecord.opaqueSrc ?? null;
        await target.click();
        await clickConfirmIfShown(page, 1200);
        const reuseDeadline = Date.now() + 12000;
        while (Date.now() < reuseDeadline) {
          signal?.throwIfAborted();
          await page.waitForTimeout(300);
          const cards = await attachedCards(page, box);
          if (cards.length > boundSoFar.length + 1) throw unverified(`Unexpected attachment count during reuse (expected ${boundSoFar.length + 1}, actual ${cards.length}).`);
          for (let i = 0; i < Math.min(cards.length, boundSoFar.length); i++) {
            const want = boundSoFar[i];
            const ok = want.opaqueSrc ? cards[i].opaqueSrc === want.opaqueSrc : cards[i].labels.includes(want.name);
            if (!ok) throw unverified(`Prior attachment at slot ${i + 1} changed during reuse.`);
          }
          if (cards.length === boundSoFar.length + 1) {
            const newest = cards[cards.length - 1];
            if (newest.busy) continue;
            const matched = expectedSrc
              ? newest.opaqueSrc === expectedSrc && !boundSoFar.some(b => b.opaqueSrc === newest.opaqueSrc)
              : newest.labels.includes(priorRecord.stagedName);
            if (matched) {
              await ensureAssetPickerClosed(page);
              return {
                chip: { name: priorRecord.stagedName, ...(newest.opaqueSrc ? { opaqueSrc: newest.opaqueSrc } : {}) },
                stagedName: priorRecord.stagedName,
                reused: true,
              };
            }
            throw unverified("Reused reference did not match recorded Flow media identity for " + logicalName);
          }
        }
      }
    }
  }

  // Path 2: Fresh upload. If a content-addressed (sha256) logical filename already exists in Flow's library from an earlier job,
  // stage under a collision-free unique filename so it never collides with prior uploads while preserving strict anti-spoof when sha256 is absent.
  let stagedName = logicalName;
  if (await nameExists(stagedName)) {
    if (!sha256) throw unverified("An asset with this name already exists: " + logicalName);
    const parsed = path.parse(logicalName);
    stagedName = `${parsed.name}_${randomUUID().slice(0, 8)}${parsed.ext}`;
    if (await nameExists(stagedName)) throw unverified("An asset with this name already exists: " + stagedName);
  }
  const uploadPath = path.join(tempDir, stagedName);
  await copyFile(sourcePath, uploadPath);

  const exactCandidates = exactFor(stagedName);
  const optionCandidates = optionFor(stagedName);
  const label = /上传媒体|上传图片|upload\s*上传|upload\s*media|upload\s*image|^upload$/i;
  const upload = page.getByRole("button", { name: label }).or(page.getByRole("menuitem", { name: label }));
  await upload.waitFor({ state: "visible", timeout: 10000 });
  const [chooser] = await Promise.all([page.waitForEvent("filechooser", { timeout: 15000 }), upload.click()]);
  await chooser.setFiles(uploadPath);
  let selected = false;
  let confirmed = false;
  let pickedThumbSrc: string | null = null;
  const deadline = Date.now() + 45000;
  for (let poll = 0; poll < 90 && Date.now() < deadline; poll++) {
    signal?.throwIfAborted();
    await page.waitForTimeout(500);
    const cards = await attachedCards(page, box);
    if (cards.length > boundSoFar.length + 1) throw unverified(`Unexpected attachment count in composer (expected <=${boundSoFar.length + 1}, actual ${cards.length}).`);
    for (let i = 0; i < Math.min(cards.length, boundSoFar.length); i++) {
      const want = boundSoFar[i];
      const ok = want.opaqueSrc ? cards[i].opaqueSrc === want.opaqueSrc : cards[i].labels.includes(want.name);
      if (!ok) throw unverified(`Prior attachment at slot ${i + 1} changed while binding slot ${boundSoFar.length + 1}.`);
    }
    if (cards.length === boundSoFar.length + 1) {
      const newest = cards[cards.length - 1];
      if (!newest.busy) {
        if (newest.labels.includes(stagedName)) {
          await ensureAssetPickerClosed(page);
          return { chip: { name: stagedName }, stagedName, reused: false };
        }
        const thumbMatches = !pickedThumbSrc || newest.opaqueSrc === pickedThumbSrc;
        if (selected && newest.opaqueSrc && thumbMatches && !boundSoFar.some(b => b.opaqueSrc === newest.opaqueSrc)) {
          await ensureAssetPickerClosed(page);
          return { chip: { name: stagedName, opaqueSrc: newest.opaqueSrc }, stagedName, reused: false };
        }
        throw unverified(`Unexpected attachment or filename at slot ${boundSoFar.length + 1} in the composer.`);
      }
      continue;
    }
    if (!selected) {
      const optCount = await optionCandidates.count();
      if (optCount > 1) throw unverified("Multiple assets match " + stagedName);
      if (optCount === 1) {
        const optText = await optionCandidates.first().innerText().catch(() => "");
        if (!/正在上传|uploading/i.test(optText)) {
          const optImg = optionCandidates.first().locator("img");
          pickedThumbSrc = (await optImg.count()) ? await optImg.first().getAttribute("src", { timeout: 250 }).catch(() => null) : null;
          await optionCandidates.first().click();
          selected = true;
          if (await clickConfirmIfShown(page, 600)) confirmed = true;
        }
      } else if (await exactCandidates.count()) {
        if (await exactCandidates.count() !== 1) throw unverified("Multiple assets match " + stagedName);
        const candText = await exactCandidates.first().innerText().catch(() => "");
        if (!/正在上传|uploading/i.test(candText)) {
          await exactCandidates.first().click();
          selected = true;
          if (await clickConfirmIfShown(page, 600)) confirmed = true;
        }
      }
    }
    if (selected && !confirmed) {
      if (await clickConfirmIfShown(page, 300)) confirmed = true;
    }
  }
  throw unverified("No matching attachment for " + stagedName);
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
        if (openedDetail && await downloadControl.isVisible().catch(() => false)) {
            download = await Promise.all([
                page.waitForEvent("download", { timeout: 5_000 }).catch(() => undefined),
                downloadControl.click(),
            ]).then(([value]) => value);
            if (!download) {
                const menuControls = page.locator(
                    ".cdk-overlay-pane:visible [role='menuitem'], [role='menu']:visible [role='menuitem'], [role='listbox']:visible [role='option'], .cdk-overlay-pane:visible button, [role='menu']:visible button"
                );
                await menuControls.first().waitFor({ state: "visible", timeout: 3_000 }).catch(() => undefined);
                const preferred2k = menuControls.filter({ hasText: /\b2K\b/i }).first();
                const fallbackRes = menuControls.filter({ hasText: /Original|Original size|原始|原图|1080p|720p/i }).first();
                const menuItem = (await preferred2k.count()) ? preferred2k : fallbackRes;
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
        if (media.href && !media.href.includes("/edit/") && /^https:\/\/([a-z0-9-]+\.)*(googleusercontent\.com|googleapis\.com|google\.com)\//i.test(media.href)) {
            const res = await page.context().request.get(media.href);
            if (res.ok()) {
                const buf = await res.body();
                if (buf.length > 1024 && /^image\//i.test(res.headers()["content-type"] ?? "")) {
                    const destinationDir = path.resolve(input.destinationDir);
                    await mkdir(destinationDir, { recursive: true });
                    const ext = (res.headers()["content-type"] ?? "").includes("png") ? ".png" : ".jpg";
                    const requestedName = input.fileName ? path.basename(input.fileName) : `${media.tileId}${ext}`;
                    const destination = path.join(destinationDir, requestedName);
                    await writeFile(destination, buf);
                    await this.ensurePngIfRequested(destination);
                    return { path: destination, suggestedFileName: requestedName, sourceUrl: media.href, media, bytes: (await stat(destination)).size };
                }
            }
        }
        if (!openedDetail)
            throw new Error("Flow media detail page does not expose a visible Download control.");
        throw new Error("Flow did not produce a download.");
    }
  capabilities() {
    return ADAPTER_CAPABILITIES;
  }

  private async settingsPanel(page: Page) {
    const explicit = page.locator("[data-flow-settings-panel]:visible");
    if (await explicit.count()) return explicit;
    const cdk = page.locator(".cdk-overlay-pane:visible").filter({
      has: page.locator("button[role=radio], [aria-label*='宽高比'], [aria-label*='选择模型'], .aspect-ratio-menu-trigger")
    });
    if (await cdk.count()) return cdk;
    return page.locator("[role=dialog]:visible, [role=menu]:visible");
  }

  private async readSettingsPanel(panel: Locator, trigger: Locator): Promise<FlowSettingsSnapshot> {
    const controls = await settingControls(panel);
    const summary = await trigger.evaluate(el => [el.getAttribute("aria-label"), (el as HTMLElement).innerText].join(" "));
    const observed: FlowSettingsSnapshot = {};
    for (const key of settingKeys) {
      const choices = controls.filter(c => c.value[key] != null);
      const selected = choices.filter(c => c.selected);
      // 只有单独显示当前值的下拉按钮可代替选中态，不能从选项列表猜测。
      if (!selected.length && choices.length === 1 && choices[0].selected === null &&
          choices[0].dropdown && (key === "model" || key === "aspect")) selected.push(choices[0]);
      const values = new Set(selected.map(c => c.value[key]));
      if (values.size > 1) throw mismatch("Conflicting selections for " + key);
      let value = selected[0]?.value[key] ?? null;
      if (!choices.length) {
        if (key === "model") value = normalizeModelName(summary).match(/Nano\s*Banana(?:\s+(?:Pro|\d+(?:\.\d+)?))?|Imagen\s*\d+(?:\.\d+)?/i)?.[0] ?? null;
        if (key === "aspect") value = summary.match(/\b\d+:\d+\b/)?.[0] ?? null;
        if (key === "resolution") value = summary.match(/\b[12]K\b/i)?.[0].toUpperCase() ?? null;
        if (key === "candidateCount") value = Number(summary.match(/[x×]\s*([1-4])\b/i)?.[1]) || null;
      }
      Object.assign(observed, { [key]: value });
    }
    if (!observed.mode && !controls.some(c => c.value.mode) && /^Nano\s*Banana/i.test(observed.model ?? "")) {
      observed.mode = "image";
    }
    return observed;
  }

  private async verifyImageSettings(page: Page, requested: FlowSettingsSnapshot, apply: boolean) {
    const explicit = page.locator("[data-flow-settings-trigger]:visible, button.settings-trigger-button:visible");
    const specificNamed = page.getByRole("button", { name: /设置触发器|模型设置|生成设置|(?:model\s*|generation\s*)?settings\s*trigger/i });
    const modelBtn = page.getByRole("button", { name: /Nano\s*Banana|Imagen/i })
      .and(page.locator("button:not(.cdk-overlay-pane *, [role=dialog] *, [role=menu] *, [data-flow-settings-panel] *)"));
    const fallbackNamed = page.getByRole("button", { name: /^设置$|^(?:model\s*|generation\s*)?settings$/i });
    const trigger = await explicit.count() ? explicit
      : await specificNamed.count() ? specificNamed
      : await modelBtn.count() ? modelBtn
      : fallbackNamed;
    if (await trigger.count() !== 1) throw mismatch("Expected one settings trigger.");
    let panel = await this.settingsPanel(page);
    if (!await panel.count()) {
      await clickSetting(trigger);
      await page.locator("[data-flow-settings-panel]:visible, .cdk-overlay-pane:visible, [role=dialog]:visible, [role=menu]:visible")
        .first().waitFor({ timeout: 3000 }).catch(() => { throw mismatch("Settings panel did not open."); });
      panel = await this.settingsPanel(page);
    }
    if (await panel.count() !== 1) throw mismatch("Ambiguous settings panel.");
    try {
      if (apply) {
        for (const key of settingKeys) {
          const target = requested[key];
          if (target == null) continue;
          const current = await this.readSettingsPanel(panel, trigger);
          if (sameSetting(key, current[key], target)) continue;
          const options = (await settingControls(panel)).filter(c => c.value[key] != null);
          let matches = options.filter(c => sameSetting(key, c.value[key], target));
          if (!matches.length && options.length === 1 && options[0].dropdown &&
              options[0].selected === null && (key === "model" || key === "aspect")) {
            await clickSetting(options[0].locator);
            await page.waitForTimeout(250);
            const menus = page.locator("[role=listbox]:visible, [role=menu]:visible, .cdk-overlay-pane:visible, [data-flow-settings-panel]:visible, [role=dialog]:visible");
            matches = (await settingControls(menus)).filter(c => sameSetting(key, c.value[key], target));
          }
          if (matches.length !== 1) throw mismatch("Expected one available option for " + key + "=" + target);
          await clickSetting(matches[0].locator);
          await page.waitForTimeout(200);
        }
      }
      if (await panel.count() !== 1) throw mismatch("Settings panel disappeared.");
      return await this.readSettingsPanel(panel, trigger);
    } catch (error) {
      if (error instanceof Error && "code" in error) throw error;
      throw mismatch("Could not verify settings controls.");
    } finally {
      if (await panel.count() === 1) {
        await clickSetting(trigger, 2000).catch(() => undefined);
        if (await panel.count() === 1) {
          await panel.waitFor({ state: "hidden", timeout: 1000 }).catch(async () => {
            await page.keyboard.press("Escape").catch(() => undefined);
          });
        }
        await panel.waitFor({ state: "hidden", timeout: 2000 }).catch(() => { throw mismatch("Settings remained open."); });
      }
    }
  }

  private assertObservedSettings(requested: FlowSettingsSnapshot, observed: FlowSettingsSnapshot): void {
    if (requested.mode && observed.mode !== requested.mode) {
      throw Object.assign(new Error(`SETTINGS_MISMATCH: expected mode=${requested.mode}, observed=${observed.mode ?? "unknown"}.`), { code: "SETTINGS_MISMATCH", requested, observed });
    }
    if (requested.model && !sameSetting("model", requested.model, observed.model)) {
      throw Object.assign(new Error(`SETTINGS_MISMATCH: expected model="${requested.model}", observed="${observed.model ?? "unknown"}". Refusing silent fallback.`), { code: "SETTINGS_MISMATCH", requested, observed });
    }
    if (requested.aspect && !sameSetting("aspect", requested.aspect, observed.aspect)) {
      throw Object.assign(new Error(`SETTINGS_MISMATCH: expected aspect=${requested.aspect}, observed=${observed.aspect ?? "unknown"}.`), { code: "SETTINGS_MISMATCH", requested, observed });
    }
    if (requested.resolution && observed.resolution !== requested.resolution) {
      throw Object.assign(new Error(`SETTINGS_MISMATCH: expected resolution=${requested.resolution}, observed=${observed.resolution ?? "unknown"}.`), { code: "SETTINGS_MISMATCH", requested, observed });
    }
    if (requested.thinkingLevel && observed.thinkingLevel !== requested.thinkingLevel) {
      throw Object.assign(new Error(`SETTINGS_MISMATCH: expected thinkingLevel=${requested.thinkingLevel}, observed=${observed.thinkingLevel ?? "unknown"}.`), { code: "SETTINGS_MISMATCH", requested, observed });
    }
    if (requested.candidateCount != null && observed.candidateCount !== requested.candidateCount) {
      throw Object.assign(new Error(`SETTINGS_MISMATCH: expected candidateCount=x${requested.candidateCount}, observed=${observed.candidateCount ?? "unknown"}.`), { code: "SETTINGS_MISMATCH", requested, observed });
    }
  }

  private imageJobRunning = false;
  private refCacheMem: Record<string, CachedUploadedRef> = {};

  private refCachePath() {
    return this.config?.profileDir ? path.join(path.dirname(this.config.profileDir), "uploaded-refs-v1.json") : null;
  }

  private beginImageOperation() {
    if (this.imageJobRunning) {
      throw Object.assign(new Error("A Flow image operation is already running."), { code: "FLOW_BUSY", state: "not_submitted" });
    }
    this.imageJobRunning = true;
  }

  async preflightImageSettings(input: ImagePreflightInput) {
    this.beginImageOperation();
    try {
      this.validateFlowProjectUrl(input.projectUrl);
      input.signal?.throwIfAborted();
      const requestedSettings = {
        mode: "image" as const, model: input.model, aspect: input.aspect,
        resolution: input.resolution, thinkingLevel: input.thinkingLevel, candidateCount: input.candidateCount,
      };
      let authenticated = false;
      let projectReachable = false;
      let composerClean: boolean | null = null;
      let draftPresent: boolean | null = null;
      let existingAttachments: number | null = null;
      let observedSettings: FlowSettingsSnapshot = {};
      let settingsChanged = false;
      const result = (code: PreflightCode) => {
        input.signal?.throwIfAborted();
        const settingsVerified = imageSettingsMatch(requestedSettings, observedSettings);
        return {
          ok: authenticated && projectReachable && composerClean === true && settingsVerified,
          code, authenticated, projectReachable,
          adapterVersion: ADAPTER_VERSION, capabilities: ADAPTER_CAPABILITIES,
          requestedSettings, observedSettings, settingsVerified,
          composerClean, draftPresent, existingAttachments,
          applyRequested: Boolean(input.apply), settingsChanged, checkedAt: new Date().toISOString(),
          submitClicked: false as const, creditsSpent: 0 as const,
        };
      };

      const page = await this.ensurePage();
      input.signal?.throwIfAborted();
      let navigationFailed = false;
      if (!sameProject(page, input.projectUrl)) {
        try {
          const response = await page.goto(input.projectUrl, {
            waitUntil: "domcontentloaded", timeout: 45000, signal: input.signal,
          });
          navigationFailed = !!response && !response.ok();
        } catch {
          input.signal?.throwIfAborted();
          navigationFailed = true;
        }
      }
      input.signal?.throwIfAborted();
      authenticated = (await this.detectAuthentication()) !== "login_required";
      if (!authenticated) return result("LOGIN_REQUIRED");
      projectReachable = !navigationFailed && sameProject(page, input.projectUrl);
      if (!projectReachable) return result("PROJECT_UNREACHABLE");

      const inspectComposer = async () => {
        try {
          const box = await promptControl(page);
          draftPresent = Boolean((await promptValue(box)).trim());
          existingAttachments = (await attachedCards(page, box)).length;
          composerClean = !draftPresent && existingAttachments === 0;
          return composerClean;
        } catch {
          composerClean = null;
          draftPresent = null;
          existingAttachments = null;
          return null;
        }
      };
      const conflict = () => result(draftPresent ? "PROMPT_DRAFT_CONFLICT" : "EXISTING_ATTACHMENTS");
      input.signal?.throwIfAborted();
      const clean = await inspectComposer();
      if (clean === null) return result("COMPOSER_UNAVAILABLE");
      input.signal?.throwIfAborted();
      const before = await this.verifyImageSettings(page, requestedSettings, false).catch(() => null);
      if (before) observedSettings = before;
      if (!clean) return conflict();
      if (!before) return result("SETTINGS_UNVERIFIED");

      if (input.apply === true && !imageSettingsMatch(requestedSettings, before)) {
        // A draft or attachment may have appeared while the settings panel was open.
        input.signal?.throwIfAborted();
        const stillClean = await inspectComposer();
        if (stillClean === null) return result("COMPOSER_UNAVAILABLE");
        if (!stillClean) return conflict();
        input.signal?.throwIfAborted();
        if (!sameProject(page, input.projectUrl)) {
          projectReachable = false;
          return result("PROJECT_UNREACHABLE");
        }
        // Even a failed apply can change some fields. Only the reopened panel proves persistence.
        try {
          await this.verifyImageSettings(page, requestedSettings, true);
        } catch {
          // A panel that failed to close cannot provide an independent second read.
          const closed = await this.settingsPanel(page).then(panel => panel.count()).then(n => n === 0).catch(() => false);
          if (!closed) {
            observedSettings = {};
            return result("SETTINGS_UNVERIFIED");
          }
        }
        input.signal?.throwIfAborted();
        const after = await this.verifyImageSettings(page, requestedSettings, false).catch(() => null);
        observedSettings = after ?? {};
        if (!after) return result("SETTINGS_UNVERIFIED");
        settingsChanged = settingKeys.some(key => before[key] != null && after[key] != null &&
          !sameSetting(key, before[key], after[key]));
      }
      if (settingKeys.some(key => observedSettings[key] == null)) return result("SETTINGS_UNVERIFIED");
      return result(imageSettingsMatch(requestedSettings, observedSettings) ? "OK" : "SETTINGS_MISMATCH");
    } finally {
      this.imageJobRunning = false;
    }
  }

  async runImageJob(input: ImageInput) {
    this.beginImageOperation();
    let state: "not_submitted" | "unknown" | "submitted" = "not_submitted";
    const downloads: { path: string; bytes: number; tileId: string; sourceUrl: string }[] = [];
    const tempDirs: string[] = [];
    const startedAt = Date.now();
    const verify = Boolean(input.verifySettings || input.model || input.aspect || input.resolution || input.thinkingLevel || input.candidateCount != null);
    const expectedCount = input.candidateCount ?? (input.downloadAllCandidates ? 2 : 1);
    const requestedSettings: FlowSettingsSnapshot = verify ? {
      mode: "image",
      ...(input.model && { model: input.model }),
      ...(input.aspect && { aspect: input.aspect }),
      ...(input.resolution && { resolution: input.resolution }),
      ...(input.thinkingLevel && { thinkingLevel: input.thinkingLevel }),
      ...(input.candidateCount != null && { candidateCount: input.candidateCount }),
    } : {};
    let observedSettings: FlowSettingsSnapshot = {};
    const attachedReferences: Array<{ index: number; role: string; uploadName: string; stagedUploadName?: string; reused?: boolean; path: string; sha256?: string }> = [];
    try {
      input.signal?.throwIfAborted();
      const refs = (input.referenceFilePaths ?? []).map(ref => typeof ref === "string" ? { path: ref } : ref);
      if (input.referenceFilePath && refs.length) throw unverified("Use only one reference input format.");
      if (input.referenceFilePath) refs.push({ path: input.referenceFilePath });
      if (refs.length > ADAPTER_CAPABILITIES.maxReferences) {
        throw Object.assign(new Error("Flow accepts at most three reference images."), { code: "TOO_MANY_REFERENCES" });
      }
      const names = refs.map(ref => ref.uploadName ?? ("flow-" + randomUUID() + path.extname(ref.path)));
      if (names.some(n => !n.trim() || n !== n.trim() || /[\\/:*?"<>|\x00-\x1f]|[.]$/.test(n)) ||
          new Set(names.map(n => n.toLowerCase())).size !== names.length) {
        throw unverified("Upload names must be unique, safe filenames.");
      }
      for (const ref of refs) await access(path.resolve(ref.path));
      this.validateFlowProjectUrl(input.projectUrl);
      const page = await this.ensurePage();
      if (!sameProject(page, input.projectUrl)) {
        await page.goto(input.projectUrl, { waitUntil: "domcontentloaded", timeout: 45000 });
        await page.waitForTimeout(3000);
      }
      const guardProject = () => {
        if (!sameProject(page, input.projectUrl)) throw Error("Unexpected Flow project.");
      };
      guardProject();
      const prompt = input.prompt.replace(/\r\n/g, "\n");
      const guardDraft = async (box: Locator) => {
        const text = await promptValue(box);
        if (text.trim() && normalizePromptText(text) !== normalizePromptText(prompt)) {
          throw Object.assign(new Error("Existing Flow prompt left intact."), { code: "PROMPT_DRAFT_CONFLICT" });
        }
        return text;
      };
      // 切换模式、上传或写入提示词前，先保护未知草稿和已有附件。
      let box = await promptControl(page);
      await guardDraft(box);
      const boundChips: BoundChip[] = [];
      await checkCards(page, box, boundChips);
      const agent = page.getByRole("button", { name: /Flow 智能体|Flow Agent/i });
      const body = await page.locator("body").innerText();
      if (await agent.count() === 1 && !/Nano Banana/i.test(body) && /接下来做什么|what.s next/i.test(body)) {
        await agent.click();
        await page.waitForTimeout(1000);
        box = await promptControl(page);
        await guardDraft(box);
        await checkCards(page, box, boundChips);
      }
      const checkSettings = async (apply: boolean) => {
        if (!verify) return;
        observedSettings = await this.verifyImageSettings(page, requestedSettings, apply);
        this.assertObservedSettings(requestedSettings, observedSettings);
      };
      await checkSettings(true);
      const cachePath = this.refCachePath();
      const refCache = { ...(await loadRefCache(cachePath)), ...this.refCacheMem };
      const projectKey = canonicalProjectKey(input.projectUrl);
      const usedStagedNames: string[] = [];
      for (const [idx, ref] of refs.entries()) {
        input.signal?.throwIfAborted();
        guardProject();
        const absolute = path.resolve(ref.path);
        const logicalName = names[idx];
        const dir = await mkdtemp(path.join(tmpdir(), "flow-ref-"));
        tempDirs.push(dir);
        const cacheKey = ref.sha256 ? `${projectKey}::${ref.sha256}` : null;
        const priorRecord = cacheKey ? refCache[cacheKey] : undefined;
        let bound: { chip: BoundChip; stagedName: string; reused: boolean };
        try {
          bound = await attachReference(page, box, absolute, dir, logicalName, ref.sha256, priorRecord, boundChips, input.signal);
        } catch (error) {
          input.signal?.throwIfAborted();
          if (error instanceof Error && "code" in error) throw error;
          throw unverified("Could not upload and verify " + logicalName);
        }
        boundChips.push(bound.chip);
        usedStagedNames.push(bound.stagedName);
        if (cacheKey) {
          const entry: CachedUploadedRef = {
            stagedName: bound.stagedName,
            ...(bound.chip.opaqueSrc ? { opaqueSrc: bound.chip.opaqueSrc } : {}),
            updatedAt: new Date().toISOString(),
          };
          refCache[cacheKey] = entry;
          this.refCacheMem[cacheKey] = entry;
          await saveRefCache(cachePath, refCache);
        }
        attachedReferences.push({
          index: idx + 1, role: ref.role ?? "reference", uploadName: logicalName,
          ...(bound.stagedName !== logicalName ? { stagedUploadName: bound.stagedName } : {}),
          ...(bound.reused ? { reused: true } : {}),
          path: absolute, sha256: ref.sha256,
        });
      }
      guardProject();
      box = await promptControl(page);
      if (normalizePromptText(await guardDraft(box)) !== normalizePromptText(prompt)) await box.fill(input.prompt);
      const baseline = await this.inspectMedia();
      const baselineIds = new Set(baseline.flatMap(m => [m.tileId, m.providerMediaId].filter(Boolean)));
      // 上传、输入和媒体扫描均结束后只读复核，避免重新选择掩盖了设置重置。
      await checkSettings(false);
      const submit = await submitControl(page, box);
      await checkCards(page, box, boundChips);
      if (normalizePromptText(await promptValue(box)) !== normalizePromptText(prompt)) throw Error("Flow prompt changed before submit.");
      guardProject();
      input.signal?.throwIfAborted();
      state = "unknown";
      const submittedAt = new Date().toISOString();
      await submit.click({ timeout: 15000 });
      state = "submitted";
      const deadline = Date.now() + Math.max(20, input.timeoutSeconds ?? 180) * 1000;
      const found = new Map<string, FlowMediaItem>();
      let polls = 0;
      let settling = false;
      while (Date.now() < deadline) {
        input.signal?.throwIfAborted();
        await page.waitForTimeout((settling ? 1 : Math.max(3, input.pollIntervalSeconds ?? 6)) * 1000);
        guardProject();
        input.signal?.throwIfAborted();
        polls++;
        for (const m of await this.inspectMedia()) {
          const key = m.providerMediaId || m.tileId;
          if (m.kind !== "image" || names.includes(m.title) || usedStagedNames.includes(m.title) || !key || baselineIds.has(m.tileId) || baselineIds.has(key)) continue;
          if (m.providerMediaId && found.get(m.tileId)?.providerMediaId == null) found.delete(m.tileId);
          if (!m.providerMediaId && [...found.values()].some(v => v.tileId === m.tileId)) continue;
          found.set(key, m);
        }
        if (found.size > expectedCount || settling || (input.strictAttribution === false && found.size === expectedCount)) break;
        settling = found.size === expectedCount;
      }
      const details = {
        jobId: input.jobId, expectedCount, candidateCount: found.size, requestedSettings, observedSettings,
        settingsVerified: verify, actualModel: observedSettings.model ?? null, actualAspect: observedSettings.aspect ?? null,
        actualResolution: observedSettings.resolution ?? null, actualThinkingLevel: observedSettings.thinkingLevel ?? null,
        attachedReferences, submittedAt, polls,
      };
      if (found.size > expectedCount) {
        return {
          ...details, state: "ambiguous_output" as const, status: "ambiguous_output", code: "AMBIGUOUS_OUTPUT",
          ambiguousMedia: [...found.values()], downloads, elapsedMs: Date.now() - startedAt,
        };
      }
      const parsed = path.parse(input.fileName);
      const items = [...found.values()].map((m, i) => ({
        mediaId: m.tileId,
        fileName: i ? parsed.name + "_" + (i + 1) + (parsed.ext || ".png") : input.fileName,
      }));
      for (const [i, item] of items.entries()) {
        try {
          input.signal?.throwIfAborted();
          const saved = await this.downloadMedia({ ...item, projectUrl: input.projectUrl, destinationDir: input.destinationDir });
          downloads.push({ path: saved.path, bytes: saved.bytes, tileId: item.mediaId, sourceUrl: saved.sourceUrl });
        } catch (err) {
          return {
            ...details, state: "download_failed" as const, status: "download_failed",
            downloadError: err instanceof Error ? err.message : String(err),
            resultMediaIds: items.map(it => it.mediaId),
            downloads, pending: items.slice(i), elapsedMs: Date.now() - startedAt,
          };
        }
      }
      return {
        ...details, state, status: downloads.length === expectedCount ? "complete" : "timeout",
        resultMediaIds: downloads.map(d => d.tileId), downloads, elapsedMs: Date.now() - startedAt,
      };
    } catch (e) {
      throw Object.assign(e instanceof Error ? e : Error("Flow failure"), { state, requestedSettings, observedSettings, attachedReferences });
    } finally {
      this.imageJobRunning = false;
      for (const dir of tempDirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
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
      lastMatches = items.filter(item => input.mediaId
        ? item.tileId === input.mediaId || item.providerMediaId === input.mediaId
        : normalizedTitle && item.title.toLocaleLowerCase().includes(normalizedTitle));
      if (lastMatches.length === 1) return lastMatches[0];
      if (lastMatches.length > 1) break;
      await (await this.ensurePage()).waitForTimeout(2_000);
    }
    throw new Error(`Expected one Flow media item, found ${lastMatches.length}. Inspect flow_inspect_page.media and use tileId or providerMediaId.`);
  }

  private async ensurePngIfRequested(destination: string): Promise<void> {
    if (!destination.toLowerCase().endsWith(".png")) return;
    const buf = await readFile(destination);
    if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
        buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return;
    let mime: string | null = null;
    if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) mime = "image/jpeg";
    else if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP") mime = "image/webp";
    if (!mime) return;
    const page = await this.ensurePage();
    const convertOn = (target: Page) => target.evaluate(async ({ b64, contentType }) => {
      const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
      const bmp = await createImageBitmap(new Blob([raw], { type: contentType }));
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("2D canvas context unavailable.");
      ctx.drawImage(bmp, 0, 0);
      bmp.close();
      const blob = await canvas.convertToBlob({ type: "image/png" });
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let bin = "";
      const chunk = 0x8000;
      for (let i = 0; i < bytes.length; i += chunk) {
        bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
      }
      return btoa(bin);
    }, { b64: buf.toString("base64"), contentType: mime });
    let pngB64: string;
    try {
      pngB64 = await convertOn(page);
    } catch {
      const helper = await page.context().newPage();
      try { pngB64 = await convertOn(helper); } finally { await helper.close().catch(() => undefined); }
    }
    const pngBytes = Buffer.from(pngB64, "base64");
    if (pngBytes.length < 8 || pngBytes[0] !== 0x89 || pngBytes[1] !== 0x50) {
      throw new Error("Failed to convert Flow JPEG/WebP download to PNG.");
    }
    await writeFile(destination, pngBytes);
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
    await this.ensurePngIfRequested(destination);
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
