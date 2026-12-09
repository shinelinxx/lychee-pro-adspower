/**
 * Built-in AdsPower CDP Gemini web interaction engine.
 *
 * Page automation selectors, passive network observation, and status/login/quota
 * detection heuristics are adapted from the MIT-licensed upstream project
 * `wanghuayu666/LycheePro`.
 * Copyright (c) wanghuayu666/LycheePro contributors (MIT License).
 */

import { setTimeout as delay } from "node:timers/promises";
import { LycheeError } from "../errors.ts";
import type { CdpSession } from "./cdp.ts";
import {
  cleanGeminiDomText,
  detectCaptchaSignal,
  detectLoginSignal,
  detectQuotaSignal,
  hasImageGenerationPlaceholder,
  parseCooldownUntil,
  parseGeminiPayload,
  stripImagePlaceholders,
  type GeminiCitation,
} from "./geminiParser.ts";
import { cancelled, checkCancellation, combineSignals } from "./queue.ts";
import type { LocalStore, StoredAsset } from "./store.ts";

const geminiAppUrl = "https://gemini.google.com/app";
const observerBindingName = "__lycheeGeminiReport";
const authCookieNames = new Set(["__Secure-1PSID", "SID"]);

export type ProfileFailureReason = "captcha" | "needs_login" | "cooldown" | "unsupported_mode" | "attachment_timeout";

export class GeminiProfileError extends LycheeError {
  readonly profileReason: ProfileFailureReason;
  readonly hasOutput: boolean;
  readonly cooldownUntil?: number;

  constructor(
    profileReason: ProfileFailureReason,
    message: string,
    options: { hasOutput?: boolean; cooldownUntil?: number } = {},
  ) {
    super(
      profileReason === "cooldown"
        ? "rate_limit"
        : profileReason === "attachment_timeout"
          ? "timeout"
          : "protocol",
      message,
    );
    this.name = "GeminiProfileError";
    this.profileReason = profileReason;
    this.hasOutput = Boolean(options.hasOutput);
    this.cooldownUntil = options.cooldownUntil;
  }
}

export interface GeminiTurnRequest {
  prompt: string;
  nativeUrl?: string;
  options?: { deepThink?: boolean; search?: boolean; image?: boolean };
  attachments?: string[];
  timeoutMs: number;
}

export interface GeminiTurnResult {
  text: string;
  thinking?: string;
  citations: GeminiCitation[];
  images: Array<StoredAsset & { alt?: string }>;
  nativeUrl?: string;
  conversationRemoteId?: string;
  model?: string;
}

export interface LoginProbeResult {
  state: "ready" | "needs_login" | "captcha";
  message?: string;
  url?: string;
}

export interface GeminiEngine {
  probeLogin(tab: CdpSession, signal: AbortSignal): Promise<LoginProbeResult>;
  sendTurn(tab: CdpSession, request: GeminiTurnRequest, store: LocalStore, signal: AbortSignal): Promise<GeminiTurnResult>;
}

interface CdpCookie {
  name?: string;
}

interface EvaluateResult<T> {
  result?: { value?: T };
  exceptionDetails?: { text?: string };
}

interface BindingEvent {
  name?: string;
  payload?: string;
}

interface PageProbePayload {
  url: string;
  title: string;
  bodyText: string;
  hasComposer: boolean;
  hasToolsTrigger?: boolean;
  hasStaleAttachments?: boolean;
  hasSignInLink: boolean;
  captchaDom: string;
}

interface PollPayload {
  url: string;
  title: string;
  bodyText: string;
  hasComposer: boolean;
  hasSignInLink: boolean;
  captchaDom: string;
  isStreaming: boolean;
  responseCount: number;
  domText: string;
  domImages: Array<{ url: string; alt?: string }>;
  quotaBanner: string;
  composerTextLen?: number;
  topConversationHref?: string;
}

interface ObserverReport {
  type?: "chunk" | "done" | "status" | "dispatch";
  status?: number;
  body?: string;
  isProcessSession?: boolean;
}

const observerInstallScript = `(() => {
  if (window.__lycheeGeminiObserverVersion === 5) return true;
  window.__lycheeGeminiObserverVersion = 5;
  const report = (payload) => {
    try {
      if (typeof window.${observerBindingName} === "function") {
        window.${observerBindingName}(JSON.stringify(payload));
      }
    } catch {}
  };
  const isTarget = (url) => {
    if (typeof url !== "string") return false;
    if (/batchexecute|signaler-pa|cspreport|generate_204|ProcessFile|UploadFile/i.test(url)) return false;
    return /StreamGenerate|BardFrontendService|processSession|gemini\\.google\\.com.*(?:\\/channel|\\/stream)/i.test(url);
  };
  const payloadLen = (body) => {
    if (typeof body === "string") return body.length;
    if (body && typeof body.byteLength === "number") return body.byteLength;
    if (body && typeof body.size === "number") return body.size;
    return 0;
  };
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function(...args) {
      const req = args[0];
      const init = args[1];
      const url = typeof req === "string" ? req : (req && typeof req.url === "string" ? req.url : "");
      const method = (init && typeof init.method === "string" ? init.method : (req && typeof req.method === "string" ? req.method : "GET")).toUpperCase();
      const isProcessSession = /processSession/i.test(url);
      if (isProcessSession && method === "POST" && payloadLen(init && init.body) > 120) {
        report({ type: "dispatch", isProcessSession: true });
      }
      const promise = origFetch.apply(this, args);
      if (isTarget(url) && (!isProcessSession || method === "GET")) {
        promise.then((res) => {
          report({ type: "status", status: res.status, isProcessSession });
          try {
            const clone = res.clone();
            clone.text().then((body) => {
              if (body) report({ type: "chunk", status: res.status, body, isProcessSession });
              if (!isProcessSession) report({ type: "done", status: res.status, isProcessSession });
            }).catch(() => {});
          } catch {}
        }).catch(() => {});
      }
      return promise;
    };
  }
  const origOpen = XMLHttpRequest.prototype.open;
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function(method, url, ...rest) {
    this.__lycheeMethod = typeof method === "string" ? method.toUpperCase() : "";
    this.__lycheeUrl = typeof url === "string" ? url : "";
    return origOpen.call(this, method, url, ...rest);
  };
  XMLHttpRequest.prototype.send = function(...args) {
    const isProcessSession = /processSession/i.test(this.__lycheeUrl || "");
    if (isProcessSession && this.__lycheeMethod === "POST" && payloadLen(args[0]) > 120) {
      report({ type: "dispatch", isProcessSession: true });
    }
    if (isTarget(this.__lycheeUrl) && (!isProcessSession || this.__lycheeMethod === "GET")) {
      let lastLen = 0;
      const emit = (type) => {
        try {
          const text = typeof this.responseText === "string" ? this.responseText : "";
          if (text.length > lastLen) {
            const chunk = text.slice(lastLen);
            lastLen = text.length;
            report({ type: "chunk", status: this.status, body: chunk, isProcessSession });
          }
          if (type === "done" && !isProcessSession) report({ type: "done", status: this.status, isProcessSession });
        } catch {}
      };
      this.addEventListener("progress", () => emit("chunk"));
      this.addEventListener("load", () => emit("done"));
    }
    return origSend.apply(this, args);
  };
  return false;
})()`;

const visibleIndicatorHelpersJs = `
  const isVisibleIndicator = (el) => {
    if (!el) return false;
    if (typeof el.getAttribute === 'function' && el.getAttribute('aria-hidden') === 'true') return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(el);
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
      } catch {}
    }
    return true;
  };
  const hasVisibleIndicator = (root, sel) => {
    if (!root) return false;
    if (typeof root.querySelectorAll === 'function') {
      for (const el of root.querySelectorAll(sel)) {
        if (isVisibleIndicator(el)) return true;
      }
      return false;
    }
    if (typeof root.querySelector === 'function') {
      return isVisibleIndicator(root.querySelector(sel));
    }
    return false;
  };`;

const nonConversationRouteIdRegex = /^(settings|gems|extensions|mystuff|activity|help|download|updates|faq|about|privacy|terms|explore|prompts|scheduled|apps|search|new|home|welcome|billing|subscriptions|saved-info|memory)$/i;

export function isValidSidebarConversationHref(href: string | undefined): boolean {
  if (!href) return false;
  const match = /^\/app\/([A-Za-z0-9_-]+)$/.exec(href.trim());
  if (!match) return false;
  const id = match[1]!;
  if (nonConversationRouteIdRegex.test(id)) return false;
  return (id.length >= 6 && /\d/.test(id)) || /^[0-9a-f]{12,}$/i.test(id);
}

export const pageProbeScript = `(() => {${visibleIndicatorHelpersJs}
  const composer = document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea[aria-label*="Gemini" i], textarea');
  const toolsTrigger = document.querySelector('button[aria-label*="Upload & tools" i], button[aria-label*="上传和工具" i], button[aria-label*="上傳和工具" i], button.toolbox-drawer-button, input-area-v2 gem-icon-button.menu-button button');
  const hasStaleAttachments = Boolean(
    document.querySelector('uploader-file-preview, file-preview')
    || hasVisibleIndicator(document, 'input-area-v2 [role="progressbar"], input-area-v2 mat-progress-spinner, input-area-v2 mat-progress-bar')
  );
  const signIn = document.querySelector('a[href*="accounts.google.com"], button[aria-label*="Sign in" i], a[aria-label*="Sign in" i]');
  const captchaEl = document.querySelector('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], .cf-turnstile, .g-recaptcha');
  return {
    url: location.href,
    title: document.title || "",
    bodyText: (document.body?.innerText || "").slice(0, 2000),
    hasComposer: Boolean(composer),
    hasToolsTrigger: Boolean(toolsTrigger),
    hasStaleAttachments,
    hasSignInLink: Boolean(signIn),
    captchaDom: captchaEl ? (captchaEl.outerHTML || "captcha-element").slice(0, 300) : "",
  };
})()`;

export const pollStateScript = `(() => {
  const composer = document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea');
  const signIn = document.querySelector('a[href*="accounts.google.com"], button[aria-label*="Sign in" i]');
  const captchaEl = document.querySelector('iframe[src*="turnstile"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="arkoselabs"], .cf-turnstile, .g-recaptcha');
  const stopBtn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止" i], button.stop-button');
  const modelResponses = Array.from(document.querySelectorAll('model-response, [data-test-id="model-response"]'));
  const responses = modelResponses.length > 0
    ? modelResponses
    : Array.from(document.querySelectorAll('message-content'));
  const latest = responses[responses.length - 1];
  const ignoredImgUrl = /favicon|\\/images\\/branding\\/|\\/maps\\/vt\\/|googleusercontent\\.com\\/image_generation_content|googleusercontent\\.com\\/(?:a|ogw)\\/|gstatic\\.com\\/lamda\\/images\\/|media_gen_templates|image_templates|ssl\\.gstatic\\.com\\/|^data:image\\/svg\\+xml/i;
  const rawDomImages = latest
    ? Array.from(latest.querySelectorAll('img')).flatMap((img) => {
        if (img.closest('bard-avatar, user-avatar, .avatar, [data-test-id*="avatar" i], .model-icon, .response-header, user-query, uploader-file-preview, file-preview, input-area-v2, .attachment-preview-wrapper, [data-test-id*="template" i], .template-card')) {
          return [];
        }
        const url = img.currentSrc || img.getAttribute('src') || '';
        if (!url || ignoredImgUrl.test(url)) return [];
        if (!img.complete || img.naturalWidth <= 0 || img.naturalHeight <= 0) return [];
        const inGen = Boolean(img.closest('generated-image, single-image, .generated-image, .image-container'));
        const minSize = inGen ? 64 : 128;
        if (img.naturalWidth < minSize || img.naturalHeight < minSize) return [];
        const rawAlt = (img.getAttribute('alt') || '').replace(/^[\\s,，]+/, '').trim();
        return [{ url, inGen, ...(rawAlt ? { alt: rawAlt } : {}) }];
      })
    : [];
  const genOnlyImages = rawDomImages.filter((item) => item.inGen);
  const domImages = (genOnlyImages.length > 0 ? genOnlyImages : rawDomImages).map(({ url, alt }) => (alt ? { url, alt } : { url }));
  const alertEl = document.querySelector('[role="alert"], .error-banner, .quota-banner');
  const sideNavContainers = typeof document.querySelectorAll === 'function'
    ? Array.from(document.querySelectorAll('bard-sidenav, side-navigation-content, [data-test-id="side-nav"], conversations-list, .conversations-container'))
    : [];
  const nonConvRouteId = /^(settings|gems|extensions|mystuff|activity|help|download|updates|faq|about|privacy|terms|explore|prompts|scheduled|apps|search|new|home|welcome|billing|subscriptions|saved-info|memory)$/i;
  const isValidConvHref = (href) => {
    const m = /^\\/app\\/([A-Za-z0-9_-]+)$/.exec((href || '').trim());
    if (!m) return false;
    const id = m[1];
    if (nonConvRouteId.test(id)) return false;
    return (id.length >= 6 && /\\d/.test(id)) || /^[0-9a-f]{12,}$/i.test(id);
  };
  let topConversationHref = '';
  for (const container of sideNavContainers) {
    const links = typeof container?.querySelectorAll === 'function'
      ? Array.from(container.querySelectorAll('a[href^="/app/"]'))
      : (typeof container?.querySelector === 'function' ? [container.querySelector('a[href^="/app/"]')].filter(Boolean) : []);
    for (const link of links) {
      const href = (link?.getAttribute?.('href') || '').trim();
      if (isValidConvHref(href)) {
        topConversationHref = href;
        break;
      }
    }
    if (topConversationHref) break;
  }
  return {
    url: location.href,
    title: document.title || "",
    bodyText: (document.body?.innerText || "").slice(0, 2000),
    hasComposer: Boolean(composer),
    hasSignInLink: Boolean(signIn),
    captchaDom: captchaEl ? (captchaEl.outerHTML || "captcha-element").slice(0, 300) : "",
    isStreaming: Boolean(stopBtn && !stopBtn.hasAttribute('disabled')),
    responseCount: responses.length,
    domText: latest ? (latest.innerText || "") : "",
    domImages,
    quotaBanner: alertEl ? (alertEl.innerText || "").slice(0, 500) : "",
    composerTextLen: composer
      ? (
          (composer.tagName === "TEXTAREA" || composer.tagName === "INPUT")
            ? String(composer.value || "")
            : (composer.innerText || composer.textContent || "")
        ).trim().length
      : undefined,
    topConversationHref,
  };
})()`;

const stopGenerationScript = `(() => {
  const btn = document.querySelector('button[aria-label*="Stop" i], button[aria-label*="停止" i], button.stop-button');
  if (btn && typeof btn.click === "function") {
    btn.click();
    return true;
  }
  return false;
})()`;

const dismissWelcomeScript = `(() => {
  const exactLabels = /^(开始使用|get started|跳过|skip|知道了|got it|不关联内容应用，直接使用|use without connecting)$/i;
  const containers = Array.from(document.querySelectorAll('.cdk-overlay-container [role="dialog"], mat-dialog-container, .disclaimer-container, .welcome-dialog'));
  const scope = containers.length > 0 ? containers : [document.body];
  for (const root of scope) {
    if (!root) continue;
    const btns = Array.from(root.querySelectorAll('button'));
    const btn = btns.find((el) => {
      const label = (el.innerText || el.getAttribute('aria-label') || '').trim();
      return exactLabels.test(label);
    });
    if (btn && typeof btn.click === 'function') {
      btn.click();
      return (btn.innerText || btn.getAttribute('aria-label') || '').trim();
    }
  }
  return null;
})()`;

export function buildToggleScript(mode: "deepThink" | "search" | "image"): string {
  const patterns: Record<"deepThink" | "search" | "image", string[]> = {
    deepThink: ["deep think", "深度思考", "thinking level", "思考级别", "思考級別", "thinking"],
    search: ["deep research", "深度研究", "search google", "在 google 上搜索", "在 google 上搜尋", "web search", "联网搜索", "聯網搜尋", "research"],
    image: [
      "create image",
      "create images",
      "generate image",
      "image generation",
      "制作图片",
      "生成图片",
      "创建图片",
      "图片生成",
      "生成图像",
      "制作图像",
      "创建图像",
      "製作圖片",
      "建立圖片",
      "生成圖片",
      "圖片生成",
      "imagen",
    ],
  };
  const overlayOnlyPatterns: Record<"deepThink" | "search" | "image", string[]> = {
    deepThink: [],
    search: [],
    image: ["nano banana"],
  };
  const keywords = JSON.stringify(patterns[mode]);
  const overlayKeywords = JSON.stringify(overlayOnlyPatterns[mode]);
  const isDeepThink = mode === "deepThink";
  const isImage = mode === "image";
  return `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const keywords = ${keywords};
    const overlayKeywords = ${overlayKeywords};
    const isImageMode = ${isImage};
    const isOnImageRoute = () => typeof location !== 'undefined' && /^\\/image(?:\\/|$)/i.test(location.pathname || '');
    const isDeselectButton = (el) => {
      const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.innerText || '')).trim();
      return /deselect|取消选择|取消選取/i.test(label)
        || Boolean(el.classList && el.classList.contains('toolbox-drawer-item-deselect-button'));
    };
    const hasImageDeselectChip = () => {
      if (document.querySelector(
        'input-area-v2 button[aria-label*="Deselect Image" i], input-area-v2 button[aria-label*="Deselect Create image" i]'
      )) {
        return true;
      }
      const chips = Array.from(document.querySelectorAll('input-area-v2 button, input-area-v2 [role="button"]'));
      return chips.some((el) => {
        const label = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.innerText || '')).trim();
        return /deselect.*?(?:image|create\\s*image|imagen|nano\\s*banana)|(?:取消选择|取消選取).*?(?:图片|圖片|图像|圖像)/i.test(label);
      });
    };
    if (isImageMode && (isOnImageRoute() || hasImageDeselectChip())) {
      return { found: true, active: true };
    }
    const isActive = (el) =>
      el.getAttribute('aria-pressed') === 'true'
      || el.getAttribute('aria-checked') === 'true'
      || el.getAttribute('data-selected') === 'true'
      || el.classList.contains('selected')
      || el.classList.contains('active');
    const inSidebar = (el) => Boolean(el.closest && el.closest('bard-sidenav, side-navigation-content, [data-test-id="side-nav"]'));
    const inConversation = (el) => Boolean(el.closest && el.closest('model-response, message-content, [data-test-id="model-response"], response-container, user-query'));
    const inOverlayOrInput = (el) => Boolean(el.closest && el.closest('.cdk-overlay-container, input-area-v2'));
    const findMatch = (root, allowOverlayKeywords = false) => {
      const candidates = Array.from(root.querySelectorAll('button, [role="button"], [role="switch"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="menuitem"], [role="option"], gem-menu-item'));
      return candidates.find((el) => {
        if (inSidebar(el) || inConversation(el) || isDeselectButton(el)) return false;
        const text = ((el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('data-test-id') || '') + ' ' + (el.innerText || '')).toLowerCase();
        if (keywords.some((kw) => text.includes(kw))) return true;
        if (allowOverlayKeywords && overlayKeywords.length > 0 && (root !== document || inOverlayOrInput(el))) {
          return overlayKeywords.some((kw) => text.includes(kw));
        }
        return false;
      });
    };
    const waitForMatch = async (getRoot, maxAttempts = 4, stepMs = 200) => {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const found = findMatch(getRoot(), true);
        if (found) return found;
        if (attempt + 1 < maxAttempts) await wait(stepMs);
      }
      return undefined;
    };
    const findTriggers = () => {
      if (${isDeepThink}) {
        return Array.from(document.querySelectorAll('[data-test-id="bard-mode-menu-button"], button[aria-label*="mode picker" i], button[aria-label*="模式选择器" i], button[aria-label*="模式選擇器" i], button.input-area-switch'))
          .filter((b) => !inSidebar(b));
      }
      const matched = new Set();
      for (const b of Array.from(document.querySelectorAll('button'))) {
        if (inSidebar(b)) continue;
        const label = ((b.getAttribute('aria-label') || '') + ' ' + (b.getAttribute('data-test-id') || '') + ' ' + (b.innerText || '')).trim();
        if (/upload\\s*&\\s*tools|上传和工具|上傳和工具|toolbox|open\\s*tools|打开工具|開啟工具|工具箱|^tools$|^工具$/i.test(label)
          || b.classList.contains('toolbox-drawer-button')) {
          matched.add(b);
        }
      }
      for (const b of Array.from(document.querySelectorAll('input-area-v2 gem-icon-button.menu-button button, input-area-v2 gem-icon-button.gem-menu-button button'))) {
        if (!inSidebar(b)) matched.add(b);
      }
      return Array.from(matched);
    };
    const waitForTriggers = async (maxAttempts = 8, stepMs = 300) => {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const list = findTriggers();
        if (list.length > 0) return list;
        if (attempt + 1 < maxAttempts) await wait(stepMs);
      }
      return [];
    };
    const closeBackdrop = () => {
      const bd = document.querySelector('.cdk-overlay-backdrop');
      if (bd && typeof bd.click === 'function') bd.click();
    };

    let match = findMatch(document);
    let openedMenu = false;
    if (!match) {
      const triggers = await waitForTriggers(8, 300);
      for (const trigger of triggers) {
        if (!trigger || typeof trigger.click !== 'function') continue;
        trigger.click();
        openedMenu = true;
        await wait(250);
        const getSearchRoot = () => (${isDeepThink} ? document : (document.querySelector('.cdk-overlay-container') || document));
        match = await waitForMatch(getSearchRoot, 4, 200);
        if (!match) {
          const overlay = document.querySelector('.cdk-overlay-container');
          const overlayHasItems = Boolean(overlay && overlay.querySelector('gem-menu-item, [role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [role="option"], button'));
          if (!overlayHasItems) {
            await wait(300);
            trigger.click();
            await wait(250);
            match = await waitForMatch(getSearchRoot, 4, 200);
          }
        }
        if (!match && !${isDeepThink}) {
          const searchRoot = getSearchRoot();
          const more = Array.from(searchRoot.querySelectorAll('gem-menu-item, [role="menuitem"], button')).find((el) => /more tools|更多工具/i.test(el.innerText || ''));
          if (more && typeof more.click === 'function') {
            more.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
            more.click();
            await wait(250);
            match = await waitForMatch(getSearchRoot, 4, 200);
          }
        }
        if (match) break;
        closeBackdrop();
        await wait(150);
        openedMenu = false;
      }
    }

    if (!match) {
      if (openedMenu) closeBackdrop();
      return { found: false, active: false };
    }
    const wasActive = isActive(match);
    if (!wasActive && typeof match.click === 'function') {
      match.click();
      await wait(300);
    }
    const stillInDom = document.contains(match);
    const activeNow = stillInDom ? isActive(match) : true;
    const role = (match.getAttribute('role') || '').toLowerCase();
    const chipActive = Boolean(document.querySelector('input-area-v2 .toolbox-drawer-item-deselect-button, input-area-v2 [aria-label*="Deselect" i], input-area-v2 [aria-label*="取消选择" i], input-area-v2 [aria-label*="取消選取" i], input-area-v2 .selected-tool-chip, input-area-v2 button[aria-pressed="true"]'));
    const routeActive = isImageMode && isOnImageRoute();
    if (openedMenu && !routeActive) closeBackdrop();
    return {
      found: true,
      active: activeNow || chipActive || routeActive || (openedMenu && (role === 'menuitemcheckbox' || role === 'menuitemradio' || role === 'menuitem' || role === 'option')),
    };
  })()`;
}

export interface SubmitScriptOptions {
  hasAttachments?: boolean;
  fillEditor?: boolean;
  maxWaitAttempts?: number;
  waitStepMs?: number;
  preferButton?: boolean;
}

export function buildSubmitScript(prompt: string, options: SubmitScriptOptions = {}): string {
  const serialized = JSON.stringify(prompt);
  const fillEditor = options.fillEditor !== false;
  const maxAttempts = options.maxWaitAttempts ?? (options.hasAttachments ? 100 : 20);
  const waitStepMs = options.waitStepMs ?? (options.hasAttachments ? 200 : 150);
  const preferButton = Boolean(options.preferButton);
  return `(async () => {
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const prompt = ${serialized};
    const fillEditor = ${fillEditor};
    const maxAttempts = ${maxAttempts};
    const waitStepMs = ${waitStepMs};
    const preferButton = ${preferButton};
    const editor = document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea');
    if (!editor) return { ok: false, reason: "composer_missing" };
    if (fillEditor) {
      editor.focus();
      if (editor.tagName === "TEXTAREA" || editor.tagName === "INPUT") {
        editor.value = prompt;
        editor.dispatchEvent(new Event("input", { bubbles: true }));
      } else {
        let inserted = false;
        try {
          if (typeof document.execCommand === "function") {
            document.execCommand("selectAll", false);
            inserted = document.execCommand("insertText", false, prompt);
          }
        } catch {}
        if (!inserted || !(editor.innerText || editor.textContent || "").trim()) {
          editor.textContent = prompt;
          editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: prompt, inputType: "insertText" }));
        } else {
          editor.dispatchEvent(new Event("input", { bubbles: true }));
        }
      }
    }
    const isVisibleIndicator = (el) => {
      if (!el) return false;
      if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") return false;
      if (typeof getComputedStyle === "function") {
        try {
          const cs = getComputedStyle(el);
          if (cs && (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0")) return false;
        } catch {}
      }
      return true;
    };
    const hasVisibleIndicator = (root, sel) => {
      if (!root) return false;
      if (typeof root.querySelectorAll === "function") {
        for (const el of root.querySelectorAll(sel)) {
          if (isVisibleIndicator(el)) return true;
        }
        return false;
      }
      if (typeof root.querySelector === "function") {
        return isVisibleIndicator(root.querySelector(sel));
      }
      return false;
    };
    const isUploading = () => {
      const composer = document.querySelector('input-area-v2, input-container, .input-area-container, .text-input-field, form');
      return Boolean(
        hasVisibleIndicator(composer, 'mat-progress-spinner, mat-progress-bar, [role="progressbar"], [aria-busy="true"], .uploading, .upload-progress')
        || hasVisibleIndicator(document, 'uploader-file-preview [role="progressbar"], uploader-file-preview mat-progress-spinner, uploader-file-preview mat-progress-bar')
      );
    };
    let sawSendControl = false;
    let lastUploading = false;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await wait(waitStepMs);
      lastUploading = isUploading();
      const sendHost = document.querySelector('gem-icon-button.send-button');
      const sendBtn = document.querySelector('button[aria-label*="Send" i], button[aria-label*="发送" i], button.send-button');
      if (sendHost || sendBtn) sawSendControl = true;
      if (lastUploading) continue;
      const btnDisabled = Boolean(sendBtn && (sendBtn.disabled || sendBtn.hasAttribute("disabled") || sendBtn.getAttribute("aria-disabled") === "true"));
      const btnReady = Boolean(sendBtn && !btnDisabled && typeof sendBtn.click === "function");
      const hostReady = Boolean(sendHost && !btnDisabled && !sendHost.hasAttribute("disabled") && sendHost.getAttribute("aria-disabled") !== "true" && typeof sendHost.click === "function");
      if (preferButton) {
        if (btnReady) {
          sendBtn.click();
          return { ok: true, method: "button" };
        }
        if (hostReady) {
          sendHost.click();
          return { ok: true, method: "gem-host" };
        }
      } else {
        if (hostReady) {
          sendHost.click();
          return { ok: true, method: "gem-host" };
        }
        if (btnReady) {
          sendBtn.click();
          return { ok: true, method: "button" };
        }
      }
    }
    if (lastUploading) {
      return { ok: false, reason: "upload_in_progress" };
    }
    if (sawSendControl) {
      return { ok: false, reason: "send_button_disabled" };
    }
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, bubbles: true }));
    return { ok: true, method: "enter" };
  })()`;
}

function buildFetchImageScript(imageUrl: string): string {
  const serialized = JSON.stringify(imageUrl);
  return `(async () => {
    const targetUrl = ${serialized};
    const fetchWithCookies = async () => {
      try {
        const res = await fetch(targetUrl, { credentials: "include" });
        if (res.ok) {
          const blob = await res.blob();
          const rawType = (blob.type || res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
          const mimeType = rawType.startsWith("image/") ? rawType : "image/png";
          const buf = await blob.arrayBuffer();
          const bytes = new Uint8Array(buf);
          if (bytes.length > 0) {
            let binary = "";
            const chunkSize = 0x8000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
              binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
            }
            return { ok: true, mimeType, base64: btoa(binary) };
          }
        }
      } catch {}
      return null;
    };
    const exportFromDomCanvas = () => {
      try {
        const imgs = Array.from(document.querySelectorAll("img"));
        const match = imgs.find((img) =>
          (img.currentSrc === targetUrl || img.getAttribute("src") === targetUrl)
          && img.complete
          && img.naturalWidth > 0
          && img.naturalHeight > 0
        );
        if (match) {
          const canvas = document.createElement("canvas");
          canvas.width = match.naturalWidth;
          canvas.height = match.naturalHeight;
          const ctx = canvas.getContext("2d");
          if (ctx) {
            ctx.drawImage(match, 0, 0);
            const formats = [["image/webp", 0.9], ["image/jpeg", 0.9], ["image/png", undefined]];
            for (const [mime, quality] of formats) {
              try {
                const dataUrl = quality !== undefined ? canvas.toDataURL(mime, quality) : canvas.toDataURL(mime);
                const prefix = "data:" + mime + ";base64,";
                if (dataUrl && dataUrl.startsWith(prefix)) {
                  const base64 = dataUrl.slice(prefix.length);
                  if (base64.length > 0) {
                    return { ok: true, mimeType: mime, base64 };
                  }
                }
              } catch {}
            }
          }
        }
      } catch {}
      return null;
    };
    const fromFetch = await fetchWithCookies();
    if (fromFetch) return fromFetch;
    const fromCanvas = exportFromDomCanvas();
    if (fromCanvas) return fromCanvas;
    return { ok: false };
  })()`;
}

function modeDisplayName(mode: "deepThink" | "search" | "image"): string {
  if (mode === "deepThink") return "Deep Think";
  if (mode === "search") return "Deep Research / Search";
  return "Image Generation";
}

function parseDataImageUrl(url: string): { bytes: Uint8Array; mimeType: string } | undefined {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/i.exec(url);
  if (!match) return undefined;
  return {
    mimeType: match[1],
    bytes: Buffer.from(match[2], "base64"),
  };
}

function extractNativeUrlFromPage(url: string, remoteId?: string): string | undefined {
  const match = /^https:\/\/gemini\.google\.com\/(?:app|image)\/([A-Za-z0-9_-]+)/.exec(url);
  if (match) return `${geminiAppUrl}/${match[1]}`;
  if (remoteId && /^c_[A-Za-z0-9_-]+$/.test(remoteId)) {
    return `${geminiAppUrl}/${remoteId.slice(2)}`;
  }
  return undefined;
}

export interface CdpGeminiEngineOptions {
  pollIntervalMs?: number;
  settlePolls?: number;
  imageSettleTimeoutMs?: number;
  attachReadyTimeoutMs?: number;
  attachFallbackDelayMs?: number;
  attachSettleDelayMs?: number;
  dispatchConfirmTimeoutMs?: number;
  maxSubmitRetries?: number;
  parsePayload?: typeof parseGeminiPayload;
}

type AttachChipGroup = "container" | "removeButton" | "composerOnly" | "none";

interface AttachReadyPayload {
  chipCount?: number;
  chipGroup?: AttachChipGroup;
  chipSelector?: string;
  groupCounts?: {
    container: number;
    removeButton: number;
    composerOnly: number;
  };
  hasChip: boolean;
  uploading: boolean;
  sendReady: boolean;
}

export const attachReadyScript = `(() => {
  const composer = document.querySelector('input-area-v2, input-container, .input-area-container, .text-input-field, form');${visibleIndicatorHelpersJs}
  const uploading = Boolean(
    hasVisibleIndicator(composer, 'mat-progress-spinner, mat-progress-bar, [role="progressbar"], [aria-busy="true"], .uploading, .upload-progress')
    || hasVisibleIndicator(document, 'uploader-file-preview [role="progressbar"], uploader-file-preview mat-progress-spinner, uploader-file-preview mat-progress-bar')
  );
  const containerSelectors = [
    'uploader-file-preview',
    'file-preview',
    '.file-preview-container',
    '[data-test-id*="file-preview" i]',
    '[data-test-id*="attachment" i]',
    '[data-test-id*="uploaded" i]'
  ];
  const removeButtonSelectors = [
    'button[aria-label*="Remove file" i]',
    'button[aria-label*="Remove image" i]',
    'button[aria-label*="Remove attachment" i]',
    'button[aria-label*="移除" i]',
    'button[aria-label*="删除附件" i]',
    'button[aria-label*="删除文件" i]'
  ];
  const composerOnlySelectors = [
    'img[src^="blob:"]',
    'mat-chip'
  ];
  const collectFirst = (root, selectors) => {
    if (!root) return { count: 0, selector: "" };
    for (const sel of selectors) {
      const matched = new Set();
      if (typeof root.querySelectorAll === 'function') {
        for (const el of root.querySelectorAll(sel)) matched.add(el);
      } else if (typeof root.querySelector === 'function') {
        const el = root.querySelector(sel);
        if (el) matched.add(el);
      }
      if (matched.size > 0) return { count: matched.size, selector: sel };
    }
    return { count: 0, selector: "" };
  };
  const scope = composer || document;
  const containerRes = collectFirst(scope, containerSelectors);
  const removeRes = collectFirst(scope, removeButtonSelectors);
  const composerRes = composer ? collectFirst(composer, composerOnlySelectors) : { count: 0, selector: "" };
  let chipCount = 0;
  let chipGroup = "none";
  let chipSelector = "";
  if (containerRes.count > 0) {
    chipCount = containerRes.count;
    chipGroup = "container";
    chipSelector = containerRes.selector;
  } else if (removeRes.count > 0) {
    chipCount = removeRes.count;
    chipGroup = "removeButton";
    chipSelector = removeRes.selector;
  } else if (composerRes.count > 0) {
    chipCount = composerRes.count;
    chipGroup = "composerOnly";
    chipSelector = composerRes.selector;
  }
  const groupCounts = {
    container: containerRes.count,
    removeButton: removeRes.count,
    composerOnly: composerRes.count,
  };
  const hasChip = chipCount > 0;
  const sendHost = document.querySelector('gem-icon-button.send-button');
  const sendBtn = document.querySelector('button[aria-label*="Send" i], button[aria-label*="发送" i], button.send-button');
  const hostReady = Boolean(sendHost && !sendHost.hasAttribute('disabled') && sendHost.getAttribute('aria-disabled') !== 'true');
  const btnReady = Boolean(sendBtn && !sendBtn.hasAttribute('disabled') && sendBtn.getAttribute('aria-disabled') !== 'true');
  const sendReady = (!sendHost && !sendBtn) ? true : (hostReady || btnReady);
  return { chipCount, chipGroup, chipSelector, groupCounts, hasChip, uploading, sendReady };
})()`;

export class CdpGeminiEngine implements GeminiEngine {
  private readonly pollIntervalMs: number;
  private readonly settlePolls: number;
  private readonly imageSettleTimeoutMs: number;
  private readonly attachReadyTimeoutMs: number;
  private readonly attachFallbackDelayMs: number;
  private readonly attachSettleDelayMs: number;
  private readonly dispatchConfirmTimeoutMs: number;
  private readonly maxSubmitRetries: number;
  private readonly parsePayload: typeof parseGeminiPayload;

  constructor(options: CdpGeminiEngineOptions = {}) {
    this.pollIntervalMs = options.pollIntervalMs ?? 400;
    this.settlePolls = options.settlePolls ?? 2;
    this.imageSettleTimeoutMs = options.imageSettleTimeoutMs ?? 30_000;
    this.attachReadyTimeoutMs = options.attachReadyTimeoutMs ?? 60_000;
    this.attachFallbackDelayMs = options.attachFallbackDelayMs ?? 8_000;
    this.attachSettleDelayMs = options.attachSettleDelayMs ?? 200;
    this.dispatchConfirmTimeoutMs = options.dispatchConfirmTimeoutMs ?? (this.pollIntervalMs >= 50 ? 3_500 : 120);
    this.maxSubmitRetries = options.maxSubmitRetries ?? 2;
    this.parsePayload = options.parsePayload ?? parseGeminiPayload;
  }

  async probeLogin(tab: CdpSession, signal: AbortSignal): Promise<LoginProbeResult> {
    checkCancellation(signal);
    const hasAuthCookie = await this.hasGoogleAuthCookie(tab, signal);
    const probe = await this.evalValue<PageProbePayload>(tab, pageProbeScript, signal);

    const captcha = detectCaptchaSignal({
      url: probe?.url,
      title: probe?.title,
      bodyText: probe?.bodyText,
      html: probe?.captchaDom,
    });
    if (captcha) {
      return {
        state: "captcha",
        message: `检测到人机验证（${captcha}），请前往 AdsPower 对应窗口手动处理。`,
        url: probe?.url,
      };
    }

    const needsLogin = detectLoginSignal({
      url: probe?.url,
      title: probe?.title,
      bodyText: probe?.bodyText,
      hasSignInLink: probe?.hasSignInLink,
      hasComposer: probe?.hasComposer,
      hasAuthCookie,
    });
    if (needsLogin) {
      return {
        state: "needs_login",
        message: "需要登录 Google 账号，请前往 AdsPower 对应窗口手动处理。",
        url: probe?.url,
      };
    }

    return { state: "ready", url: probe?.url };
  }

  async sendTurn(
    tab: CdpSession,
    request: GeminiTurnRequest,
    store: LocalStore,
    signal: AbortSignal,
  ): Promise<GeminiTurnResult> {
    checkCancellation(signal);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), request.timeoutMs);
    const turnSignal = combineSignals(signal, deadline.signal);

    const rawChunks: string[] = [];
    let streamDone = false;
    let streamDispatched = false;
    let streamQuota = false;
    let streamHttpStatus: number | undefined;
    let unsubscribe = () => {};

    try {
      const observerAlreadyActive = await this.installObserver(tab, turnSignal);
      unsubscribe = tab.on("Runtime.bindingCalled", (params) => {
        const event = params as BindingEvent | undefined;
        if (event?.name !== observerBindingName || typeof event.payload !== "string") return;
        try {
          const parsed = JSON.parse(event.payload) as ObserverReport;
          if (parsed.type === "dispatch") {
            streamDispatched = true;
            return;
          }
          const isHeartbeat = Boolean(
            parsed.isProcessSession
            && (parsed.type === "status" || (parsed.type === "chunk" && (parsed.body?.length ?? 0) <= 64)),
          );
          if (parsed.status !== undefined) {
            if (parsed.status === 429) streamQuota = true;
            if (!isHeartbeat) streamHttpStatus = parsed.status;
          }
          if (parsed.type === "chunk" && typeof parsed.body === "string" && parsed.body.length > 0 && !isHeartbeat) {
            rawChunks.push(parsed.body);
          }
          if (parsed.type === "done") {
            streamDone = true;
          }
        } catch {
          // Ignore malformed binding payload
        }
      });

      // 1. Navigate to continuation thread or fresh chat (reload if observer was just attached to a pre-existing page)
      await this.ensureConversationPage(tab, request.nativeUrl, turnSignal, observerAlreadyActive === false);

      // 2. Verify login & captcha state before interacting
      const login = await this.probeLogin(tab, turnSignal);
      if (login.state === "captcha") {
        throw new GeminiProfileError("captcha", login.message ?? "需要完成人机验证，请前往 AdsPower 对应窗口手动处理。", { hasOutput: false });
      }
      if (login.state === "needs_login") {
        throw new GeminiProfileError("needs_login", login.message ?? "需要登录 Google 账号，请前往 AdsPower 对应窗口手动处理。", { hasOutput: false });
      }

      // 2b. Dismiss first-run welcome/disclaimer modals (never login or CAPTCHA)
      await this.dismissWelcomeDialogs(tab, turnSignal);

      // 3. Configure requested mode toggles (never silently ignore missing switches)
      await this.applyModeOptions(tab, request.options, turnSignal);

      // 4. Mount local attachments via CDP DOM.setFileInputFiles
      if (request.attachments && request.attachments.length > 0) {
        await this.attachFiles(tab, request.attachments, turnSignal);
      }

      // 5. Capture baseline response count, clear any pre-submit replay chunks, and submit prompt with dispatch verification
      const baseline = await this.evalValue<PollPayload>(tab, pollStateScript, turnSignal);
      const baselineCount = baseline?.responseCount ?? 0;
      const baselineNativeUrl = extractNativeUrlFromPage(baseline?.url ?? "");
      const baselineTopConversationHref = baseline?.topConversationHref ?? "";
      const hasAttachments = Boolean(request.attachments && request.attachments.length > 0);
      rawChunks.length = 0;
      streamDone = false;
      streamDispatched = false;
      streamQuota = false;
      streamHttpStatus = undefined;

      let latestPoll: PollPayload | undefined;
      let dispatched = false;
      const totalSubmitAttempts = 1 + Math.max(0, this.maxSubmitRetries);
      const dispatchStepMs = this.pollIntervalMs >= 50 ? Math.min(250, this.pollIntervalMs) : Math.max(5, this.pollIntervalMs);
      const effectiveDispatchConfirmTimeoutMs = hasAttachments && this.pollIntervalMs >= 50
        ? Math.max(this.dispatchConfirmTimeoutMs, 12_000)
        : this.dispatchConfirmTimeoutMs;
      const submitEvalTimeoutMs = hasAttachments ? 25_000 : 12_000;
      const hasNetworkDispatchSignal = (): boolean =>
        streamDispatched || rawChunks.length > 0 || streamDone || streamHttpStatus !== undefined;
      const hasNavigatedToConversation = (url: string | undefined): boolean => {
        const nextNative = extractNativeUrlFromPage(url ?? "");
        return Boolean(nextNative && nextNative !== baselineNativeUrl);
      };
      const checkAlreadyDispatched = async (allowEmptyComposer: boolean): Promise<boolean> => {
        if (hasNetworkDispatchSignal()) return true;
        const probe = await this.evalValue<PollPayload>(tab, pollStateScript, turnSignal).catch(() => undefined);
        if (probe) latestPoll = probe;
        return (
          hasNetworkDispatchSignal()
          || Boolean(probe?.isStreaming)
          || (probe !== undefined && probe.responseCount > baselineCount)
          || (allowEmptyComposer && typeof probe?.composerTextLen === "number" && probe.composerTextLen === 0)
          || hasNavigatedToConversation(probe?.url)
        );
      };

      for (let submitAttempt = 0; submitAttempt < totalSubmitAttempts; submitAttempt++) {
        checkCancellation(turnSignal);
        if (submitAttempt > 0 && (await checkAlreadyDispatched(true))) {
          dispatched = true;
          break;
        }
        const submit = await this.evalValue<{ ok: boolean; reason?: string; method?: string }>(
          tab,
          buildSubmitScript(request.prompt, {
            hasAttachments,
            fillEditor: submitAttempt === 0,
            preferButton: submitAttempt !== 1,
          }),
          turnSignal,
          true,
          submitEvalTimeoutMs,
        );
        if (!submit?.ok) {
          if (await checkAlreadyDispatched(submitAttempt > 0)) {
            dispatched = true;
            break;
          }
          if (submit?.reason === "composer_missing") {
            throw new LycheeError("protocol", "未能定位 Gemini 输入框并提交消息。");
          }
          if (submit?.reason === "upload_in_progress") {
            throw new GeminiProfileError(
              "attachment_timeout",
              "附件仍在上传中，发送按钮未就绪，已中止以避免空等超时。",
              { hasOutput: false },
            );
          }
          if (submitAttempt + 1 >= totalSubmitAttempts) {
            throw new LycheeError("protocol", "Gemini 发送按钮不可用，未能提交消息。");
          }
          continue;
        }

        const confirmStartedAt = Date.now();
        while (true) {
          if (turnSignal.aborted) {
            await this.bestEffortStop(tab);
            if (signal.aborted) throw cancelled();
            throw new LycheeError("timeout", "等待 Gemini 响应提交超时。");
          }
          if (hasNetworkDispatchSignal()) {
            dispatched = true;
            break;
          }
          const confirmPoll = await this.evalValue<PollPayload>(tab, pollStateScript, turnSignal);
          if (confirmPoll) latestPoll = confirmPoll;
          if (
            hasNetworkDispatchSignal()
            || Boolean(confirmPoll?.isStreaming)
            || (confirmPoll !== undefined && confirmPoll.responseCount > baselineCount)
            || (typeof confirmPoll?.composerTextLen === "number" && confirmPoll.composerTextLen === 0)
            || hasNavigatedToConversation(confirmPoll?.url)
          ) {
            dispatched = true;
            break;
          }
          if (Date.now() - confirmStartedAt >= effectiveDispatchConfirmTimeoutMs) {
            break;
          }
          try {
            await delay(dispatchStepMs, undefined, { signal: turnSignal });
          } catch {
            // Loop top handles abort/timeout
          }
        }
        if (dispatched) break;
      }

      if (!dispatched) {
        throw new LycheeError("protocol", "消息未能成功提交至 Gemini（未检测到请求发出或输入清空），已中止以避免空等超时。");
      }

      // 6. Wait for network stream / DOM completion
      let settled = 0;
      let lastObservedText = "";
      let imageWaitStartedAt: number | undefined;
      let lastParsedChunkCount = 0;
      let lastParsedNet: ReturnType<typeof parseGeminiPayload> | undefined;
      let recoveredSidebarThread = false;
      const waitLoopStartedAt = Date.now();

      while (true) {
        if (turnSignal.aborted) {
          await this.bestEffortStop(tab);
          if (signal.aborted) throw cancelled();
          throw new LycheeError("timeout", "等待 Gemini 回复超时。");
        }

        latestPoll = await this.evalValue<PollPayload>(tab, pollStateScript, turnSignal);
        if (rawChunks.length !== lastParsedChunkCount) {
          const combinedRaw = rawChunks.join("\n");
          lastParsedNet = combinedRaw ? this.parsePayload(combinedRaw) : undefined;
          lastParsedChunkCount = rawChunks.length;
        }
        const parsedNet = lastParsedNet;
        const domFallback = latestPoll && latestPoll.responseCount > baselineCount
          ? cleanGeminiDomText(latestPoll.domText, request.prompt)
          : "";
        const currentText = (parsedNet?.text && parsedNet.text.length >= domFallback.length)
          ? parsedNet.text
          : domFallback;
        const hasOutput = currentText.trim().length > 0;
        const hasAnyImage = (parsedNet?.images.length ?? 0) > 0 || (latestPoll?.domImages.length ?? 0) > 0;

        // Recovery for Gemini Ultra /image & /app processSession quirk where backend creates the thread
        // and updates the sidebar link while the foreground route fails to auto-navigate (even if
        // processSession emitted non-content framing chunks > 64B).
        const isOnImageRoute = /^https:\/\/gemini\.google\.com\/image(?:\/|\?|$)/.test(latestPoll?.url ?? "");
        if (
          !recoveredSidebarThread
          && !request.nativeUrl
          && !hasOutput
          && !hasAnyImage
          && latestPoll
          && !latestPoll.isStreaming
          && latestPoll.responseCount <= baselineCount
          && !extractNativeUrlFromPage(latestPoll.url)
          && (isOnImageRoute || streamDispatched)
          && Boolean(baselineTopConversationHref)
          && isValidSidebarConversationHref(latestPoll.topConversationHref)
          && latestPoll.topConversationHref !== baselineTopConversationHref
          && (Date.now() - waitLoopStartedAt >= (this.pollIntervalMs >= 50 ? 6_000 : 10))
        ) {
          recoveredSidebarThread = true;
          const recoveredUrl = `https://gemini.google.com${latestPoll.topConversationHref}`;
          await tab.send("Page.navigate", { url: recoveredUrl }, { signal: turnSignal }).catch(() => {});
          try {
            await delay(this.pollIntervalMs >= 50 ? 1_500 : 10, undefined, { signal: turnSignal });
          } catch {
            // Loop top handles abort/timeout
          }
          continue;
        }

        // Detect captcha or login redirect mid-turn
        const captcha = detectCaptchaSignal({
          url: latestPoll?.url,
          title: latestPoll?.title,
          bodyText: latestPoll?.bodyText,
          html: latestPoll?.captchaDom,
        });
        if (captcha) {
          throw new GeminiProfileError(
            "captcha",
            `检测到人机验证（${captcha}），请前往 AdsPower 对应窗口手动处理。`,
            { hasOutput },
          );
        }

        if (latestPoll && detectLoginSignal({
          url: latestPoll.url,
          title: latestPoll.title,
          bodyText: latestPoll.bodyText,
          hasSignInLink: latestPoll.hasSignInLink,
          hasComposer: latestPoll.hasComposer,
        })) {
          throw new GeminiProfileError(
            "needs_login",
            "会话已失效，需要重新登录 Google 账号，请前往 AdsPower 对应窗口手动处理。",
            { hasOutput },
          );
        }

        // Detect quota / rate limit
        const quotaSignal = streamQuota
          || Boolean(parsedNet?.quotaExceeded)
          || detectQuotaSignal({
            status: streamHttpStatus,
            text: `${parsedNet?.errorMessage ?? ""}\n${latestPoll?.quotaBanner ?? ""}`,
            errorCode: parsedNet?.errorCode,
          });
        if (quotaSignal) {
          const hint = parsedNet?.errorMessage || latestPoll?.quotaBanner || "";
          const cooldownUntil = parseCooldownUntil(hint);
          throw new GeminiProfileError(
            "cooldown",
            hint ? `Gemini 账号触发限额冷却：${hint}` : "Gemini 账号触发限额冷却，请稍后重试或切换账号。",
            { hasOutput, cooldownUntil },
          );
        }

        // Check completion
        const freshDomImages = latestPoll && latestPoll.responseCount > baselineCount ? latestPoll.domImages : [];
        const hasImages = (parsedNet?.images.length ?? 0) > 0 || freshDomImages.length > 0;
        const hasContent = hasOutput || hasImages;
        const expectsImage = Boolean(request.options?.image)
          || hasImageGenerationPlaceholder(currentText)
          || hasImageGenerationPlaceholder(parsedNet?.text ?? "");

        const notStreaming = !latestPoll?.isStreaming;
        const doneWithPayload = streamDone && (hasContent || rawChunks.length > 0);
        if (notStreaming && (doneWithPayload || hasContent)) {
          if (currentText === lastObservedText && (hasContent || doneWithPayload)) {
            settled++;
          } else {
            lastObservedText = currentText;
            settled = 1;
          }
        } else {
          lastObservedText = currentText;
          settled = 0;
        }

        const turnFinished = notStreaming && (
          Boolean(parsedNet?.complete && hasContent)
          || settled >= this.settlePolls
          || (streamDone && hasContent)
        );

        if (!notStreaming) {
          imageWaitStartedAt = undefined;
        }
        if (turnFinished) {
          if (!expectsImage || hasImages) {
            break;
          }
          if (imageWaitStartedAt === undefined) {
            imageWaitStartedAt = Date.now();
          } else if (Date.now() - imageWaitStartedAt >= this.imageSettleTimeoutMs) {
            break;
          }
        }

        try {
          await delay(this.pollIntervalMs, undefined, { signal: turnSignal });
        } catch {
          // Loop top handles cancellation/timeout & best-effort stop
        }
      }

      // 7. Merge network parsed result + DOM fallback
      if (rawChunks.length !== lastParsedChunkCount) {
        const finalRaw = rawChunks.join("\n");
        lastParsedNet = finalRaw ? this.parsePayload(finalRaw) : undefined;
        lastParsedChunkCount = rawChunks.length;
      }
      const parsed = lastParsedNet ?? {
        text: "",
        citations: [],
        images: [],
        quotaExceeded: false,
      };
      const domText = latestPoll && latestPoll.responseCount > baselineCount
        ? cleanGeminiDomText(latestPoll.domText, request.prompt)
        : "";
      const rawFinalText = parsed.text.length >= domText.length ? parsed.text : domText;
      const hadPlaceholder = hasImageGenerationPlaceholder(rawFinalText);
      const finalText = stripImagePlaceholders(rawFinalText);

      // 8. Cache generated images into ~/.paseo/plugin-data/lychee-pro/assets/
      // Prefer rendered DOM images (e.g. blob:) first; only fetch network URLs when DOM didn't cover all images.
      const finalDomImages = latestPoll && latestPoll.responseCount > baselineCount ? latestPoll.domImages : [];
      const seenImgUrls = new Set<string>();
      const savedImages: Array<StoredAsset & { alt?: string }> = [];
      for (const img of finalDomImages) {
        if (seenImgUrls.has(img.url)) continue;
        seenImgUrls.add(img.url);
        const asset = await this.cacheImage(tab, img.url, store, turnSignal);
        if (asset) savedImages.push({ ...asset, ...(img.alt && { alt: img.alt }) });
      }
      const expectedNetImages = parsed.images.length;
      if (savedImages.length < Math.max(1, expectedNetImages)) {
        for (const img of parsed.images) {
          if (seenImgUrls.has(img.url)) continue;
          seenImgUrls.add(img.url);
          const asset = await this.cacheImage(tab, img.url, store, turnSignal);
          if (asset) savedImages.push({ ...asset, ...(img.alt && { alt: img.alt }) });
        }
      }

      // 8b. If an image was expected (e.g. network yielded a CORS-blocked URL before DOM rendered blob: <img>),
      // continue bounded polling for rendered DOM images and export via canvas/fetch.
      const expectsImageFinal = Boolean(request.options?.image) || hadPlaceholder;
      const alreadyExhaustedImageWait = imageWaitStartedAt !== undefined
        && (Date.now() - imageWaitStartedAt >= this.imageSettleTimeoutMs);
      if (savedImages.length === 0 && expectsImageFinal && !alreadyExhaustedImageWait && !turnSignal.aborted) {
        let domWaitStart: number | undefined;
        while (!turnSignal.aborted) {
          const poll = await this.evalValue<PollPayload>(tab, pollStateScript, turnSignal).catch(() => undefined);
          if (poll) latestPoll = poll;
          if (poll && poll.responseCount > baselineCount && poll.domImages.length > 0) {
            for (const img of poll.domImages) {
              const asset = await this.cacheImage(tab, img.url, store, turnSignal);
              if (asset) savedImages.push({ ...asset, ...(img.alt && { alt: img.alt }) });
            }
            if (savedImages.length > 0) break;
          }
          if (poll?.isStreaming) {
            domWaitStart = undefined;
          } else if (domWaitStart === undefined) {
            domWaitStart = Date.now();
          } else if (Date.now() - domWaitStart >= this.imageSettleTimeoutMs) {
            break;
          }
          try {
            await delay(this.pollIntervalMs, undefined, { signal: turnSignal });
          } catch {
            break;
          }
        }
      }
      if (turnSignal.aborted) {
        await this.bestEffortStop(tab);
        if (signal.aborted) throw cancelled();
        throw new LycheeError("timeout", "等待 Gemini 图片渲染超时。");
      }

      if (!finalText && savedImages.length === 0) {
        if (parsed.errorMessage) {
          throw new LycheeError("protocol", `Gemini 返回错误：${parsed.errorMessage}`);
        }
        if (hadPlaceholder) {
          throw new LycheeError("protocol", "Gemini 返回了生图占位引用，但未能在超时前获取到渲染后的图片。");
        }
        throw new LycheeError("protocol", "Gemini 未返回可解析的正文或图片内容。");
      }

      let nativeUrl = extractNativeUrlFromPage(latestPoll?.url ?? "", parsed.conversationRemoteId) ?? request.nativeUrl;
      if (!nativeUrl) {
        nativeUrl = await this.resolveNativeUrl(tab, parsed.conversationRemoteId, turnSignal);
      }
      return {
        text: finalText,
        ...(parsed.thinking && { thinking: parsed.thinking }),
        citations: parsed.citations,
        images: savedImages,
        ...(nativeUrl && { nativeUrl }),
        ...(parsed.conversationRemoteId && { conversationRemoteId: parsed.conversationRemoteId }),
        ...(parsed.model && { model: parsed.model }),
      };
    } catch (err) {
      if (deadline.signal.aborted && !signal.aborted) {
        if (err instanceof LycheeError && err.kind === "timeout") {
          throw err;
        }
        await this.bestEffortStop(tab);
        throw new LycheeError("timeout", "Gemini 请求超时，请稍后重试或适当调大超时时间。");
      }
      throw err;
    } finally {
      clearTimeout(timer);
      unsubscribe();
    }
  }

  private async hasGoogleAuthCookie(tab: CdpSession, signal: AbortSignal): Promise<boolean> {
    // Only inspect cookie names for presence; never read, log, or persist cookie values.
    const reply = await tab.send<{ cookies?: CdpCookie[] }>(
      "Network.getCookies",
      { urls: ["https://gemini.google.com/", "https://accounts.google.com/"] },
      { signal },
    );
    const cookies = Array.isArray(reply?.cookies) ? reply.cookies : [];
    return cookies.some((cookie) => typeof cookie?.name === "string" && authCookieNames.has(cookie.name));
  }

  private async installObserver(tab: CdpSession, signal: AbortSignal): Promise<boolean | undefined> {
    await tab.send("Runtime.enable", {}, { signal });
    await tab.send("Page.enable", {}, { signal });
    await tab.send("Runtime.addBinding", { name: observerBindingName }, { signal });
    await tab.send("Page.addScriptToEvaluateOnNewDocument", { source: observerInstallScript }, { signal });
    return this.evalValue<boolean>(tab, observerInstallScript, signal);
  }

  private async ensureConversationPage(
    tab: CdpSession,
    nativeUrl: string | undefined,
    signal: AbortSignal,
    forceReload = false,
  ): Promise<void> {
    const current = await this.evalValue<{ url?: string; hasStaleAttachments?: boolean }>(
      tab,
      `({ url: location.href, hasStaleAttachments: (() => {${visibleIndicatorHelpersJs} return Boolean(document.querySelector('uploader-file-preview, file-preview') || hasVisibleIndicator(document, 'input-area-v2 [role="progressbar"], input-area-v2 mat-progress-spinner, input-area-v2 mat-progress-bar')); })() })`,
      signal,
    );
    const currentUrl = current?.url ?? "";
    const targetUrl = nativeUrl ?? geminiAppUrl;

    const hadStaleAttachments = !nativeUrl && Boolean(current?.hasStaleAttachments);
    const needsNavigation = forceReload || (nativeUrl
      ? !currentUrl.startsWith(nativeUrl)
      : (!/^https:\/\/gemini\.google\.com\/app\/?(\?.*)?$/.test(currentUrl) || hadStaleAttachments));

    if (needsNavigation) {
      await tab.send("Page.navigate", { url: targetUrl }, { signal });
      const waitStep = Math.min(350, Math.max(5, this.pollIntervalMs));
      const maxSteps = this.pollIntervalMs >= 50 ? 45 : 3;
      for (let step = 0; step < maxSteps; step++) {
        checkCancellation(signal);
        try {
          await delay(waitStep, undefined, { signal });
        } catch {
          throw cancelled();
        }
        const probe = await this.evalValue<PageProbePayload>(tab, pageProbeScript, signal).catch(() => undefined);
        const onTargetUrl = probe?.url
          ? (nativeUrl
              ? probe.url.startsWith(nativeUrl)
              : /^https:\/\/gemini\.google\.com\/app\/?(\?.*)?$/.test(probe.url))
          : false;
        const staleCleared = !hadStaleAttachments || !probe?.hasStaleAttachments;
        if (probe && ((onTargetUrl && probe.hasComposer && staleCleared) || probe.hasSignInLink || Boolean(probe.captchaDom))) {
          if (onTargetUrl && probe.hasComposer && staleCleared && !probe.hasSignInLink && !probe.captchaDom && this.pollIntervalMs >= 50) {
            if (!probe.hasToolsTrigger) {
              for (let hydrateStep = 0; hydrateStep < 6; hydrateStep++) {
                try {
                  await delay(300, undefined, { signal });
                } catch {
                  throw cancelled();
                }
                const readyProbe = await this.evalValue<PageProbePayload>(tab, pageProbeScript, signal).catch(() => undefined);
                if (readyProbe?.hasToolsTrigger || readyProbe?.hasSignInLink || Boolean(readyProbe?.captchaDom)) break;
              }
            }
            try {
              await delay(300, undefined, { signal });
            } catch {
              throw cancelled();
            }
          }
          break;
        }
      }
      await this.evalValue(tab, observerInstallScript, signal).catch(() => {});
    }
  }

  private async dismissWelcomeDialogs(tab: CdpSession, signal: AbortSignal): Promise<void> {
    const stepDelay = this.pollIntervalMs >= 50 ? 500 : 0;
    for (let step = 0; step < 3; step++) {
      const dismissed = await this.evalValue<string | null>(tab, dismissWelcomeScript, signal).catch(() => null);
      if (!dismissed) break;
      if (stepDelay > 0) {
        try {
          await delay(stepDelay, undefined, { signal });
        } catch {
          throw cancelled();
        }
      }
    }
  }

  private async applyModeOptions(
    tab: CdpSession,
    options: GeminiTurnRequest["options"],
    signal: AbortSignal,
  ): Promise<void> {
    if (!options) return;
    const requested: Array<"deepThink" | "search" | "image"> = [];
    if (options.deepThink) requested.push("deepThink");
    if (options.search) requested.push("search");
    if (options.image) requested.push("image");

    const retryDelayMs = this.pollIntervalMs >= 50 ? Math.min(500, this.pollIntervalMs) : Math.max(5, this.pollIntervalMs);
    const toggleEvalTimeoutMs = 15_000;
    for (const mode of requested) {
      checkCancellation(signal);
      let outcome = await this.evalValue<{ found: boolean; active: boolean }>(tab, buildToggleScript(mode), signal, true, toggleEvalTimeoutMs);
      if (!outcome?.found) {
        try {
          await delay(retryDelayMs, undefined, { signal });
        } catch {
          throw cancelled();
        }
        outcome = await this.evalValue<{ found: boolean; active: boolean }>(tab, buildToggleScript(mode), signal, true, toggleEvalTimeoutMs);
      }
      if (!outcome?.found) {
        throw new GeminiProfileError(
          "unsupported_mode",
          `当前 Gemini 页面未找到「${modeDisplayName(mode)}」模式开关，请确认账号支持该功能。`,
          { hasOutput: false },
        );
      }
      if (!outcome.active) {
        throw new GeminiProfileError(
          "unsupported_mode",
          `未能激活 Gemini「${modeDisplayName(mode)}」模式开关，已中止以避免静默降级。`,
          { hasOutput: false },
        );
      }
      if (mode === "image" && this.pollIntervalMs >= 50) {
        // After switching to Image mode (/image route), allow router transition & uploader hydration to settle
        for (let step = 0; step < 8; step++) {
          checkCancellation(signal);
          const settledRoute = await this.evalValue<{ onImageRoute: boolean; hasImageChip: boolean; ready: boolean }>(
            tab,
            `(() => {
              const onImageRoute = /^\\/image(?:\\/|$)/.test(location.pathname || '');
              const hasImageChip = Boolean(document.querySelector('input-area-v2 button[aria-label*="Deselect" i], input-area-v2 button[aria-label*="取消选择" i], input-area-v2 button[aria-label*="取消選取" i]'));
              const ready = Boolean(
                document.querySelector('rich-textarea [contenteditable="true"], div[contenteditable="true"][role="textbox"], textarea')
                && document.querySelector('input[type="file"]')
              );
              return { onImageRoute, hasImageChip, ready };
            })()`,
            signal,
          ).catch(() => undefined);
          if (settledRoute?.ready && (settledRoute.onImageRoute || settledRoute.hasImageChip)) {
            // Give Angular's newly mounted IMAGES-FILES-UPLOADER component time to bind its change listener
            try {
              await delay(1_200, undefined, { signal });
            } catch {
              throw cancelled();
            }
            break;
          }
          try {
            await delay(300, undefined, { signal });
          } catch {
            throw cancelled();
          }
        }
      }
    }
  }

  private async attachFiles(tab: CdpSession, files: readonly string[], signal: AbortSignal): Promise<void> {
    await tab.send("DOM.enable", {}, { signal });

    interface FileInputCandidate {
      nodeId: number;
      multiple: boolean;
      accept: string;
    }

    const queryFileInputs = async (): Promise<FileInputCandidate[]> => {
      const doc = await tab.send<{ root?: { nodeId?: number } }>("DOM.getDocument", { depth: -1 }, { signal });
      const rootId = doc?.root?.nodeId;
      if (!rootId) return [];
      const all = await tab.send<{ nodeIds?: number[] }>(
        "DOM.querySelectorAll",
        { nodeId: rootId, selector: 'input[type="file"]' },
        { signal },
      ).catch(() => undefined);
      let nodeIds = Array.isArray(all?.nodeIds) ? all.nodeIds.filter((id) => typeof id === "number" && id > 0) : [];
      if (nodeIds.length === 0) {
        const single = await tab.send<{ nodeId?: number }>(
          "DOM.querySelector",
          { nodeId: rootId, selector: 'input[type="file"]' },
          { signal },
        ).catch(() => undefined);
        if (single?.nodeId) nodeIds = [single.nodeId];
      }
      const candidates: FileInputCandidate[] = [];
      for (const nodeId of nodeIds) {
        const attrReply = await tab.send<{ attributes?: string[] }>(
          "DOM.getAttributes",
          { nodeId },
          { signal },
        ).catch(() => undefined);
        const attrs = Array.isArray(attrReply?.attributes) ? attrReply.attributes : undefined;
        let multiple = true;
        let accept = "";
        if (attrs) {
          multiple = false;
          for (let i = 0; i < attrs.length; i += 2) {
            const name = attrs[i]?.toLowerCase();
            const val = attrs[i + 1] ?? "";
            if (name === "multiple") multiple = true;
            if (name === "accept") accept = val;
          }
        }
        candidates.push({ nodeId, multiple, accept });
      }
      return candidates;
    };

    const waitForFileInputs = async (maxAttempts: number, waitMs: number): Promise<FileInputCandidate[]> => {
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        checkCancellation(signal);
        const found = await queryFileInputs();
        if (found.length > 0) return found;
        if (attempt + 1 < maxAttempts && waitMs > 0) {
          try {
            await delay(waitMs, undefined, { signal });
          } catch {
            throw cancelled();
          }
        }
      }
      return [];
    };

    const hydrateAttempts = this.pollIntervalMs >= 50 ? 6 : 1;
    const hydrateStepMs = this.pollIntervalMs >= 50 ? 350 : 0;
    let candidates = await waitForFileInputs(hydrateAttempts, hydrateStepMs);
    if (candidates.length === 0) {
      await this.evalValue(
        tab,
        `(() => {
          const btn = document.querySelector('button[aria-label*="Upload & tools" i], button[aria-label*="上传和工具" i], button[aria-label*="上傳和工具" i], button[aria-label*="Upload" i], button[aria-label*="Add file" i], button[aria-label*="上传" i], button[aria-label*="添加文件" i], input-area-v2 gem-icon-button.menu-button button, input-area-v2 gem-icon-button.gem-menu-button button');
          if (btn && typeof btn.click === "function") { btn.click(); return true; }
          return false;
        })()`,
        signal,
      );
      const afterClickAttempts = this.pollIntervalMs >= 50 ? 4 : 1;
      const afterClickStepMs = this.pollIntervalMs >= 50 ? 350 : 0;
      if (afterClickStepMs > 0) {
        try {
          await delay(afterClickStepMs, undefined, { signal });
        } catch {
          throw cancelled();
        }
      }
      candidates = await waitForFileInputs(afterClickAttempts, afterClickStepMs);
    }

    if (candidates.length === 0) {
      throw new LycheeError("attachment", "未在 Gemini 页面找到文件上传控件（input[type=\"file\"]），无法挂载附件。");
    }

    checkCancellation(signal);
    const baselineState = await this.evalValue<AttachReadyPayload>(tab, attachReadyScript, signal).catch(() => undefined);
    checkCancellation(signal);
    const baselineFallbackCount =
      typeof baselineState?.chipCount === "number"
        ? baselineState.chipCount
        : (baselineState?.hasChip ? 1 : 0);

    const resolveAddedChips = (state: AttachReadyPayload | undefined): number => {
      if (!state) return 0;
      if (state.chipGroup === "none") return 0;
      if (state.chipGroup) {
        let groupBaseline = 0;
        if (baselineState?.chipGroup) {
          if (state.chipGroup === baselineState.chipGroup) {
            if (state.chipSelector && baselineState.chipSelector && state.chipSelector !== baselineState.chipSelector) {
              groupBaseline = 0;
            } else {
              groupBaseline = baselineState.groupCounts?.[state.chipGroup] ?? baselineFallbackCount;
            }
          } else {
            groupBaseline = baselineState.groupCounts?.[state.chipGroup] ?? 0;
          }
        } else {
          groupBaseline = baselineFallbackCount;
        }
        const currentCount = typeof state.chipCount === "number"
          ? state.chipCount
          : (state.hasChip ? groupBaseline + 1 : groupBaseline);
        return Math.max(0, currentCount - groupBaseline);
      }
      const currentCount = typeof state.chipCount === "number"
        ? state.chipCount
        : (state.hasChip ? baselineFallbackCount + 1 : baselineFallbackCount);
      return Math.max(0, currentCount - baselineFallbackCount);
    };

    const stepMs = this.pollIntervalMs >= 50 ? Math.min(250, this.pollIntervalMs) : Math.max(5, this.pollIntervalMs);
    const fallbackMs = this.pollIntervalMs >= 50 ? this.attachFallbackDelayMs : Math.min(40, this.attachFallbackDelayMs);
    const settleMs = this.pollIntervalMs >= 50 ? this.attachSettleDelayMs : 0;

    const waitForTargetChips = async (
      targetAddedChips: number,
      allowEarlyFallback: boolean,
      budgetStartedAt: number,
      throwOnTimeoutWhenUnmatched: boolean,
    ): Promise<{ matched: boolean; uploading: boolean; addedChips: number }> => {
      const stepStartedAt = Date.now();
      while (true) {
        checkCancellation(signal);
        const state = await this.evalValue<AttachReadyPayload>(tab, attachReadyScript, signal).catch(() => undefined);
        checkCancellation(signal);
        const addedChips = resolveAddedChips(state);
        const hasExpectedChips = addedChips >= targetAddedChips;
        if (hasExpectedChips && !state?.uploading) {
          if (settleMs > 0) {
            try {
              await delay(settleMs, undefined, { signal });
            } catch {
              throw cancelled();
            }
          }
          return { matched: true, uploading: false, addedChips };
        }
        const totalElapsed = Date.now() - budgetStartedAt;
        if (totalElapsed >= this.attachReadyTimeoutMs) {
          if (state?.uploading || targetAddedChips > 1 || addedChips > 0 || throwOnTimeoutWhenUnmatched) {
            throw new GeminiProfileError(
              "attachment_timeout",
              "附件上传超时，请减少单次附件体积或稍后重试。",
              { hasOutput: false },
            );
          }
          return { matched: false, uploading: false, addedChips };
        }
        const stepElapsed = Date.now() - stepStartedAt;
        if (allowEarlyFallback && !state?.uploading && addedChips <= 0 && stepElapsed >= fallbackMs) {
          return { matched: false, uploading: false, addedChips };
        }
        try {
          await delay(stepMs, undefined, { signal });
        } catch {
          throw cancelled();
        }
      }
    };

    const mountOnCandidate = async (
      candidate: FileInputCandidate,
      candidateIndex: number,
      preferImageAccept: boolean,
      canFallbackToAlternate: boolean,
    ): Promise<{ matched: boolean; uploading: boolean; addedChips: number }> => {
      const budgetStartedAt = Date.now();
      if (files.length > 1) {
        // Always mount multiple files sequentially (one file per setFileInputFiles call).
        // Gemini's web uploader (/image & /app) drops previews or delays chip rendering >7s
        // under concurrent multi-file HD uploads, causing fallback races and 60s spinner stalls.
        let lastOutcome = { matched: false, uploading: false, addedChips: 0 };
        let currentNodeId = candidate.nodeId;
        for (let i = 0; i < files.length; i++) {
          checkCancellation(signal);
          if (i > 0) {
            const refreshed = await queryFileInputs().catch(() => [] as FileInputCandidate[]);
            const freshMatch = preferImageAccept
              ? (refreshed.find((c, idx) => idx > 0 && /image\//i.test(c.accept))
                ?? refreshed.find((c) => /image\//i.test(c.accept)))
              : (refreshed[candidateIndex] ?? refreshed[0]);
            if (freshMatch) {
              currentNodeId = freshMatch.nodeId;
            }
          }
          await tab.send("DOM.setFileInputFiles", { nodeId: currentNodeId, files: [files[i]!] }, { signal });
          await this.evalValue(tab, `document.querySelector('.cdk-overlay-backdrop')?.click()`, signal).catch(() => {});
          checkCancellation(signal);
          const allowEarlyFallback = canFallbackToAlternate && i === 0;
          lastOutcome = await waitForTargetChips(i + 1, allowEarlyFallback, budgetStartedAt, !allowEarlyFallback);
          if (allowEarlyFallback && !lastOutcome.matched && !lastOutcome.uploading && lastOutcome.addedChips <= 0) {
            return lastOutcome;
          }
        }
        return lastOutcome;
      }

      checkCancellation(signal);
      await tab.send("DOM.setFileInputFiles", { nodeId: candidate.nodeId, files: [...files] }, { signal });
      await this.evalValue(tab, `document.querySelector('.cdk-overlay-backdrop')?.click()`, signal).catch(() => {});
      checkCancellation(signal);
      return waitForTargetChips(files.length, canFallbackToAlternate, budgetStartedAt, false);
    };

    const primary = candidates[0]!;
    const allImages = files.every((filePath) => /\.(?:jpe?g|png|webp|gif|bmp|avif)$/i.test(filePath));
    const hasAlternateImageInput = allImages && candidates.some((c, idx) => idx > 0 && /image\//i.test(c.accept));

    const outcome = await mountOnCandidate(primary, 0, false, hasAlternateImageInput);
    if (!outcome.matched && !outcome.uploading && outcome.addedChips <= 0 && hasAlternateImageInput) {
      // Re-query file inputs to avoid stale nodeId before retrying once on dedicated image/* input
      checkCancellation(signal);
      const refreshed = await queryFileInputs().catch(() => [] as FileInputCandidate[]);
      const freshAlternateIndex = refreshed.findIndex((c, idx) => idx > 0 && /image\//i.test(c.accept));
      const freshAlternate = (freshAlternateIndex >= 0 ? refreshed[freshAlternateIndex] : undefined)
        ?? refreshed.find((c) => c.nodeId !== primary.nodeId && /image\//i.test(c.accept))
        ?? candidates.find((c, idx) => idx > 0 && /image\//i.test(c.accept));
      if (freshAlternate) {
        const altIndex = freshAlternateIndex >= 0 ? freshAlternateIndex : 1;
        await mountOnCandidate(freshAlternate, altIndex, true, false);
      }
    }
  }

  private async cacheImage(
    tab: CdpSession,
    imageUrl: string,
    store: LocalStore,
    signal: AbortSignal,
  ): Promise<StoredAsset | undefined> {
    const inline = parseDataImageUrl(imageUrl);
    if (inline) {
      return store.saveAsset(inline.bytes, inline.mimeType);
    }
    const fetched = await this.evalValue<{ ok: boolean; mimeType?: string; base64?: string }>(
      tab,
      buildFetchImageScript(imageUrl),
      signal,
      true,
    );
    if (!fetched?.ok || !fetched.base64) return undefined;
    const bytes = Buffer.from(fetched.base64, "base64");
    if (bytes.byteLength === 0) return undefined;
    return store.saveAsset(bytes, fetched.mimeType);
  }

  private async resolveNativeUrl(
    tab: CdpSession,
    remoteId: string | undefined,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const attempts = this.pollIntervalMs >= 50 ? 5 : 2;
    const waitMs = Math.min(400, Math.max(5, this.pollIntervalMs));
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (signal.aborted) break;
      const current = await this.evalValue<{ url?: string }>(tab, "({ url: location.href })", signal).catch(() => undefined);
      const found = extractNativeUrlFromPage(current?.url ?? "", remoteId);
      if (found) return found;
      if (attempt + 1 < attempts) {
        try {
          await delay(waitMs, undefined, { signal });
        } catch {
          break;
        }
      }
    }
    return undefined;
  }

  private async bestEffortStop(tab: CdpSession): Promise<void> {
    if (!tab.isOpen) return;
    const stopController = new AbortController();
    const stopTimer = setTimeout(() => stopController.abort(), 1_500);
    try {
      await tab.send(
        "Runtime.evaluate",
        { expression: stopGenerationScript, returnByValue: true },
        { signal: stopController.signal, timeoutMs: 1_500 },
      );
    } catch {
      // Best-effort cancellation only
    } finally {
      clearTimeout(stopTimer);
    }
  }

  private async evalValue<T>(
    tab: CdpSession,
    expression: string,
    signal: AbortSignal,
    awaitPromise = false,
    timeoutMs?: number,
  ): Promise<T | undefined> {
    const reply = await tab.send<EvaluateResult<T>>(
      "Runtime.evaluate",
      { expression, returnByValue: true, ...(awaitPromise && { awaitPromise: true }) },
      timeoutMs !== undefined ? { signal, timeoutMs } : { signal },
    );
    return reply?.result?.value;
  }
}
