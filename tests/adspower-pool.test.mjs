import assert from "node:assert/strict";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { LycheeError } from "../server/errors.ts";
import { GeminiProfileError } from "../server/adspower/geminiEngine.ts";
import { AdsPowerBackend } from "../server/adspower/pool.ts";
import { LocalStore } from "../server/adspower/store.ts";

function createHarness({ profileIds = ["prof1", "prof2"], active = ["prof1"], engineSend, now }) {
  let disposed = false;
  const allowSet = new Set(profileIds);
  const activeMap = new Map(active.map((id) => [id, { debugPort: 9222 }]));

  const api = {
    assertAllowed(id) {
      if (!allowSet.has(id)) {
        throw new LycheeError("configuration", "Select an AdsPower Profile from the configured allowlist.");
      }
    },
    async health() {
      return { ok: true, mode: "adspower-cdp" };
    },
    async activeProfiles() {
      return activeMap;
    },
  };

  const tabPool = {
    async withTab(profileId, run, signal) {
      return run({ profileId, isOpen: true }, signal ?? new AbortController().signal);
    },
    dispose() {
      disposed = true;
    },
  };

  const engine = {
    async probeLogin() {
      return { state: "ready" };
    },
    async sendTurn(tab, request, store, signal) {
      return engineSend(tab.profileId, request, store, signal);
    },
  };

  return { api, tabPool, engine, isDisposed: () => disposed };
}

test("AdsPowerBackend maps account statuses, rejects non-gemini groups, and persists history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-pool-"));
  try {
    const store = new LocalStore(dir);
    let clock = 1_700_000_000_000;
    const calls = [];
    const harness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1"],
      now: () => clock,
      engineSend: async (profileId, req) => {
        calls.push({ profileId, nativeUrl: req.nativeUrl });
        return {
          text: `Reply from ${profileId}`,
          citations: [],
          images: [],
          nativeUrl: `https://gemini.google.com/app/thread_${profileId}`,
        };
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: harness.engine,
      now: () => clock,
    });

    const health = await backend.health();
    assert.deepEqual(health, { ok: true, mode: "adspower-cdp", endpoints: ["adspower-cdp"] });

    const initialAccounts = await backend.accounts();
    assert.equal(initialAccounts[0].status, "ready");
    assert.equal(initialAccounts[1].status, "sleeping");
    assert.match(initialAccounts[1].label, /休眠/);

    // Reject non-gemini groupId with clear guidance
    await assert.rejects(
      () => backend.send({ text: "Hi", groupId: "chatgpt", timeoutMs: 5_000 }),
      (err) => err?.kind === "configuration" && /首期仅支持 Gemini/.test(err.message),
    );

    // Reject non-allowlisted accountId
    await assert.rejects(
      () => backend.send({ text: "Hi", accountId: "unlisted_biz_profile", timeoutMs: 5_000 }),
      (err) => err?.kind === "configuration",
    );

    // First turn picks ready prof1 and persists conversation + nativeUrl
    const msg1 = await backend.send({ text: "Hello", groupId: "gemini", timeoutMs: 5_000 });
    assert.equal(msg1.accountId, "prof1");
    assert.equal(msg1.nativeUrl, "https://gemini.google.com/app/thread_prof1");

    // Follow-up reuses prof1 and passes nativeUrl
    const msg2 = await backend.send({ text: "Follow-up", conversationId: msg1.conversationId, timeoutMs: 5_000 });
    assert.equal(msg2.accountId, "prof1");
    assert.equal(calls[1].nativeUrl, "https://gemini.google.com/app/thread_prof1");

    const convs = await backend.conversations();
    assert.equal(convs.length, 1);
    const msgs = await backend.messages(msg1.conversationId);
    assert.equal(msgs.length, 4);

    backend.dispose();
    assert.equal(harness.isDisposed(), true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend auto-fails over on captcha/needs_login/cooldown unless strict or partial output", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-failover-"));
  try {
    const store = new LocalStore(dir);
    let clock = 1_700_000_000_000;
    const attempted = [];

    const harness = createHarness({
      profileIds: ["prof1", "prof2", "prof3"],
      active: ["prof1"],
      engineSend: async (profileId) => {
        attempted.push(profileId);
        if (profileId === "prof1") {
          throw new GeminiProfileError("captcha", "检测到人机验证", { hasOutput: false });
        }
        if (profileId === "prof2") {
          throw new GeminiProfileError("cooldown", "限额冷却", { hasOutput: false, cooldownUntil: clock + 60_000 });
        }
        return { text: "Recovered on prof3", citations: [], images: [] };
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2", "prof3"],
      engine: harness.engine,
      now: () => clock,
    });

    const reply = await backend.send({ text: "Test failover", timeoutMs: 5_000 });
    assert.equal(reply.accountId, "prof3");
    assert.deepEqual(attempted, ["prof1", "prof2", "prof3"]);

    // Verify prof1 marked needs_login (with captcha hint) and prof2 marked cooldown
    const accounts = await backend.accounts();
    assert.equal(accounts.find((a) => a.id === "prof1")?.status, "needs_login");
    assert.match(accounts.find((a) => a.id === "prof1")?.label ?? "", /人机验证/);
    assert.equal(accounts.find((a) => a.id === "prof2")?.status, "cooldown");
    assert.equal(accounts.find((a) => a.id === "prof2")?.cooldownUntil, clock + 60_000);

    // Advance clock past cooldown -> prof2 automatically recovers from cooldown
    clock += 61_000;
    const afterCooldown = await backend.accounts();
    assert.equal(afterCooldown.find((a) => a.id === "prof2")?.status, "sleeping");

    // Strict mode locks to prof1 and does not failover
    await assert.rejects(
      () => backend.send({ text: "Strict test", accountId: "prof1", strict: true, timeoutMs: 5_000 }),
      (err) => err instanceof GeminiProfileError && err.profileReason === "captcha",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend does not failover when partial output was already produced", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-partial-"));
  try {
    const store = new LocalStore(dir);
    const attempted = [];
    const harness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1", "prof2"],
      engineSend: async (profileId) => {
        attempted.push(profileId);
        throw new GeminiProfileError("cooldown", "Mid-stream quota", { hasOutput: true });
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: harness.engine,
    });

    await assert.rejects(
      () => backend.send({ text: "Partial", timeoutMs: 5_000 }),
      (err) => err instanceof GeminiProfileError && err.hasOutput,
    );
    assert.deepEqual(attempted, ["prof1"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend rejects send when allowlist is empty", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-empty-"));
  try {
    const store = new LocalStore(dir);
    const harness = createHarness({
      profileIds: [],
      active: [],
      engineSend: async () => ({ text: "unreachable", citations: [], images: [] }),
    });
    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: [],
      engine: harness.engine,
    });
    assert.deepEqual(await backend.accounts(), []);
    await assert.rejects(
      () => backend.send({ text: "Hi", timeoutMs: 5_000 }),
      (err) => err?.kind === "configuration" && /尚未配置白名单/.test(err.message),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend auto-fails over on unsupported_mode without tainting profile availability", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-unsupported-mode-"));
  try {
    const store = new LocalStore(dir);
    const attempted = [];
    const harness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1", "prof2"],
      engineSend: async (profileId, req) => {
        attempted.push({ profileId, image: Boolean(req.options?.image) });
        if (profileId === "prof1" && req.options?.image) {
          throw new GeminiProfileError(
            "unsupported_mode",
            "当前 Gemini 页面未找到「Image Generation」模式开关，请确认账号支持该功能。",
            { hasOutput: false },
          );
        }
        return { text: `Handled by ${profileId}`, citations: [], images: [] };
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: harness.engine,
    });

    // Non-strict image request fails over from prof1 to prof2
    const imgReply = await backend.send({ text: "Draw cat", options: { image: true }, timeoutMs: 5_000 });
    assert.equal(imgReply.accountId, "prof2");
    assert.deepEqual(attempted, [
      { profileId: "prof1", image: true },
      { profileId: "prof2", image: true },
    ]);

    // prof1 must remain ready (NOT needs_login or cooldown) for normal chat
    const accounts = await backend.accounts();
    assert.equal(accounts.find((a) => a.id === "prof1")?.status, "ready");
    assert.equal(accounts.find((a) => a.id === "prof2")?.status, "ready");

    const chatReply = await backend.send({ text: "Normal chat", timeoutMs: 5_000 });
    assert.equal(chatReply.accountId, "prof1");

    // strict: true forbids failover on unsupported_mode
    attempted.length = 0;
    await assert.rejects(
      () => backend.send({ text: "Strict draw", accountId: "prof1", strict: true, options: { image: true }, timeoutMs: 5_000 }),
      (err) => err instanceof GeminiProfileError && err.profileReason === "unsupported_mode" && /Image Generation/.test(err.message),
    );
    assert.deepEqual(attempted, [{ profileId: "prof1", image: true }]);
    assert.equal((await backend.accounts()).find((a) => a.id === "prof1")?.status, "ready");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend throws explicit unsupported_mode error when all profiles lack requested mode", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-all-unsupported-"));
  try {
    const store = new LocalStore(dir);
    const attempted = [];
    const harness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1", "prof2"],
      engineSend: async (profileId) => {
        attempted.push(profileId);
        throw new GeminiProfileError(
          "unsupported_mode",
          "当前 Gemini 页面未找到「Image Generation」模式开关，请确认账号支持该功能。",
          { hasOutput: false },
        );
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: harness.engine,
    });

    await assert.rejects(
      () => backend.send({ text: "Draw dog", options: { image: true }, timeoutMs: 5_000 }),
      (err) => err instanceof GeminiProfileError && err.profileReason === "unsupported_mode" && /Image Generation/.test(err.message),
    );
    assert.deepEqual(attempted, ["prof1", "prof2"]);

    // Neither profile is marked needs_login or cooldown
    const accounts = await backend.accounts();
    assert.equal(accounts.find((a) => a.id === "prof1")?.status, "ready");
    assert.equal(accounts.find((a) => a.id === "prof2")?.status, "ready");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend switches accounts on attachment_timeout when non-strict without penalizing profile, stages & cleans attachments, and respects strict:true", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-attach-timeout-failover-"));
  try {
    const store = new LocalStore(dir);
    const srcAttachment = join(dir, "ref_01.jpg");
    await writeFile(srcAttachment, Buffer.from("fake-jpg-bytes"));
    const attempted = [];
    const seenAttachments = [];
    const harness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1", "prof2"],
      engineSend: async (profileId, request) => {
        attempted.push(profileId);
        seenAttachments.push([...(request.attachments ?? [])]);
        if (profileId === "prof1") {
          throw new GeminiProfileError(
            "attachment_timeout",
            "附件上传超时，请减少单次附件体积或稍后重试。",
            { hasOutput: false },
          );
        }
        return { text: "uploaded on prof2", citations: [], images: [], nativeUrl: "https://gemini.google.com/app/p2" };
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: harness.engine,
    });

    const reply = await backend.send({ text: "4 images", attachments: [srcAttachment], timeoutMs: 5_000 });
    assert.equal(reply.accountId, "prof2");
    assert.deepEqual(attempted, ["prof1", "prof2"]);
    // Both attempts reused the same staged temp copy (different from source path)
    assert.equal(seenAttachments.length, 2);
    assert.equal(seenAttachments[0].length, 1);
    assert.notEqual(seenAttachments[0][0], srcAttachment);
    assert.deepEqual(seenAttachments[0], seenAttachments[1]);
    // Staged directory was cleaned up in finally
    await assert.rejects(() => stat(dirname(seenAttachments[0][0])));
    // Conversation history preserves original source path (not deleted temp path)
    const history = await backend.messages(reply.conversationId);
    assert.equal(history[0].attachments?.[0]?.url, srcAttachment);

    // prof1 must remain ready (NOT needs_login or cooldown)
    const accounts = await backend.accounts();
    assert.equal(accounts.find((a) => a.id === "prof1")?.status, "ready");
    assert.equal(accounts.find((a) => a.id === "prof2")?.status, "ready");

    // strict: true forbids failover, surfaces timeout error, and still cleans up staged dir
    attempted.length = 0;
    seenAttachments.length = 0;
    await assert.rejects(
      () => backend.send({ text: "Strict upload", accountId: "prof1", strict: true, attachments: [srcAttachment], timeoutMs: 5_000 }),
      (err) => err instanceof GeminiProfileError && err.profileReason === "attachment_timeout" && err.kind === "timeout",
    );
    assert.deepEqual(attempted, ["prof1"]);
    assert.equal(seenAttachments.length, 1);
    await assert.rejects(() => stat(dirname(seenAttachments[0][0])));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("AdsPowerBackend subtracts elapsed time on failover and stops when total timeoutMs budget is exhausted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-failover-budget-"));
  try {
    const store = new LocalStore(dir);
    let clock = 10_000;
    const seenTimeouts = [];
    const harness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1", "prof2"],
      engineSend: async (profileId, request) => {
        seenTimeouts.push({ profileId, timeoutMs: request.timeoutMs });
        if (profileId === "prof1") {
          clock += 3_000;
          throw new GeminiProfileError("attachment_timeout", "附件上传超时", { hasOutput: false });
        }
        return { text: "ok on prof2", citations: [], images: [], nativeUrl: "https://gemini.google.com/app/p2" };
      },
    });

    const backend = new AdsPowerBackend({
      api: harness.api,
      tabPool: harness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: harness.engine,
      now: () => clock,
    });

    const reply = await backend.send({ text: "budget check", timeoutMs: 10_000 });
    assert.equal(reply.accountId, "prof2");
    assert.deepEqual(seenTimeouts, [
      { profileId: "prof1", timeoutMs: 10_000 },
      { profileId: "prof2", timeoutMs: 7_000 },
    ]);

    // When first attempt consumes entire timeoutMs budget, do not start a second attempt
    seenTimeouts.length = 0;
    const exhaustedHarness = createHarness({
      profileIds: ["prof1", "prof2"],
      active: ["prof1", "prof2"],
      engineSend: async (profileId, request) => {
        seenTimeouts.push({ profileId, timeoutMs: request.timeoutMs });
        clock += 10_000;
        throw new GeminiProfileError("attachment_timeout", "附件上传超时", { hasOutput: false });
      },
    });
    const exhaustedBackend = new AdsPowerBackend({
      api: exhaustedHarness.api,
      tabPool: exhaustedHarness.tabPool,
      store,
      profileIds: ["prof1", "prof2"],
      engine: exhaustedHarness.engine,
      now: () => clock,
    });
    await assert.rejects(
      () => exhaustedBackend.send({ text: "budget exhausted", timeoutMs: 10_000 }),
      (err) => err instanceof GeminiProfileError && err.profileReason === "attachment_timeout",
    );
    assert.deepEqual(seenTimeouts, [{ profileId: "prof1", timeoutMs: 10_000 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
