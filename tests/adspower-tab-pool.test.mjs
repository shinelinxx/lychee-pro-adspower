import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LycheeError } from "../server/errors.ts";
import { TabPool } from "../server/adspower/tabPool.ts";
import { MockSocket } from "./mock-cdp.mjs";
import { mockHttp, reply } from "./mock-http.mjs";

const primary = "ws://127.0.0.1:9222/devtools/browser/primary";
const secondary = "ws://127.0.0.1:9223/devtools/browser/secondary";

async function fixture(test, customize) {
  const directory = await mkdtemp(join(tmpdir(), "lychee-tabs-"));
  test.after(() => rm(directory, { recursive: true, force: true }));
  const allowed = new Set(["active", "sleeping"]);
  const endpoints = new Map([["active", { browserWs: primary }]]);
  const apiCalls = [];
  const sockets = [];
  const targets = new Map();
  const calls = [];
  let nextTab = 0;
  const api = {
    assertAllowed(profileId) {
      if (!allowed.has(profileId)) throw new LycheeError("configuration", "Mock allowlist rejected the Profile.");
    },
    async activeProfile(profileId) {
      apiCalls.push(["active", profileId]);
      return endpoints.get(profileId);
    },
    async startProfile(profileId) {
      apiCalls.push(["start", profileId]);
      const endpoint = { browserWs: secondary };
      endpoints.set(profileId, endpoint);
      return endpoint;
    },
  };
  const socketFactory = (address) => {
    const owned = targets.get(address) ?? new Set();
    targets.set(address, owned);
    const socket = new MockSocket((command, socket) => {
      calls.push({ address, ...command });
      if (customize?.(command, socket, owned)) return;
      if (command.method === "Target.createTarget") {
        const id = `tab-${++nextTab}`;
        owned.add(id);
        socket.reply(command, { targetId: id });
      } else if (command.method === "Target.getTargetInfo" && !owned.has(command.params.targetId)) {
        socket.frame({ id: command.id, error: { code: -32602, message: "No target with given id found" } });
      } else if (command.method === "Target.attachToTarget") {
        assert.ok(owned.has(command.params.targetId));
        socket.reply(command, { sessionId: "managed" });
      } else {
        socket.reply(command, {});
      }
    });
    sockets.push(socket);
    queueMicrotask(() => socket.open());
    return socket;
  };
  const newPool = () => {
    const pool = new TabPool(api, directory, socketFactory);
    test.after(() => pool.dispose());
    return pool;
  };
  return { newPool, apiCalls, calls, targets, sockets, endpoints };
}

test("Tab pool starts only selected sleeping Profiles, enforces per-Profile exclusion and creates background tabs", async (test) => {
  const { newPool, apiCalls, calls, sockets } = await fixture(test);
  const pool = newPool();
  await assert.rejects(pool.withTab("foreign", () => assert.fail()), { kind: "configuration" });
  assert.deepEqual(apiCalls, []);

  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let escaped;
  const first = pool.withTab("active", async (tab) => {
    entered.resolve();
    await release.promise;
    escaped = tab;
  });
  await entered.promise;
  const controller = new AbortController();
  const stop = pool.withTab("active", () => assert.fail("Cancelled waiting callback ran"), controller.signal);
  let secondEntered = false;
  const second = pool.withTab("active", async (tab) => {
    secondEntered = true;
    await tab.send("Page.enable");
  });
  controller.abort();
  await assert.rejects(stop, { kind: "cancelled" });
  await pool.withTab("sleeping", async (tab) => assert.equal(tab.isOpen, true));
  assert.equal(secondEntered, false);
  release.resolve();
  await Promise.all([first, second]);
  assert.equal(secondEntered, true);
  await assert.rejects(escaped.send("Page.enable"), { kind: "cancelled" });

  assert.deepEqual(apiCalls, [["active", "active"], ["active", "sleeping"], ["start", "sleeping"]]);
  assert.deepEqual(calls.filter(({ method }) => method === "Target.createTarget").map(({ address, params }) => [address, params]), [
    [primary, { url: "https://gemini.google.com/app", background: true }],
    [secondary, { url: "https://gemini.google.com/app", background: true }],
  ]);
  const sent = calls.length;
  pool.dispose();
  await assert.rejects(pool.withTab("active", () => assert.fail()), { kind: "cancelled" });
  assert.equal(calls.length, sent);
  assert.deepEqual(sockets.map(({ closeCalls }) => closeCalls), [1, 1]);
});

test("Tab pool reattaches only its recorded target across disconnect and recreation of the pool", async (test) => {
  const { newPool, calls, targets, sockets } = await fixture(test);
  const first = newPool();
  await first.withTab("active", async () => {});
  sockets[0].disconnect();
  await first.withTab("active", async () => {});
  first.dispose();
  const second = newPool();
  targets.get(primary).add("personal-tab");
  await second.withTab("active", async () => {});
  assert.equal(calls.filter(({ method }) => method === "Target.createTarget").length, 1);
  assert.deepEqual(calls.filter(({ method }) => method === "Target.attachToTarget").map(({ params }) => params.targetId), [
    "tab-1", "tab-1", "tab-1",
  ]);

  targets.get(primary).delete("tab-1");
  sockets.at(-1).frame({ method: "Target.detachedFromTarget", params: { sessionId: "managed", targetId: "tab-1" } });
  await second.withTab("active", async () => {});
  assert.deepEqual([...targets.get(primary)], ["personal-tab", "tab-2"]);
  assert.equal(calls.at(-1).params.targetId, "tab-2");
});

test("cancelled tab creation records a late reply and retries without duplicating the tab", async (test) => {
  const issued = Promise.withResolvers();
  const { newPool, calls } = await fixture(test, (command, socket, owned) => {
    if (command.method !== "Target.createTarget") return false;
    owned.add("created");
    issued.resolve(() => socket.reply(command, { targetId: "created" }));
    return true;
  });
  const pool = newPool();
  const controller = new AbortController();
  const result = pool.withTab("active", () => assert.fail("Cancelled callback ran"), controller.signal);
  const respond = await issued.promise;
  controller.abort();
  await assert.rejects(result, { kind: "cancelled" });
  const retry = pool.withTab("active", async () => {});
  respond();
  await retry;
  assert.equal(calls.filter(({ method }) => method === "Target.createTarget").length, 1);
  assert.equal(calls.at(-1).params.targetId, "created");
});

test("Tab pool will not replace an unconfirmed creation in the same browser", async (test) => {
  const { newPool, calls, endpoints, targets } = await fixture(test, (command, socket, owned) => {
    if (command.method !== "Target.createTarget" || owned.has("created")) return false;
    owned.add("created");
    socket.disconnect();
    return true;
  });
  const pool = newPool();
  await assert.rejects(pool.withTab("active", () => assert.fail()), { kind: "disconnected" });
  await assert.rejects(pool.withTab("active", () => assert.fail()), {
    kind: "protocol", message: "AdsPower tab creation could not be confirmed. Restart the Profile before retrying.",
  });
  assert.equal(calls.filter(({ method }) => method === "Target.createTarget").length, 1);

  endpoints.set("active", { browserWs: secondary });
  targets.set(secondary, new Set(["created"]));
  await pool.withTab("active", async () => {});
  assert.equal(calls.filter(({ method }) => method === "Target.createTarget").length, 2);
});

test("Tab pool resolves a port-only debugger reply without sending the AdsPower API key", async (test) => {
  let url;
  const origin = await mockHttp(test, (request, response) => {
    assert.equal(request.url, "/json/version");
    assert.equal(request.headers.authorization, undefined);
    reply(response, { webSocketDebuggerUrl: url });
  });
  url = `${origin.replace(/^http:/, "ws:")}/devtools/browser/from-port`;
  const { newPool, endpoints, calls } = await fixture(test);
  endpoints.set("active", { debugPort: Number(new URL(origin).port) });
  await newPool().withTab("active", async () => {});
  assert.equal(calls[0].address, url);
});

test("dispose cancels the running tab operation and closes only its socket", async (test) => {
  const issued = Promise.withResolvers();
  const { newPool, calls, sockets } = await fixture(test, (command) => {
    if (command.method !== "Page.enable") return false;
    issued.resolve();
    return true;
  });
  const pool = newPool();
  const pending = pool.withTab("active", (tab) => tab.send("Page.enable"));
  await issued.promise;
  pool.dispose();
  await assert.rejects(pending, { kind: "cancelled" });
  assert.equal(sockets[0].closeCalls, 1);
  assert.deepEqual(calls.map(({ method }) => method), ["Target.createTarget", "Target.attachToTarget", "Page.enable"]);
});

test("cancellation keeps the Profile locked until bounded cleanup has finished", async (test) => {
  const issued = Promise.withResolvers();
  const cleanup = Promise.withResolvers();
  const { newPool, calls } = await fixture(test, (command, socket) => {
    if (command.method === "Page.enable") issued.resolve();
    else if (command.method === "Runtime.evaluate") cleanup.resolve(() => socket.reply(command, {}));
    else return false;
    return true;
  });
  const pool = newPool();
  const controller = new AbortController();
  const pending = pool.withTab("active", async (tab, signal) => {
    await assert.rejects(tab.send("Page.enable"), { kind: "cancelled" });
    assert.equal(signal.aborted, true);
    await tab.send("Runtime.evaluate", { expression: "fixture" }, { signal: AbortSignal.timeout(1_000) });
  }, controller.signal);
  await issued.promise;
  controller.abort();
  await assert.rejects(pending, { kind: "cancelled" });
  const next = pool.withTab("active", (tab) => tab.send("Runtime.enable"));
  const respond = await cleanup.promise;
  assert.equal(calls.at(-1).method, "Runtime.evaluate");
  respond();
  await next;
  assert.equal(calls.at(-1).method, "Runtime.enable");
});
