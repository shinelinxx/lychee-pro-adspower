import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import contribute from "../index.server.ts";
import { settingsSchema } from "../shared/settings.ts";
import { adspowerProfilesRpc, poolStatusRpc } from "../shared/status.ts";
import { mockHttp, reply } from "./mock-http.mjs";

test("adspower.profiles RPC lists read-only sanitized profiles without starting browsers", async (t) => {
  const seenUrls = [];
  const adspowerBaseUrl = await mockHttp(t, (req, res) => {
    seenUrls.push(req.url);
    if (req.url?.startsWith("/api/v1/user/list")) {
      return reply(res, {
        code: 0,
        data: {
          list: [
            {
              user_id: "prof_1",
              name: "Gemini Main",
              group_name: "AI",
              remark: "SECRET_REMARK",
              user_proxy_config: { proxy_password: "SECRET_PROXY_PASSWORD" },
              cookie: "SECRET_COOKIE",
            },
            {
              user_id: "prof_2",
              name: "Gemini Backup",
              group_name: "",
            },
          ],
        },
      });
    }
    return reply(res, { code: 0, data: { list: [] } });
  });

  const state = {
    status: "ready",
    values: settingsSchema.parse({ backendMode: "adspower-cdp", adspowerBaseUrl, adspowerProfileIds: "prof_1" }),
  };
  const handlers = new Map();
  const dispose = contribute({
    registerSettings: () => ({ read: async () => state }),
    addHook: () => () => {},
    handle(contract, callback) {
      handlers.set(contract, callback);
    },
  });
  t.after(() => dispose?.());

  const result = adspowerProfilesRpc.output.parse(await handlers.get(adspowerProfilesRpc)({}));
  assert.equal(result.state, "ok");
  assert.deepEqual(result.profiles, [
    { user_id: "prof_1", name: "Gemini Main", group_name: "AI" },
    { user_id: "prof_2", name: "Gemini Backup", group_name: "" },
  ]);
  // Ensure no sensitive fields leaked and browser/start was never called
  assert.doesNotMatch(JSON.stringify(result), /SECRET_/);
  assert.equal(seenUrls.some((u) => u.includes("/browser/start")), false);
});

test("dual-backend routing switches between adspower-cdp and lychee-http and reports empty allowlist clearly", async (t) => {
  const adspowerBaseUrl = await mockHttp(t, (req, res) => {
    if (req.url === "/api/v1/browser/local-active") {
      return reply(res, {
        code: 0,
        data: { list: [{ user_id: "prof_1", debug_port: 9222 }] },
      });
    }
    return reply(res, { code: 0, data: { list: [] } });
  });

  const lycheeBaseUrl = await mockHttp(t, (req, res) => {
    if (req.url === "/") return reply(res, { ok: true, endpoints: ["GET /accounts"] });
    if (req.url === "/accounts") {
      return reply(res, [{ id: "ext-1", platform: "claude", label: "Claude", enabled: true, status: "ready" }]);
    }
    return reply(res, []);
  });

  let state = {
    status: "ready",
    values: settingsSchema.parse({ backendMode: "adspower-cdp", adspowerBaseUrl, adspowerProfileIds: "" }),
  };
  const handlers = new Map();
  let openHook;
  const dispose = contribute({
    registerSettings: () => ({ read: async () => state }),
    addHook(_event, cb) {
      openHook = cb;
      return () => {};
    },
    handle(contract, callback) {
      handlers.set(contract, callback);
    },
  });
  t.after(() => dispose?.());

  // 1. adspower-cdp with empty allowlist
  const emptyPool = poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({}));
  assert.equal(emptyPool.state, "online");
  assert.equal(emptyPool.mode, "adspower-cdp");
  assert.deepEqual(emptyPool.accounts, []);

  // Verify lychee_accounts tool gives clear empty-allowlist message
  const injected = await openHook({ request: { background: false, purpose: "interactive", tools: [] } });
  const accountsTool = injected.tools.find((tool) => tool.name === "lychee_accounts");
  const toolRes = await accountsTool.execute({}, { signal: new AbortController().signal });
  assert.match(toolRes.text, /AdsPower 在线，但尚未配置白名单 Profile/);

  // 2. Switch to lychee-http
  state = {
    status: "ready",
    values: settingsSchema.parse({ backendMode: "lychee-http", baseUrl: lycheeBaseUrl }),
  };
  const httpPool = poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({}));
  assert.equal(httpPool.state, "online");
  assert.equal(httpPool.mode, "lychee-http");
  assert.equal(httpPool.accounts[0]?.id, "ext-1");

  // 3. adspower.profiles offline handling
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  state = {
    status: "ready",
    values: settingsSchema.parse({ backendMode: "adspower-cdp", adspowerBaseUrl: `http://127.0.0.1:${closedPort}` }),
  };
  const offlineProfiles = adspowerProfilesRpc.output.parse(await handlers.get(adspowerProfilesRpc)({}));
  assert.equal(offlineProfiles.state, "offline");
});
