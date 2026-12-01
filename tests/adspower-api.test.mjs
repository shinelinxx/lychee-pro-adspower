import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AdsPowerApi, parseProfileIds } from "../server/adspower/api.ts";
import { mockHttp, reply } from "./mock-http.mjs";

const activePath = "/api/v1/browser/local-active";
const active = (list = []) => ({ code: 0, data: { list } });

test("validates AdsPower origins and rejects out-of-list Profile operations before HTTP", async (test) => {
  for (const baseUrl of ["https://127.0.0.1", "http://127.1", "http://0x7f000001", "http://[::1]",
    "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://localhost./", "http://127.0.0.1@remote.invalid",
    "http://name:secret@localhost", "http://localhost/path", "http://localhost?", "http://localhost/#", "http://localhost/a/.."])
    assert.throws(() => new AdsPowerApi({ baseUrl }), { kind: "configuration" });

  assert.deepEqual(parseProfileIds("A-1, B_2\n A-1,"), ["A-1", "B_2"]);
  assert.throws(() => parseProfileIds("A-1,B/2"), { kind: "configuration" });
  assert.throws(() => new AdsPowerApi({ apiKey: "mock\nheader" }), { kind: "configuration" });

  let calls = 0;
  const baseUrl = await mockHttp(test, (request, response) => {
    calls++;
    assert.equal(request.url, activePath);
    reply(response, active([{ user_id: "foreign", ws: { puppeteer: "ws://remote.invalid/private" } }]));
  });
  const empty = new AdsPowerApi({ baseUrl });
  const configured = new AdsPowerApi({ baseUrl, profileIds: ["allowed"] });
  assert.deepEqual(await empty.activeProfiles(), new Map());
  for (const client of [empty, configured]) {
    await assert.rejects(client.activeProfile("foreign"), { kind: "configuration" });
    await assert.rejects(client.startProfile("foreign"), { kind: "configuration" });
  }
  assert.equal(calls, 0);
  assert.deepEqual(await empty.health(), { ok: true, mode: "adspower-cdp" });
  assert.equal(calls, 1);
});

test("projects only allowlisted endpoints, applies optional Bearer auth, and serializes Local API calls", async (test) => {
  const previous = process.env.ADSPOWER_API_KEY;
  process.env.ADSPOWER_API_KEY = "fixture-env";
  test.after(() => {
    if (previous === undefined) delete process.env.ADSPOWER_API_KEY;
    else process.env.ADSPOWER_API_KEY = previous;
  });
  const calls = [];
  let firstDone;
  const baseUrl = await mockHttp(test, async (request, response) => {
    calls.push({ path: request.url, authorization: request.headers.authorization, time: performance.now() });
    if (request.url === activePath) {
      await delay(35);
      firstDone = performance.now();
      reply(response, active([
        { user_id: "foreign", ws: { puppeteer: "ws://remote.invalid/private" } },
        { user_id: "allowed", debug_port: "9222", webdriver: "private", ws: {
          puppeteer: "ws://localhost:9222/devtools/browser/mock", selenium: "private",
        } },
      ]));
      return;
    }
    reply(response, { code: 0, data: { debug_port: 9223, webdriver: "private" } });
  });
  const config = { baseUrl, profileIds: "allowed second" };
  const explicit = new AdsPowerApi({ ...config, apiKey: "fixture-explicit" });
  const fallback = new AdsPowerApi({ ...config, baseUrl: baseUrl.replace("127.0.0.1", "localhost"), apiKey: " " });
  const stopped = new AbortController();
  const listing = explicit.activeProfiles();
  const cancelled = fallback.startProfile("allowed", stopped.signal);
  const starting = fallback.startProfile("second");
  stopped.abort(new Error("private cancellation"));
  await assert.rejects(cancelled, { kind: "cancelled", message: "The AdsPower operation was cancelled." });
  assert.deepEqual(await listing, new Map([["allowed", { browserWs: "ws://127.0.0.1:9222/devtools/browser/mock" }]]));
  assert.deepEqual(await starting, { debugPort: 9223 });
  assert.deepEqual(calls.map(({ path, authorization }) => [path, authorization]), [
    [activePath, "Bearer fixture-explicit"],
    ["/api/v1/browser/start?user_id=second&open_tabs=1&ip_tab=0", "Bearer fixture-env"],
  ]);
  assert.ok(calls[1].time - firstDone >= 1_100);
});

test("rejects redirects without forwarding authorization, and strips vendor errors", async (test) => {
  let redirects = 0;
  const destination = await mockHttp(test, (_request, response) => {
    redirects++;
    reply(response, active());
  });
  const baseUrl = await mockHttp(test, (_request, response) => {
    response.writeHead(302, { Location: destination });
    response.end();
  });
  await assert.rejects(new AdsPowerApi({ baseUrl, apiKey: "fixture-explicit" }).health(), { kind: "redirect", httpStatus: 302 });
  assert.equal(redirects, 0);

  const rejected = await mockHttp(test, (_request, response) => {
    reply(response, { code: -1, msg: "private upstream value", data: { cookie: "private" } });
  });
  await assert.rejects(new AdsPowerApi({ baseUrl: rejected }).health(), {
    kind: "protocol", message: "AdsPower Local API rejected the request.",
  });

  const rejectedNoData = await mockHttp(test, (_request, response) => {
    reply(response, { code: -1, msg: "private upstream value" });
  });
  await assert.rejects(new AdsPowerApi({ baseUrl: rejectedNoData }).health(), {
    kind: "protocol", message: "AdsPower Local API rejected the request.",
  });

  const requireApiKey = await mockHttp(test, (_request, response) => {
    reply(response, { code: -1, msg: "Require api-key" });
  });
  await assert.rejects(new AdsPowerApi({ baseUrl: requireApiKey }).health(), {
    kind: "configuration",
    message: /API key|adspowerApiKey|ADSPOWER_API_KEY/,
  });

  const missingDataOnSuccess = await mockHttp(test, (_request, response) => {
    reply(response, { code: 0, msg: "success" });
  });
  await assert.rejects(new AdsPowerApi({ baseUrl: missingDataOnSuccess }).health(), {
    kind: "protocol",
    message: "AdsPower Local API returned an unexpected response.",
  });

  const offLoopback = await mockHttp(test, (_request, response) => {
    reply(response, active([{ user_id: "allowed", ws: { puppeteer: "ws://remote.invalid/devtools/browser/private" } }]));
  });
  await assert.rejects(new AdsPowerApi({ baseUrl: offLoopback, profileIds: "allowed" }).activeProfiles(), { kind: "protocol" });
});

test("cancels an in-flight AdsPower request while reading its response body", async (test) => {
  const started = Promise.withResolvers();
  const baseUrl = await mockHttp(test, (_request, response) => {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.write('{"code":0,');
    started.resolve();
  });
  const controller = new AbortController();
  const status = new AdsPowerApi({ baseUrl }).health(controller.signal);
  await started.promise;
  controller.abort();
  await assert.rejects(status, { kind: "cancelled" });
});
