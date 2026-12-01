import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { LycheeClient } from "../server/lychee.ts";
import { accountStatuses } from "../shared/protocol.ts";
import { message, mockHttp, reply } from "./mock-http.mjs";

test("all five endpoints use the upstream wire contract and omit Origin", async (test) => {
  const seen = [];
  const id = "a &/?汉#+";
  const origin = await mockHttp(test, async (request, response) => {
    seen.push([request.method, request.url, request.headers.origin, request.headers.host]);
    switch (request.url.split("?")[0]) {
      case "/":
        return reply(response, { ok: true, endpoints: ["POST /send", "GET /accounts"] });
      case "/accounts":
        return reply(response, accountStatuses.map((status) => ({
          id: status, label: status, status, platform: "gemini", enabled: status !== "disabled",
          cooldownUntil: status === "cooldown" ? 1740000300000 : undefined,
          tier: "cold", identity: "private@example.invalid", proxy: "private",
        })));
      case "/conversations":
        return reply(response, [{
          id, title: "Sample", createdAt: 1, updatedAt: 2, nativeThreads: { account: "https://example.invalid/" },
        }]);
      case "/messages":
        return reply(response, [{ ...message, conversationId: id }]);
      case "/send": {
        const parts = [];
        for await (const part of request) parts.push(part);
        seen.push(JSON.parse(Buffer.concat(parts)));
        return reply(response, message);
      }
    }
  });
  const client = new LycheeClient(origin.replace("127.0.0.1", "localhost"));
  assert.equal((await client.health()).ok, true);
  const accounts = await client.accounts();
  assert.deepEqual(accounts.map(({ status }) => status), [...accountStatuses]);
  assert.equal(accounts.find(({ status }) => status === "cooldown").cooldownUntil, 1740000300000);
  assert.equal("identity" in accounts[0] || "proxy" in accounts[0], false);
  assert.equal((await client.conversations())[0].nativeThreads.account, "https://example.invalid/");
  assert.equal((await client.messages(id))[0].conversationId, id);
  const payload = {
    text: "样本", groupId: "gemini", strict: true, conversationId: id, timeoutMs: 1000,
    options: { deepThink: true, search: true, image: false }, attachments: ["/sample.txt"],
  };
  assert.deepEqual(await client.send(payload), {
    id: message.id, conversationId: message.conversationId, role: message.role, platform: message.platform,
    accountId: message.accountId, status: message.status, createdAt: message.createdAt, blocks: message.blocks,
  });
  assert.deepEqual(seen.slice(0, 5).map(([method, url]) => [method, url]), [
    ["GET", "/"], ["GET", "/accounts"], ["GET", "/conversations"],
    ["GET", "/messages?conversationId=a+%26%2F%3F%E6%B1%89%23%2B"], ["POST", "/send"],
  ]);
  for (const [, , originHeader, host] of seen.slice(0, 5)) {
    assert.equal(originHeader, undefined);
    assert.match(host, /^127\.0\.0\.1:\d+$/);
  }
  assert.deepEqual(seen[5], payload);
});

test("rejects invalid origins and does not follow a redirect", async (test) => {
  let calls = 0;
  const origin = await mockHttp(test, (request, response) => {
    calls++;
    response.writeHead(302, { Location: "https://example.invalid/" });
    response.end();
  });
  for (const url of [
    "https://127.0.0.1", "http://192.0.2.1", "http://127.1", "http://0x7f000001",
    "http://localhost.example.com", "http://127.0.0.1@localhost",
    "http://localhost:0", "http://localhost:65536", "http://localhost/api", "http://localhost?x",
    "http://127.0.0.1/#", "http://127.0.0.1//", "http://localhost\\evil",
  ]) {
    await assert.rejects(new LycheeClient(url).health(), { kind: "configuration" });
  }
  await assert.rejects(new LycheeClient(origin).health(), { kind: "redirect", httpStatus: 302 });
  assert.equal(calls, 1);
});

test("distinguishes protocol, non-JSON, rate limits, and HTTP failures without reply bodies", async (test) => {
  const origin = await mockHttp(test, (request, response) => {
    if (request.url === "/accounts") return reply(response, { accounts: [] });
    if (request.url === "/conversations") return response.end("<html>private upstream body</html>");
    if (request.url.startsWith("/messages")) return reply(response, { error: "private" }, 429);
    return reply(response, { error: "private" }, 500);
  });
  const client = new LycheeClient(origin);
  await assert.rejects(client.accounts(), { kind: "protocol" });
  await assert.rejects(client.conversations(), { kind: "invalid_json" });
  await assert.rejects(client.messages("x"), { kind: "rate_limit", httpStatus: 429 });
  await assert.rejects(client.health(), (error) => error.kind === "http" && !error.message.includes("private"));
});

test("distinguishes offline, caller cancellation, local timeout and upstream timeout", async (test) => {
  const origin = await mockHttp(test, (request, response) => {
    if (request.url === "/send") return reply(response, { conversationId: "resume-id", error: "private" }, 504);
    if (request.url === "/accounts") {
      response.writeHead(200, { "Content-Length": "100" });
      response.write("[");
    }
  });
  const client = new LycheeClient(origin, 150);
  const controller = new AbortController();
  const answer = client.health(controller.signal);
  controller.abort();
  await assert.rejects(answer, { kind: "cancelled" });
  await assert.rejects(client.health(controller.signal), { kind: "cancelled" });
  await assert.rejects(client.accounts(), { kind: "timeout" });
  await assert.rejects(client.send({ text: "Wait", timeoutMs: 1000 }), {
    kind: "timeout", httpStatus: 504, conversationId: "resume-id",
  });
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  await assert.rejects(new LycheeClient(`http://127.0.0.1:${port}`).health(), { kind: "offline" });
});

test("retries one interrupted read and never replays an uncertain send", async (test) => {
  let reads = 0;
  let sends = 0;
  const origin = await mockHttp(test, (request, response) => {
    if (request.method === "POST") {
      sends++;
      return request.socket.destroy();
    }
    if (++reads === 1) return request.socket.destroy();
    return reply(response, { ok: true, endpoints: [] });
  });
  const client = new LycheeClient(origin);
  assert.equal((await client.health()).ok, true);
  await assert.rejects(client.send({ text: "One request", timeoutMs: 1000 }), { kind: "disconnected" });
  assert.equal(reads, 2);
  assert.equal(sends, 1);
});

test("preserves a 504 conversation ID received after the upstream send deadline", async (test) => {
  const sent = [];
  const origin = await mockHttp(test, async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks));
    sent.push(payload);
    await new Promise((resolve) => setTimeout(resolve, payload.timeoutMs + 40));
    if (!response.destroyed) reply(response, { conversationId: "resume-after-deadline" }, 504);
  });

  const payload = { text: "One request", timeoutMs: 40 };
  await assert.rejects(new LycheeClient(origin).send(payload), {
    kind: "timeout", httpStatus: 504, conversationId: "resume-after-deadline",
  });
  assert.deepEqual(sent, [payload]);
});
