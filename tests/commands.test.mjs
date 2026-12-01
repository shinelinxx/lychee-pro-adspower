import assert from "node:assert/strict";
import test from "node:test";
import {
  applyComposerDirective,
  buildExplicitPrompt,
  formatStatusToast,
  parseGeminiSlashArgs,
} from "../shared/commands.ts";

test("parseGeminiSlashArgs handles empty input, subcommands, and free-form questions", () => {
  assert.deepEqual(parseGeminiSlashArgs(""), { kind: "prefill", mode: "ask" });
  assert.deepEqual(parseGeminiSlashArgs("   \n\t "), { kind: "prefill", mode: "ask" });

  assert.deepEqual(parseGeminiSlashArgs("settings"), { kind: "settings" });
  assert.deepEqual(parseGeminiSlashArgs("  SETTINGS  "), { kind: "settings" });
  assert.deepEqual(parseGeminiSlashArgs("accounts"), { kind: "accounts" });
  assert.deepEqual(parseGeminiSlashArgs(" Accounts "), { kind: "accounts" });

  assert.deepEqual(parseGeminiSlashArgs("search"), { kind: "prefill", mode: "search" });
  assert.deepEqual(parseGeminiSlashArgs("search   Paseo 插件规范"), {
    kind: "send",
    mode: "search",
    body: "Paseo 插件规范",
  });

  assert.deepEqual(parseGeminiSlashArgs("image"), { kind: "prefill", mode: "image" });
  assert.deepEqual(parseGeminiSlashArgs("IMAGE  赛博朋克风格图标"), {
    kind: "send",
    mode: "image",
    body: "赛博朋克风格图标",
  });

  assert.deepEqual(parseGeminiSlashArgs("review"), { kind: "send", mode: "review", body: "" });
  assert.deepEqual(parseGeminiSlashArgs("review 重点检查并发安全"), {
    kind: "send",
    mode: "review",
    body: "重点检查并发安全",
  });

  assert.deepEqual(parseGeminiSlashArgs("对比 Raft 与 Paxos"), {
    kind: "send",
    mode: "ask",
    body: "对比 Raft 与 Paxos",
  });
  assert.deepEqual(parseGeminiSlashArgs("settings 如何配置回环端口"), {
    kind: "send",
    mode: "ask",
    body: "settings 如何配置回环端口",
  });
  assert.deepEqual(parseGeminiSlashArgs("search 第一行\n第二行"), {
    kind: "send",
    mode: "search",
    body: "第一行\n第二行",
  });
});

test("buildExplicitPrompt produces clear tool directives for all modes", () => {
  assert.match(buildExplicitPrompt("ask", "解释 CAP 定理"), /lychee_ask.*解释 CAP 定理/);
  assert.match(buildExplicitPrompt("search", "2026 Node LTS"), /lychee_ask.*search: true.*2026 Node LTS/);
  assert.match(buildExplicitPrompt("image", "极简徽章"), /lychee_ask.*image: true.*极简徽章/);
  assert.match(buildExplicitPrompt("review"), /lychee_ask.*二审/);
  assert.match(buildExplicitPrompt("review", "审查报错处理"), /lychee_ask.*二审.*审查报错处理/);
  assert.match(buildExplicitPrompt("accounts"), /lychee_accounts/);
});

test("applyComposerDirective preserves draft text and deduplicates switched prefixes", () => {
  const emptyAsk = applyComposerDirective("", "ask");
  assert.equal(emptyAsk, buildExplicitPrompt("ask"));

  const withDraft = applyComposerDirective("请帮我分析这段日志", "ask");
  assert.equal(withDraft, `${buildExplicitPrompt("ask")}请帮我分析这段日志`);

  const switchedToSearch = applyComposerDirective(withDraft, "search");
  assert.equal(switchedToSearch, `${buildExplicitPrompt("search")}请帮我分析这段日志`);

  const switchedToImage = applyComposerDirective(switchedToSearch, "image");
  assert.equal(switchedToImage, `${buildExplicitPrompt("image")}请帮我分析这段日志`);

  const switchedToReview = applyComposerDirective(switchedToImage, "review");
  assert.equal(switchedToReview, `${buildExplicitPrompt("review", "请帮我分析这段日志")}`);

  const repeatedReview = applyComposerDirective(`  ${switchedToReview}`, "review");
  assert.equal(repeatedReview, switchedToReview);

  const emptySwitch = applyComposerDirective(emptyAsk, "search");
  assert.equal(emptySwitch, buildExplicitPrompt("search"));
});

test("formatStatusToast summarizes offline, error, empty, and active pool states", () => {
  const offline = formatStatusToast({
    state: "offline",
    mode: "adspower-cdp",
    error: { kind: "offline", message: "connection refused" },
  });
  assert.equal(offline.variant, "warning");
  assert.match(offline.message, /AdsPower 离线.*connection refused/);

  const error = formatStatusToast({
    state: "error",
    mode: "lychee-http",
    error: { kind: "http", message: "503 unavailable" },
  });
  assert.equal(error.variant, "error");
  assert.match(error.message, /账号池查询失败.*503 unavailable/);

  const emptyAdsPower = formatStatusToast({
    state: "online",
    mode: "adspower-cdp",
    health: { ok: true },
    accounts: [],
  });
  assert.equal(emptyAdsPower.variant, "info");
  assert.match(emptyAdsPower.message, /AdsPower 在线.*白名单/);

  const emptyHttp = formatStatusToast({
    state: "online",
    mode: "lychee-http",
    health: { ok: true },
    accounts: [],
  });
  assert.equal(emptyHttp.variant, "info");
  assert.match(emptyHttp.message, /外部 LycheePro 在线.*为空/);

  const mixed = formatStatusToast({
    state: "online",
    mode: "adspower-cdp",
    health: { ok: true },
    accounts: [
      { id: "p1", platform: "gemini", enabled: true, status: "ready" },
      { id: "p2", platform: "gemini", enabled: true, status: "sleeping" },
      { id: "p3", platform: "gemini", enabled: true, status: "cooldown" },
      { id: "p4", platform: "gemini", enabled: true, status: "needs_login" },
      { id: "p5", platform: "gemini", enabled: false, status: "ready" },
    ],
  });
  assert.equal(mixed.variant, "success");
  assert.match(mixed.message, /1 就绪 \/ 共 5 个账号/);
  assert.match(mixed.message, /休眠 1/);
  assert.match(mixed.message, /冷却 1/);
  assert.match(mixed.message, /需登录 1/);

  const allBlocked = formatStatusToast({
    state: "online",
    mode: "adspower-cdp",
    health: { ok: true },
    accounts: [
      { id: "p1", platform: "gemini", enabled: true, status: "needs_login" },
    ],
  });
  assert.equal(allBlocked.variant, "warning");
  assert.match(allBlocked.message, /0 就绪 \/ 共 1 个账号/);
});
