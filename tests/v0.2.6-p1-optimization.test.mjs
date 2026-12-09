import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";
import contribute from "../index.server.ts";
import { hasResettableAccountStates } from "../client/poolStatusModel.ts";
import { AdsPowerApi } from "../server/adspower/api.ts";
import { attachReadyScript, CdpGeminiEngine, GeminiProfileError } from "../server/adspower/geminiEngine.ts";
import { parseGeminiPayload } from "../server/adspower/geminiParser.ts";
import { AdsPowerBackend } from "../server/adspower/pool.ts";
import { LocalStore } from "../server/adspower/store.ts";
import { TabPool } from "../server/adspower/tabPool.ts";
import { settingsSchema } from "../shared/settings.ts";
import { poolStatusRpc } from "../shared/status.ts";
import { MockSocket } from "./mock-cdp.mjs";
import { mockHttp, reply } from "./mock-http.mjs";

function makeTempDir(t) {
  return mkdtemp(join(tmpdir(), "lychee-v026-")).then((dir) => {
    t.after(() => rm(dir, { recursive: true, force: true }));
    return dir;
  });
}

test("round-robin distributes new conversations across ready profiles while preserving threadOwner stickiness", async (t) => {
  const dataDir = await makeTempDir(t);
  const store = new LocalStore(dataDir);
  const activeMap = new Map([
    ["p1", { debugPort: 9221 }],
    ["p2", { debugPort: 9222 }],
    ["p3", { debugPort: 9223 }],
  ]);
  const api = {
    assertAllowed() {},
    async activeProfiles() {
      return activeMap;
    },
    async healthAndActiveProfiles() {
      return { health: { ok: true, mode: "adspower-cdp" }, active: activeMap };
    },
  };
  const usedProfiles = [];
  const passedEndpoints = [];
  const tabPool = {
    async withTab(profileId, run, signal, options) {
      usedProfiles.push(profileId);
      passedEndpoints.push(options?.resolvedEndpoint);
      return run({ profileId }, signal ?? new AbortController().signal);
    },
    dispose() {},
  };
  const engine = {
    async sendTurn(tab, req) {
      return {
        text: `reply from ${tab.profileId} to ${req.prompt}`,
        citations: [],
        images: [],
        nativeUrl: `https://gemini.google.com/app/${tab.profileId}_thread`,
      };
    },
  };

  const backend = new AdsPowerBackend({
    api,
    tabPool,
    store,
    profileIds: ["p1", "p2", "p3"],
    engine,
  });

  const m1 = await backend.send({ text: "q1", timeoutMs: 10_000 });
  const m2 = await backend.send({ text: "q2", timeoutMs: 10_000 });
  const m3 = await backend.send({ text: "q3", timeoutMs: 10_000 });
  const m4 = await backend.send({ text: "q4", timeoutMs: 10_000 });

  assert.deepEqual(usedProfiles, ["p1", "p2", "p3", "p1"]);
  assert.deepEqual(passedEndpoints, [
    { debugPort: 9221 },
    { debugPort: 9222 },
    { debugPort: 9223 },
    { debugPort: 9221 },
  ]);

  // Multi-turn continuation on m2 (owned by p2) stays sticky to p2 even though cursor is now at p2/p3
  const m2Follow = await backend.send({
    text: "follow-up",
    conversationId: m2.conversationId,
    timeoutMs: 10_000,
  });
  assert.equal(m2Follow.accountId, "p2");
  assert.equal(m1.accountId, "p1");
  assert.equal(m3.accountId, "p3");
  assert.equal(m4.accountId, "p1");
});

test("needs_login auto-recovers after recovery window and supports 0-token manual reset via poolStatusRpc", async (t) => {
  const dataDir = await makeTempDir(t);
  const store = new LocalStore(dataDir);
  let clock = 1_000_000;
  const activeMap = new Map([
    ["p1", { debugPort: 9221 }],
    ["p2", { debugPort: 9222 }],
  ]);
  const api = {
    assertAllowed() {},
    async activeProfiles() {
      return activeMap;
    },
    async healthAndActiveProfiles() {
      return { health: { ok: true, mode: "adspower-cdp" }, active: activeMap };
    },
  };
  let failP1 = true;
  const tabPool = {
    async withTab(profileId, run, signal) {
      return run({ profileId }, signal ?? new AbortController().signal);
    },
    dispose() {},
  };
  const engine = {
    async sendTurn(tab) {
      if (tab.profileId === "p1" && failP1) {
        throw new GeminiProfileError("needs_login", "login required", { hasOutput: false });
      }
      return { text: `ok:${tab.profileId}`, citations: [], images: [] };
    },
  };

  const backend = new AdsPowerBackend({
    api,
    tabPool,
    store,
    profileIds: ["p1", "p2"],
    engine,
    now: () => clock,
    needsLoginRecoveryMs: 10 * 60_000,
  });

  // First send hits p1 -> needs_login -> fails over to p2
  const first = await backend.send({ text: "hello", timeoutMs: 10_000 });
  assert.equal(first.accountId, "p2");

  const snapWhileBlocked = await backend.poolSnapshot();
  assert.equal(snapWhileBlocked.accounts.find((a) => a.id === "p1")?.status, "needs_login");
  assert.equal(
    hasResettableAccountStates({ state: "online", mode: "adspower-cdp", health: { ok: true }, accounts: snapWhileBlocked.accounts }),
    true,
  );
  assert.equal(
    hasResettableAccountStates({ state: "online", mode: "lychee-http", health: { ok: true }, accounts: snapWhileBlocked.accounts }),
    false,
  );
  assert.equal(
    hasResettableAccountStates({ state: "online", health: { ok: true }, accounts: snapWhileBlocked.accounts }),
    false,
  );
  assert.equal(
    hasResettableAccountStates({ state: "online", health: { ok: true }, accounts: snapWhileBlocked.accounts }, "adspower-cdp"),
    true,
  );
  assert.equal(
    hasResettableAccountStates({ state: "online", health: { ok: true }, accounts: snapWhileBlocked.accounts }, "lychee-http"),
    false,
  );

  // Manual 0-token reset clears needs_login immediately without advancing clock
  backend.resetAccountStates();
  const snapAfterReset = await backend.poolSnapshot();
  assert.equal(snapAfterReset.accounts.find((a) => a.id === "p1")?.status, "ready");
  assert.equal(
    hasResettableAccountStates({ state: "online", mode: "adspower-cdp", health: { ok: true }, accounts: snapAfterReset.accounts }),
    false,
  );

  // Trigger needs_login again on p1 and test 10m auto-recovery
  await backend.send({ text: "trigger again", accountId: "p1", strict: false, timeoutMs: 10_000 });
  assert.equal((await backend.poolSnapshot()).accounts.find((a) => a.id === "p1")?.status, "needs_login");

  // 9 minutes later: still needs_login
  clock += 9 * 60_000;
  assert.equal((await backend.poolSnapshot()).accounts.find((a) => a.id === "p1")?.status, "needs_login");

  // 10+ minutes later: auto-recovered and eligible to probe again
  clock += 2 * 60_000;
  failP1 = false;
  const recoveredSnap = await backend.poolSnapshot();
  assert.equal(recoveredSnap.accounts.find((a) => a.id === "p1")?.status, "ready");
  const recoveredSend = await backend.send({ text: "after recovery", accountId: "p1", timeoutMs: 10_000 });
  assert.equal(recoveredSend.accountId, "p1");
});

test("poolStatusRpc({ resetStates: true }) clears runtime states over RPC without starting browsers", async (t) => {
  const seenUrls = [];
  const adspowerBaseUrl = await mockHttp(t, (req, res) => {
    seenUrls.push(req.url ?? "");
    return reply(res, { code: 0, data: { list: [{ user_id: "p1", debug_port: 9222 }] } });
  });
  const state = {
    status: "ready",
    values: settingsSchema.parse({ backendMode: "adspower-cdp", adspowerBaseUrl, adspowerProfileIds: "p1" }),
  };
  const handlers = new Map();
  const dispose = contribute({
    registerSettings: () => ({ read: async () => state }),
    addHook: () => () => {},
    handle(contract, cb) {
      handlers.set(contract, cb);
    },
  });
  t.after(() => dispose?.());

  const result = poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({ resetStates: true }));
  assert.equal(result.state, "online");
  assert.equal(result.accounts[0]?.status, "ready");
  assert.deepEqual(seenUrls, ["/api/v1/browser/local-active"]);
});

test("AdsPowerApi short TTL caches local-active, bypasses on forceRefresh, and invalidates on startProfile", async (t) => {
  let localActiveHits = 0;
  let clock = 10_000;
  const baseUrl = await mockHttp(t, (req, res) => {
    if (req.url === "/api/v1/browser/local-active") {
      localActiveHits += 1;
      return reply(res, {
        code: 0,
        data: { list: [{ user_id: "p1", debug_port: 9222 }] },
      });
    }
    if (req.url?.startsWith("/api/v1/browser/start")) {
      return reply(res, {
        code: 0,
        data: { user_id: "p2", debug_port: 9223 },
      });
    }
    return reply(res, { code: 0, data: { list: [] } });
  });

  const api = new AdsPowerApi({
    baseUrl,
    profileIds: ["p1", "p2"],
    activeListCacheTtlMs: 2_500,
    now: () => clock,
  });

  // 1st call populates cache
  await api.activeProfiles();
  assert.equal(localActiveHits, 1);

  // 2nd call within TTL hits cache (0 extra HTTP)
  clock += 1_000;
  await api.activeProfiles();
  assert.equal(localActiveHits, 1);

  // forceRefresh bypasses cache
  await api.healthAndActiveProfiles(undefined, { forceRefresh: true });
  assert.equal(localActiveHits, 2);

  // startProfile invalidates cache
  await api.startProfile("p2");
  await api.activeProfiles();
  assert.equal(localActiveHits, 3);

  // TTL expiry triggers fresh HTTP
  clock += 3_000;
  await api.activeProfiles();
  assert.equal(localActiveHits, 4);
});

test("TabPool uses pre-resolved endpoint without calling activeProfile, and falls back if stale", async (t) => {
  const ownershipDir = await makeTempDir(t);
  let activeProfileCalls = 0;

  function makeSocketFactory(failStaleOnce = false) {
    let failedOnce = false;
    return (url) => {
      if (failStaleOnce && !failedOnce && String(url).includes("/stale")) {
        failedOnce = true;
        const broken = new MockSocket();
        queueMicrotask(() => {
          broken.dispatchEvent(new Event("error"));
          broken.disconnect();
        });
        return broken;
      }
      const socket = new MockSocket((command, sock) => {
        if (command.method === "Target.createTarget") {
          sock.reply(command, { targetId: "T_NEW" });
        } else if (command.method === "Target.attachToTarget") {
          sock.reply(command, { sessionId: "S_NEW" });
        } else if (command.method === "Target.getTargetInfo") {
          sock.reply(command, { targetInfo: { targetId: "T_NEW" } });
        } else {
          sock.reply(command, {});
        }
      });
      queueMicrotask(() => socket.open());
      return socket;
    };
  }

  const api = {
    assertAllowed() {},
    async activeProfile() {
      activeProfileCalls += 1;
      return { browserWs: "ws://127.0.0.1:9222/devtools/browser/fallback" };
    },
    async startProfile() {
      throw new Error("should not start");
    },
  };

  const tabPool = new TabPool(api, ownershipDir, makeSocketFactory(false));
  t.after(() => tabPool.dispose());

  // 1. Pre-resolved endpoint succeeds -> 0 activeProfile calls!
  await tabPool.withTab(
    "p1",
    async (tab) => {
      assert.equal(tab.isOpen, true);
    },
    undefined,
    { resolvedEndpoint: { browserWs: "ws://127.0.0.1:9222/devtools/browser/fresh" } },
  );
  assert.equal(activeProfileCalls, 0);

  // 2. Stale pre-resolved endpoint fails -> falls back to live activeProfile once
  const fallbackPool = new TabPool(api, ownershipDir, makeSocketFactory(true));
  t.after(() => fallbackPool.dispose());

  await fallbackPool.withTab(
    "p2",
    async (tab) => {
      assert.equal(tab.isOpen, true);
    },
    undefined,
    { resolvedEndpoint: { browserWs: "ws://127.0.0.1:9222/devtools/browser/stale" } },
  );
  assert.equal(activeProfileCalls, 1);
});

test("attachFiles polls upload readiness, handles fallback when chip absent, and respects cancellation", async (t) => {
  const dataDir = await makeTempDir(t);
  const store = new LocalStore(dataDir);

  function createFakeTab(attachStates) {
    const listeners = new Map();
    let attachIdx = 0;
    let pollCalls = 0;
    return {
      isOpen: true,
      on(method, cb) {
        const list = listeners.get(method) ?? [];
        list.push(cb);
        listeners.set(method, list);
        return () => {};
      },
      async send(method, params) {
        if (method === "Network.getCookies") {
          return { cookies: [{ name: "__Secure-1PSID", domain: ".google.com" }] };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelector") return { nodeId: 42 };
        if (method === "DOM.setFileInputFiles") return {};
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          if (expr.includes("hasChip") && expr.includes("uploading")) {
            const next = attachStates[Math.min(attachIdx, attachStates.length - 1)];
            attachIdx += 1;
            return { result: { value: next } };
          }
          if (expr.includes("hasSignInLink") && !expr.includes("responseCount")) {
            return {
              result: {
                value: {
                  url: "https://gemini.google.com/app",
                  title: "Gemini",
                  bodyText: "",
                  captchaDom: "",
                  hasSignInLink: false,
                  hasComposer: true,
                },
              },
            };
          }
          if (expr.includes("contenteditable") && expr.includes("submit")) {
            return { result: { value: { ok: true } } };
          }
          if (expr.includes("responseCount")) {
            pollCalls += 1;
            return {
              result: {
                value: {
                  url: "https://gemini.google.com/app/test1",
                  title: "Gemini",
                  bodyText: "",
                  captchaDom: "",
                  hasSignInLink: false,
                  hasComposer: true,
                  responseCount: pollCalls >= 2 ? 1 : 0,
                  isStreaming: false,
                  domText: pollCalls >= 2 ? "attached ok" : "",
                  domImages: [],
                  quotaBanner: "",
                },
              },
            };
          }
          if (expr.includes("location.href")) {
            return { result: { value: { url: "https://gemini.google.com/app/test1" } } };
          }
          return { result: { value: { ok: true } } };
        }
        return {};
      },
    };
  }

  // 1. Transitions uploading -> ready chip and finishes promptly
  const engine = new CdpGeminiEngine({
    pollIntervalMs: 10,
    settlePolls: 1,
    attachReadyTimeoutMs: 2_000,
    attachFallbackDelayMs: 500,
    attachSettleDelayMs: 0,
  });
  const readyTab = createFakeTab([
    { hasChip: false, uploading: true, sendReady: false },
    { hasChip: true, uploading: false, sendReady: true },
  ]);
  const res1 = await engine.sendTurn(
    readyTab,
    { prompt: "describe file", attachments: ["/tmp/a.png"], timeoutMs: 5_000 },
    store,
    new AbortController().signal,
  );
  assert.equal(res1.text, "attached ok");

  // 2. Fallback when DOM chip selector does not match (never hangs)
  const fallbackTab = createFakeTab([{ hasChip: false, uploading: false, sendReady: true }]);
  const res2 = await engine.sendTurn(
    fallbackTab,
    { prompt: "describe file", attachments: ["/tmp/b.png"], timeoutMs: 5_000 },
    store,
    new AbortController().signal,
  );
  assert.equal(res2.text, "attached ok");

  // 3. Abort during upload wait throws cancelled immediately
  const abortController = new AbortController();
  const stuckTab = createFakeTab([{ hasChip: false, uploading: true, sendReady: false }]);
  setTimeout(() => abortController.abort(), 30);
  await assert.rejects(
    engine.sendTurn(
      stuckTab,
      { prompt: "cancel me", attachments: ["/tmp/c.png"], timeoutMs: 5_000 },
      store,
      abortController.signal,
    ),
    /cancel/i,
  );
});

test("attachReadyScript isolates blob/mat-chip to composer (input-area-v2) and supports gem-icon-button", () => {
  function runWithDom({ hasComposer, composerMatches = {}, documentMatches = {} }) {
    const makeContainer = (map) => ({
      querySelector(sel) {
        const list = map[sel];
        return Array.isArray(list) ? (list[0] ?? null) : (list ?? null);
      },
      querySelectorAll(sel) {
        const list = map[sel];
        return Array.isArray(list) ? list : (list ? [list] : []);
      },
    });
    const composer = hasComposer ? makeContainer(composerMatches) : null;
    const document = {
      querySelector(sel) {
        if (sel.includes("input-area-v2")) return composer;
        const list = documentMatches[sel];
        return Array.isArray(list) ? (list[0] ?? null) : (list ?? null);
      },
      querySelectorAll(sel) {
        const list = documentMatches[sel];
        return Array.isArray(list) ? list : (list ? [list] : []);
      },
    };
    return vm.runInNewContext(attachReadyScript, { document });
  }

  // 1A: Multi-turn blob image and mat-chip outside input-area-v2 must not trigger false readiness
  const outsideBlobAndChip = runWithDom({
    hasComposer: true,
    composerMatches: {},
    documentMatches: {
      'img[src^="blob:"]': [{ tag: "IMG" }],
      "mat-chip": [{ tag: "MAT-CHIP" }],
    },
  });
  assert.equal(outsideBlobAndChip.hasChip, false);
  assert.equal(outsideBlobAndChip.chipCount, 0);

  // 1B: Even when composer is absent, generic blob/mat-chip must never fall back to global document
  const noComposerGlobalNoise = runWithDom({
    hasComposer: false,
    documentMatches: {
      'img[src^="blob:"]': [{ tag: "IMG" }],
      "mat-chip": [{ tag: "MAT-CHIP" }],
    },
  });
  assert.equal(noComposerGlobalNoise.hasChip, false);
  assert.equal(noComposerGlobalNoise.chipCount, 0);

  // 1C: Composer preview + gem-icon-button.send-button enabled while regular button disabled
  const gemHostReady = runWithDom({
    hasComposer: true,
    composerMatches: {
      "uploader-file-preview": [{ tag: "UPLOADER-FILE-PREVIEW" }],
    },
    documentMatches: {
      "gem-icon-button.send-button": {
        hasAttribute: () => false,
        getAttribute: () => "false",
      },
      'button[aria-label*="Send" i], button[aria-label*="发送" i], button.send-button': {
        hasAttribute: (attr) => attr === "disabled",
        getAttribute: () => "true",
      },
    },
  });
  assert.equal(gemHostReady.hasChip, true);
  assert.equal(gemHostReady.chipCount, 1);
  assert.equal(gemHostReady.sendReady, true);
});

test("attachFiles uses pre-upload baseline, avoids 15s hang on empty-input sendReady=false, and never swallows abort at timeout boundary", async (t) => {
  const dataDir = await makeTempDir(t);
  const store = new LocalStore(dataDir);

  function createAttachmentTab({ baseline, afterUpload, onAttachEval, withAlternateImageInput = false }) {
    let uploaded = false;
    let uploadAt = 0;
    let submitAt = 0;
    let afterIdx = 0;
    let pollCalls = 0;
    let afterUploadPolls = 0;
    return {
      isOpen: true,
      get afterUploadPolls() {
        return afterUploadPolls;
      },
      get attachDurationMs() {
        return submitAt - uploadAt;
      },
      on() {
        return () => {};
      },
      async send(method, params, opts) {
        if (method === "Network.getCookies") {
          return { cookies: [{ name: "__Secure-1PSID", domain: ".google.com" }] };
        }
        if (method === "DOM.getDocument") return { root: { nodeId: 1 } };
        if (method === "DOM.querySelectorAll" && withAlternateImageInput) {
          return { nodeIds: [42, 43] };
        }
        if (method === "DOM.getAttributes" && withAlternateImageInput) {
          return {
            attributes: params?.nodeId === 42
              ? ["type", "file", "accept", ".pdf,.txt"]
              : ["type", "file", "accept", "image/*"],
          };
        }
        if (method === "DOM.querySelector") return { nodeId: 42 };
        if (method === "DOM.setFileInputFiles") {
          uploaded = true;
          if (!uploadAt) uploadAt = Date.now();
          if (withAlternateImageInput && params?.nodeId === 43) {
            afterIdx = afterUpload.length - 1;
          }
          return {};
        }
        if (method === "Runtime.evaluate") {
          const expr = String(params?.expression ?? "");
          if (expr.includes("chipCount") && expr.includes("uploading")) {
            if (!uploaded) {
              return { result: { value: baseline } };
            }
            afterUploadPolls += 1;
            if (onAttachEval) {
              return onAttachEval(afterUploadPolls, opts?.signal);
            }
            const next = afterUpload[Math.min(afterIdx, afterUpload.length - 1)];
            afterIdx += 1;
            return { result: { value: next } };
          }
          if (expr.includes("contenteditable") && !submitAt) {
            submitAt = Date.now();
            return { result: { value: { ok: true } } };
          }
          if (expr.includes("hasSignInLink") && !expr.includes("responseCount")) {
            return {
              result: {
                value: {
                  url: "https://gemini.google.com/app",
                  title: "Gemini",
                  bodyText: "",
                  captchaDom: "",
                  hasSignInLink: false,
                  hasComposer: true,
                },
              },
            };
          }
          if (expr.includes("responseCount")) {
            pollCalls += 1;
            return {
              result: {
                value: {
                  url: "https://gemini.google.com/app/test2",
                  title: "Gemini",
                  bodyText: "",
                  captchaDom: "",
                  hasSignInLink: false,
                  hasComposer: true,
                  responseCount: pollCalls >= 2 ? 1 : 0,
                  isStreaming: false,
                  domText: pollCalls >= 2 ? "baseline ok" : "",
                  domImages: [],
                  quotaBanner: "",
                },
              },
            };
          }
          if (expr.includes("location.href")) {
            return { result: { value: { url: "https://gemini.google.com/app/test2" } } };
          }
          return { result: { value: { ok: true } } };
        }
        return {};
      },
    };
  }

  // 1. Existing mode chip in composer (baseline chipCount=1): waits until new preview chipCount=2,
  // and does NOT hang when sendReady=false (empty input before step 5)
  const engine = new CdpGeminiEngine({
    pollIntervalMs: 50,
    settlePolls: 1,
    attachReadyTimeoutMs: 1_500,
    attachFallbackDelayMs: 150,
    attachSettleDelayMs: 0,
  });
  const baselineTab = createAttachmentTab({
    baseline: { chipCount: 1, hasChip: true, uploading: false, sendReady: false },
    afterUpload: [
      { chipCount: 1, hasChip: true, uploading: false, sendReady: false },
      { chipCount: 2, hasChip: true, uploading: false, sendReady: false },
    ],
  });
  const res1 = await engine.sendTurn(
    baselineTab,
    { prompt: "edit image", attachments: ["/tmp/edit.png"], timeoutMs: 5_000 },
    store,
    new AbortController().signal,
  );
  assert.equal(res1.text, "baseline ok");
  assert.equal(baselineTab.afterUploadPolls, 2);
  assert.ok(
    baselineTab.attachDurationMs < 500,
    `expected prompt completion without 15s hang, got ${baselineTab.attachDurationMs}ms`,
  );

  // 2. Empty input sendReady=false with no new chip on primary falls back to alternate image/* at fallbackMs (~150ms), never attachReadyTimeoutMs (1500ms)
  const fallbackTab = createAttachmentTab({
    baseline: { chipCount: 0, hasChip: false, uploading: false, sendReady: false },
    afterUpload: [
      { chipCount: 0, hasChip: false, uploading: false, sendReady: false },
      { chipCount: 1, hasChip: true, uploading: false, sendReady: false },
    ],
    withAlternateImageInput: true,
  });
  const res2 = await engine.sendTurn(
    fallbackTab,
    { prompt: "describe", attachments: ["/tmp/fallback.png"], timeoutMs: 5_000 },
    store,
    new AbortController().signal,
  );
  assert.equal(res2.text, "baseline ok");
  assert.ok(
    fallbackTab.attachDurationMs < 600,
    `expected fallback well before attachReadyTimeoutMs, got ${fallbackTab.attachDurationMs}ms`,
  );

  // 3. Abort during evalValue right past timeout/fallback boundary must throw cancelled, not return normally
  const abortEngine = new CdpGeminiEngine({
    pollIntervalMs: 10,
    settlePolls: 1,
    attachReadyTimeoutMs: 40,
    attachFallbackDelayMs: 20,
    attachSettleDelayMs: 0,
  });
  const abortController = new AbortController();
  const boundaryAbortTab = createAttachmentTab({
    baseline: { chipCount: 0, hasChip: false, uploading: false, sendReady: false },
    afterUpload: [],
    async onAttachEval() {
      await new Promise((resolve) => setTimeout(resolve, 60));
      abortController.abort();
      throw new Error("cdp aborted");
    },
  });
  await assert.rejects(
    abortEngine.sendTurn(
      boundaryAbortTab,
      { prompt: "abort boundary", attachments: ["/tmp/abort.png"], timeoutMs: 5_000 },
      store,
      abortController.signal,
    ),
    /cancel/i,
  );
});

test("sendTurn caches parsed network payload and skips redundant parsing when rawChunks is unchanged", async (t) => {
  const dataDir = await makeTempDir(t);
  const store = new LocalStore(dataDir);
  let parseCalls = 0;

  const engine = new CdpGeminiEngine({
    pollIntervalMs: 10,
    settlePolls: 3,
    parsePayload(raw) {
      parseCalls += 1;
      return parseGeminiPayload(raw);
    },
  });

  const listeners = new Map();
  let pollCalls = 0;
  const tab = {
    isOpen: true,
    on(method, cb) {
      const list = listeners.get(method) ?? [];
      list.push(cb);
      listeners.set(method, list);
      return () => {};
    },
    async send(method, params) {
      if (method === "Network.getCookies") {
        return { cookies: [{ name: "__Secure-1PSID", domain: ".google.com" }] };
      }
      if (method === "Network.getResponseBody") {
        return {
          body: `)]}'\n\n[["wrb.fr",null,"[null,[\\"c_abc\\",\\"r_1\\"],null,null,[[\\"rc_1\\",[\\"cached stream reply\\"]]]]"]]`,
          base64Encoded: false,
        };
      }
      if (method === "Runtime.evaluate") {
        const expr = String(params?.expression ?? "");
        if (expr.includes("hasSignInLink") && !expr.includes("responseCount")) {
          return {
            result: {
              value: {
                url: "https://gemini.google.com/app",
                title: "Gemini",
                bodyText: "",
                captchaDom: "",
                hasSignInLink: false,
                hasComposer: true,
              },
            },
          };
        }
        if (expr.includes("hello") && expr.includes("contenteditable")) {
          // Emit one StreamGenerate chunk right after submit, then done after a couple of polls
          const body = `)]}'\n\n[["wrb.fr",null,"[null,[\\"c_abc\\",\\"r_1\\"],null,null,[[\\"rc_1\\",[\\"cached stream reply\\"]]]]"]]`;
          setTimeout(() => {
            for (const cb of listeners.get("Runtime.bindingCalled") ?? []) {
              cb({
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({ type: "chunk", status: 200, body }),
              });
            }
          }, 5);
          setTimeout(() => {
            for (const cb of listeners.get("Runtime.bindingCalled") ?? []) {
              cb({
                name: "__lycheeGeminiReport",
                payload: JSON.stringify({ type: "done", status: 200 }),
              });
            }
          }, 35);
          return { result: { value: { ok: true } } };
        }
        if (expr.includes("responseCount")) {
          pollCalls += 1;
          return {
            result: {
              value: {
                url: "https://gemini.google.com/app/abc",
                title: "Gemini",
                bodyText: "",
                captchaDom: "",
                hasSignInLink: false,
                hasComposer: true,
                responseCount: pollCalls >= 2 ? 1 : 0,
                isStreaming: pollCalls < 3,
                domText: "",
                domImages: [],
                quotaBanner: "",
              },
            },
          };
        }
        if (expr.includes("location.href")) {
          return { result: { value: { url: "https://gemini.google.com/app/abc" } } };
        }
        return { result: { value: { ok: true } } };
      }
      return {};
    },
  };

  const result = await engine.sendTurn(
    tab,
    { prompt: "hello", timeoutMs: 5_000 },
    store,
    new AbortController().signal,
  );
  assert.equal(result.text, "cached stream reply");
  // Even across multiple settle polls + step 7 finalization, parsePayload is called only ONCE for the single chunk!
  assert.equal(parseCalls, 1);
  assert.ok(pollCalls >= 3);
});
