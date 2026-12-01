import assert from "node:assert/strict";
import test from "node:test";
import {
  applyComposerDirective,
  buildExplicitPrompt,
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
