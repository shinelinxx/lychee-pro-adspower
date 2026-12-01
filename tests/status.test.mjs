import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import contribute from "../index.server.ts";
import { settingsSchema } from "../shared/settings.ts";
import { poolStatusRpc } from "../shared/status.ts";
import { mockHttp, reply } from "./mock-http.mjs";

test("host RPC observes saved configuration and separates online, empty, offline and request failures", async (test) => {
  let payload = [];
  let badHealth = false;
  let badAccounts = false;
  const baseUrl = await mockHttp(test, (request, response) => {
    if (request.url === "/") {
      return reply(response, { ok: !badHealth, endpoints: ["GET /accounts"] });
    }
    return reply(response, badAccounts ? { private: "error detail" } : payload, badAccounts ? 502 : 200);
  });
  let state = { status: "ready", values: settingsSchema.parse({ backendMode: "lychee-http", baseUrl }) };
  const handlers = new Map();
  const cleanup = contribute({
    registerSettings: () => ({ read: async () => state }),
    addHook: () => () => {},
    handle(contract, callback) {
      handlers.set(contract, callback);
    },
  });
  test.after(() => cleanup?.());
  async function invoke() {
    return poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({}));
  }

  assert.deepEqual(await invoke(), {
    state: "online", mode: "lychee-http", health: { ok: true, endpoints: ["GET /accounts"] }, accounts: [],
  });
  payload = [{
    id: "sample", label: "Sample", platform: "gemini", enabled: true, status: "cooldown",
    cooldownUntil: 1740000000000, proxy: "private", identity: "private",
  }];
  const online = await invoke();
  assert.equal(online.accounts[0].status, "cooldown");
  assert.equal(online.accounts[0].identity, undefined);
  assert.equal(online.accounts[0].proxy, undefined);
  badAccounts = true;
  const unavailable = await invoke();
  assert.equal(unavailable.state, "error");
  assert.equal(unavailable.health.ok, true);
  assert.equal(unavailable.error.httpStatus, 502);
  assert.doesNotMatch(unavailable.error.message, /private/);
  badHealth = true;
  assert.equal((await invoke()).error.kind, "protocol");

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  state = { status: "ready", values: settingsSchema.parse({ backendMode: "lychee-http", baseUrl: `http://localhost:${port}` }) };
  assert.equal((await invoke()).state, "offline");
  state = { status: "invalid" };
  assert.equal((await invoke()).error.kind, "configuration");
});
