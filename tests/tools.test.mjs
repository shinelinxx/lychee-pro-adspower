import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { z } from "zod";
import contribute from "../index.server.ts";
import { createTools } from "../server/tools.ts";
import { lycheeSettings, settingsSchema } from "../shared/settings.ts";
import { message, mockHttp, reply } from "./mock-http.mjs";

const context = { agent: { id: "paseo-sample-agent" }, signal: new AbortController().signal };
const sampleAccount = { id: "sample-account", platform: "gemini", label: "Sample", enabled: true, status: "ready" };
const toolNames = ["lychee_ask", "lychee_accounts", "lychee_history"];

test("registers ten host defaults, preserves v0.1.0 compatibility, and validates edited settings", () => {
  assert.equal(lycheeSettings.scope, "host");
  assert.deepEqual(settingsSchema.parse({}), {
    backendMode: "adspower-cdp",
    adspowerBaseUrl: "http://127.0.0.1:50325",
    adspowerApiKey: "",
    adspowerProfileIds: "",
    baseUrl: "http://127.0.0.1:17322",
    defaultGroupId: "gemini",
    defaultTimeoutSec: 300,
    injectIntoAllAgents: true,
    includeThinking: false,
    appendPromptHint: true,
  });
  // v0.1.0 6-field config backward compatibility
  const migrated = settingsSchema.parse({
    baseUrl: "http://127.0.0.1:17322",
    defaultGroupId: "claude",
    defaultTimeoutSec: 120,
    injectIntoAllAgents: false,
    includeThinking: true,
    appendPromptHint: false,
  });
  assert.equal(migrated.backendMode, "adspower-cdp");
  assert.equal(migrated.adspowerBaseUrl, "http://127.0.0.1:50325");
  assert.equal(migrated.adspowerProfileIds, "");

  // Deduplicates and normalizes allowlist Profile IDs
  assert.equal(settingsSchema.parse({ adspowerProfileIds: "prof_a, prof_b\nprof_a  prof-c" }).adspowerProfileIds, "prof_a, prof_b, prof-c");

  for (const value of [9, 541, 20.5, "300"]) {
    assert.equal(settingsSchema.safeParse({ defaultTimeoutSec: value }).success, false);
  }
  assert.equal(settingsSchema.safeParse({ defaultGroupId: "other" }).success, false);
  assert.equal(settingsSchema.safeParse({ baseUrl: "http://example.invalid" }).success, false);
  assert.equal(settingsSchema.safeParse({ backendMode: "unknown" }).success, false);
  assert.equal(settingsSchema.safeParse({ adspowerBaseUrl: "https://remote.example:50325" }).success, false);
  assert.equal(settingsSchema.safeParse({ adspowerProfileIds: "bad id/path" }).success, false);
  assert.equal(settingsSchema.safeParse({ adspowerApiKey: "bad\nkey" }).success, false);
});

test("injects only on an enabled foreground open and preserves existing tools and prompt", async () => {
  let values = settingsSchema.parse({});
  let hook;
  let reads = 0;
  let cleaned = false;
  const cleanup = () => { cleaned = true; };
  const disposePlugin = contribute({
    registerSettings(definition) {
      assert.equal(definition, lycheeSettings);
      return { read: async () => (++reads, { status: "ready", values }) };
    },
    handle() {},
    addHook(event, callback) {
      assert.equal(event, "agent.open.before");
      hook = callback;
      return cleanup;
    },
  });
  assert.equal(typeof disposePlugin, "function");
  const prior = { name: "prior_tool" };
  const request = { background: false, purpose: "interactive", tools: [prior], appendSystemPrompt: ["Existing hint"] };
  assert.equal(await hook({ request: { ...request, background: true } }), undefined);
  assert.equal(await hook({ request: { ...request, purpose: "history" } }), undefined);
  assert.equal(reads, 0);
  const enabled = await hook({ request });
  assert.deepEqual(enabled.tools.map(({ name }) => name), ["prior_tool", ...toolNames]);
  assert.equal(enabled.tools[0], prior);
  assert.equal(enabled.appendSystemPrompt.length, 2);
  assert.equal(enabled.appendSystemPrompt[0], "Existing hint");
  assert.match(enabled.appendSystemPrompt[1], /!\[\.\.\.\]\(\.lychee-images\/\.\.\.\)/);
  assert.match(enabled.appendSystemPrompt[1], /standalone line verbatim/i);
  assert.equal(await hook({ request: enabled }), undefined);
  values = { ...values, appendPromptHint: false };
  assert.deepEqual((await hook({ request })).appendSystemPrompt, ["Existing hint"]);
  values = { ...values, injectIntoAllAgents: false };
  assert.equal(await hook({ request }), undefined);
  disposePlugin();
  assert.equal(cleaned, true);
});

test("first ask, continuation and history use exact routing, mode, attachment and timeout fields", async (test) => {
  const requests = [];
  const path = join(await mkdtemp(join(tmpdir(), "lychee-attachment-test-")), "sample 文件.txt");
  test.after(() => rm(join(path, ".."), { force: true, recursive: true }));
  await writeFile(path, "Synthetic attachment");
  const replyWithThinking = { ...message, blocks: [
    ...message.blocks, { kind: "thinking", id: "summary", text: "Optional summary" },
  ] };
  const origin = await mockHttp(test, async (request, response) => {
    if (request.url.startsWith("/messages?")) return reply(response, [replyWithThinking]);
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks)));
    return reply(response, replyWithThinking);
  });
  let values = settingsSchema.parse({ baseUrl: origin, defaultGroupId: "claude" });
  const [ask, , history] = createTools(async () => ({ status: "ready", values }));
  async function call(tool, input) {
    return tool.execute(tool.input.parse(input), context);
  }
  const first = await call(ask, { prompt: "First question" });
  assert.equal(first.structuredContent.conversationId, message.conversationId);
  assert.match(first.text, /Conversation ID: sample-conversation/);
  assert.doesNotMatch(first.text, /Optional summary/);
  assert.deepEqual(requests[0], { text: "First question", groupId: "claude", timeoutMs: 300000 });
  const followup = await call(ask, {
    prompt: "Follow-up", conversationId: message.conversationId, groupId: "gemini", accountId: sampleAccount.id,
    strict: true, timeoutSec: 30, deepThink: true, search: true, image: false, includeThinking: true,
    attachments: [path],
  });
  assert.match(followup.text, /Optional summary/);
  assert.deepEqual(requests[1], {
    text: "Follow-up", conversationId: message.conversationId, accountId: sampleAccount.id, strict: true,
    options: { deepThink: true, search: true, image: false }, attachments: [path], timeoutMs: 30000,
  });
  await call(ask, { prompt: "Image", groupId: "gemini", image: true });
  assert.deepEqual(requests[2].options, { image: true });
  assert.equal(requests[2].groupId, "gemini");
  values = { ...values, defaultGroupId: "auto", includeThinking: true };
  const noThinking = await call(ask, { prompt: "Auto", includeThinking: false });
  assert.deepEqual(requests[3], { text: "Auto", timeoutMs: 300000 });
  assert.doesNotMatch(noThinking.text, /Optional summary/);
  const loaded = await call(history, { conversationId: message.conversationId });
  assert.match(loaded.text, /Optional summary/);
  assert.equal(loaded.structuredContent.messages[0].id, message.id);

  for (const attachments of [["relative.txt"], [`${path}.missing`]]) {
    const error = await call(ask, { prompt: "Attachment", attachments });
    assert.equal(error.structuredContent.error.kind, "attachment");
  }
  assert.equal(requests.length, 4);
  assert.equal(ask.input.safeParse({ prompt: "  " }).success, false);
  assert.equal(ask.input.safeParse({ prompt: "Test", timeoutSec: 541 }).success, false);
});

test("accounts, recent history, an empty conversation and request errors remain distinct", async (test) => {
  const origin = await mockHttp(test, (request, response) => {
    switch (request.url) {
      case "/": return reply(response, { ok: true, endpoints: ["GET /accounts"] });
      case "/accounts": return reply(response, [sampleAccount, {
        ...sampleAccount, id: "other", platform: "grok", status: "cooldown", cooldownUntil: 1740000000000,
      }, {
        ...sampleAccount, id: "inactive", label: "Inactive", enabled: false,
      }, {
        ...sampleAccount, id: "formerly-cooling", label: "Formerly cooling", enabled: false,
        status: "cooldown", cooldownUntil: 1740000000000,
      }]);
      case "/conversations": return reply(response, Array.from({ length: 25 }, (_, i) => ({
        id: `conv-${i}`, title: `Title ${i}`, createdAt: 1, updatedAt: i + 2, nativeThreads: {},
      })));
      case "/messages?conversationId=empty": return reply(response, []);
      case "/messages?conversationId=wrong": return reply(response, [message]);
      case "/messages?conversationId=unavailable": return reply(response, {}, 502);
    }
  });
  const values = settingsSchema.parse({ baseUrl: origin });
  const [, accounts, history] = createTools(async () => ({ status: "ready", values }));
  const online = await accounts.execute({ platform: "grok" }, context);
  assert.equal(online.structuredContent.state, "online");
  assert.match(online.text, /cooldown until/);
  assert.deepEqual(online.structuredContent.accounts.map(({ id }) => id), ["other"]);
  const gemini = await accounts.execute({ platform: "gemini" }, context);
  assert.match(gemini.text, /Inactive · inactive · disabled/m);
  assert.match(gemini.text, /Formerly cooling · formerly-cooling · disabled$/m);
  assert.deepEqual(gemini.structuredContent.accounts.find(({ id }) => id === "inactive"), {
    ...sampleAccount, id: "inactive", label: "Inactive", enabled: false,
  });
  const empty = await accounts.execute({ platform: "claude" }, context);
  assert.match(empty.text, /No claude accounts/);
  assert.equal(empty.structuredContent.state, "online");
  const recent = (await history.execute({}, context)).structuredContent.conversations;
  assert.equal(recent.length, 20);
  assert.equal(recent[0].id, "conv-24");
  assert.match((await history.execute({ conversationId: "empty" }, context)).text, /has no messages/);
  const mismatch = await history.execute({ conversationId: "wrong" }, context);
  assert.equal(mismatch.structuredContent.error.kind, "protocol");
  const failed = await history.execute({ conversationId: "unavailable" }, context);
  assert.equal(failed.structuredContent.error.httpStatus, 502);
});

test("ask MCP declaration stays below the observed Antigravity size threshold", () => {
  const [ask] = createTools(async () => ({ status: "invalid" }));
  const parameters = z.toJSONSchema(ask.input);
  assert.deepEqual(parameters.required, ["prompt"]);
  assert.equal(Object.keys(parameters.properties).length, 11);
  const declaration = JSON.stringify({ name: ask.name, description: ask.description, parameters });
  assert.ok(Buffer.byteLength(declaration) < 1_000, "leave room below the observed 1200-byte threshold");
});

test("lychee_ask mirrors generated images to agent.cwd/.lychee-images and outputs standalone Markdown image", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-ws-img-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cacheDir = join(dir, "cache");
  const wsDir = join(dir, "workspace");
  await mkdir(cacheDir);
  await mkdir(wsDir);
  const filename = `${"e".repeat(64)}.png`;
  const cachedFile = join(cacheDir, filename);
  await writeFile(cachedFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const assetUrl = `lizhi-asset://${filename}`;

  const backend = {
    async health() { return { ok: true, mode: "adspower-cdp", endpoints: ["adspower-cdp"] }; },
    async accounts() { return [sampleAccount]; },
    async conversations() { return []; },
    async messages() { return []; },
    async send() {
      return {
        ...message,
        blocks: [
          { kind: "markdown", markdown: "Here is your blue star icon." },
          { kind: "image", url: assetUrl, alt: "Blue [star]\\" },
        ],
      };
    },
  };
  const values = settingsSchema.parse({});
  const [ask] = createTools(
    async () => ({ status: "ready", values }),
    () => backend,
    (url) => (url === assetUrl ? cachedFile : undefined),
  );

  // 1. With writable agent.cwd: mirrors to .lychee-images/, sets workspacePath, omits redundant lizhi-asset:// line, escapes alt
  const res = await ask.execute(
    { prompt: "Draw a blue star", image: true },
    { agent: { id: "a1", cwd: wsDir }, signal: new AbortController().signal },
  );
  assert.equal(res.isError, false);
  assert.equal(res.structuredContent.assets.length, 1);
  assert.equal(res.structuredContent.assets[0].url, assetUrl);
  assert.equal(res.structuredContent.assets[0].path, cachedFile);
  assert.equal(res.structuredContent.assets[0].workspacePath, `.lychee-images/${filename}`);
  assert.ok(res.text.includes("Here is your blue star icon."));
  assert.ok(res.text.includes(`\n\n![Blue  star](.lychee-images/${filename})\n\n`));
  assert.ok(res.text.includes("Paseo renders the image directly"));
  assert.equal(res.text.includes("lizhi-asset://"), false);
  assert.equal(res.text.includes(cachedFile), false);
  assert.equal((await stat(join(wsDir, ".lychee-images", filename))).isFile(), true);
  await assert.rejects(() => stat(join(wsDir, ".gitignore")));

  // 2. Pure image response without caption: no "no displayable content" fallback, no redundant lizhi-asset:// line
  const imageOnlyBackend = {
    ...backend,
    async send() {
      return {
        ...message,
        blocks: [{ kind: "image", url: assetUrl, alt: "Pure star" }],
      };
    },
  };
  const [askImageOnly] = createTools(
    async () => ({ status: "ready", values }),
    () => imageOnlyBackend,
    (url) => (url === assetUrl ? cachedFile : undefined),
  );
  const pureRes = await askImageOnly.execute(
    { prompt: "Draw a pure star", image: true },
    { agent: { id: "a1b", cwd: wsDir }, signal: new AbortController().signal },
  );
  assert.equal(pureRes.isError, false);
  assert.ok(pureRes.text.startsWith(`![Pure star](.lychee-images/${filename})\n\n`));
  assert.equal(pureRes.text.includes("no displayable content"), false);
  assert.equal(pureRes.text.includes("lizhi-asset://"), false);
  assert.equal(pureRes.structuredContent.assets[0].workspacePath, `.lychee-images/${filename}`);

  // 3. With non-existent cwd: degrades gracefully to plugin cache path
  const fallback = await ask.execute(
    { prompt: "Draw a blue star", image: true },
    { agent: { id: "a2", cwd: join(dir, "missing-cwd") }, signal: new AbortController().signal },
  );
  assert.equal(fallback.isError, false);
  assert.equal(fallback.structuredContent.assets[0].path, cachedFile);
  assert.equal(fallback.structuredContent.assets[0].workspacePath, undefined);
  assert.ok(fallback.text.includes(`(${cachedFile})`));
  assert.ok(fallback.text.includes("lizhi-asset://"));
  assert.equal(fallback.text.includes(".lychee-images/"), false);
});
