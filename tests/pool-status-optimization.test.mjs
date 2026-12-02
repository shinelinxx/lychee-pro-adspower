import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import contribute from "../index.server.ts";
import {
  buildPoolStatusQueryKey,
  derivePoolRefreshView,
  summarizeAccountCounts,
} from "../client/poolStatusModel.ts";
import { settingsSchema } from "../shared/settings.ts";
import { poolStatusRpc } from "../shared/status.ts";
import { mockHttp, reply } from "./mock-http.mjs";

test("AdsPower poolStatusRpc and lychee_accounts issue at most one local-active request per refresh", async (t) => {
  const seenPaths = [];
  const adspowerBaseUrl = await mockHttp(t, (req, res) => {
    seenPaths.push(req.url ?? "");
    if (req.url === "/api/v1/browser/local-active") {
      return reply(res, {
        code: 0,
        data: { list: [{ user_id: "prof_ready", debug_port: 9222 }] },
      });
    }
    return reply(res, { code: 0, data: { list: [] } });
  });

  const state = {
    status: "ready",
    values: settingsSchema.parse({
      backendMode: "adspower-cdp",
      adspowerBaseUrl,
      adspowerProfileIds: "prof_ready, prof_sleep",
    }),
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

  // 1. poolStatusRpc refresh -> exactly 1 local-active call, never /browser/start
  seenPaths.length = 0;
  const rpcResult = poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({}));
  assert.equal(seenPaths.length, 1);
  assert.equal(seenPaths[0], "/api/v1/browser/local-active");
  assert.equal(rpcResult.state, "online");
  assert.equal(rpcResult.mode, "adspower-cdp");
  assert.deepEqual(
    rpcResult.accounts.map((a) => [a.id, a.status]),
    [
      ["prof_ready", "ready"],
      ["prof_sleep", "sleeping"],
    ],
  );

  // 2. lychee_accounts tool -> also reuses the single local-active call
  const injected = await openHook({ request: { background: false, purpose: "interactive", tools: [] } });
  const accountsTool = injected.tools.find((tool) => tool.name === "lychee_accounts");
  seenPaths.length = 0;
  const toolReply = await accountsTool.execute({}, { signal: new AbortController().signal });
  assert.equal(seenPaths.length, 1);
  assert.equal(seenPaths[0], "/api/v1/browser/local-active");
  assert.match(toolReply.text, /prof_ready/);
  assert.match(toolReply.text, /prof_sleep/);
});

test("AdsPower poolStatusRpc still detects offline when allowlist is empty and reports empty online in 1 request", async (t) => {
  const seenPaths = [];
  const adspowerBaseUrl = await mockHttp(t, (req, res) => {
    seenPaths.push(req.url ?? "");
    return reply(res, { code: 0, data: { list: [] } });
  });

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const closedPort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  let state = {
    status: "ready",
    values: settingsSchema.parse({
      backendMode: "adspower-cdp",
      adspowerBaseUrl,
      adspowerProfileIds: "",
    }),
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

  // Online with empty allowlist: exactly 1 local-active probe
  const onlineEmpty = poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({}));
  assert.equal(seenPaths.length, 1);
  assert.equal(seenPaths[0], "/api/v1/browser/local-active");
  assert.equal(onlineEmpty.state, "online");
  assert.deepEqual(onlineEmpty.accounts, []);

  // Offline with empty allowlist: must NOT short-circuit to online
  state = {
    status: "ready",
    values: settingsSchema.parse({
      backendMode: "adspower-cdp",
      adspowerBaseUrl: `http://127.0.0.1:${closedPort}`,
      adspowerProfileIds: "",
    }),
  };
  const offlineEmpty = poolStatusRpc.output.parse(await handlers.get(poolStatusRpc)({}));
  assert.equal(offlineEmpty.state, "offline");
  assert.equal(offlineEmpty.mode, "adspower-cdp");
});

test("buildPoolStatusQueryKey isolates cache across host, revision, backendMode, and allowlist changes", () => {
  const baseValues = {
    backendMode: "adspower-cdp",
    adspowerBaseUrl: "http://127.0.0.1:50325",
    adspowerProfileIds: "prof_1",
    baseUrl: "http://127.0.0.1:17322",
  };

  const keyHostA = buildPoolStatusQueryKey("host-a", {
    status: "ready",
    revision: "rev-1",
    values: baseValues,
  });
  const keyHostB = buildPoolStatusQueryKey("host-b", {
    status: "ready",
    revision: "rev-1",
    values: baseValues,
  });
  const keyRev2 = buildPoolStatusQueryKey("host-a", {
    status: "ready",
    revision: "rev-2",
    values: baseValues,
  });
  const keyAllowlistChanged = buildPoolStatusQueryKey("host-a", {
    status: "ready",
    revision: "rev-1",
    values: { ...baseValues, adspowerProfileIds: "prof_1, prof_2" },
  });
  const keyBackendChanged = buildPoolStatusQueryKey("host-a", {
    status: "ready",
    revision: "rev-1",
    values: { ...baseValues, backendMode: "lychee-http" },
  });

  assert.notDeepEqual(keyHostA, keyHostB);
  assert.notDeepEqual(keyHostA, keyRev2);
  assert.notDeepEqual(keyHostA, keyAllowlistChanged);
  assert.notDeepEqual(keyHostA, keyBackendChanged);
});

test("derivePoolRefreshView and summarizeAccountCounts expose last updated time and stale error warnings", () => {
  const loading = derivePoolRefreshView({
    data: undefined,
    isPending: true,
    isFetching: true,
    isError: false,
    dataUpdatedAt: 0,
  });
  assert.equal(loading.showInitialLoading, true);
  assert.equal(loading.fatalError, undefined);
  assert.equal(loading.staleWarning, undefined);

  const initialErr = derivePoolRefreshView({
    data: undefined,
    isPending: false,
    isFetching: false,
    isError: true,
    dataUpdatedAt: 0,
  });
  assert.equal(initialErr.showInitialLoading, false);
  assert.match(initialErr.fatalError ?? "", /无法向 Paseo daemon/);
  assert.equal(initialErr.staleWarning, undefined);

  const cachedOnline = {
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
  };

  const ts = 1796137884000;
  const okView = derivePoolRefreshView({
    data: cachedOnline,
    isPending: false,
    isFetching: false,
    isError: false,
    dataUpdatedAt: ts,
  });
  assert.equal(okView.showInitialLoading, false);
  assert.equal(okView.staleWarning, undefined);
  assert.match(okView.lastUpdatedText ?? "", /最近成功更新：/);

  const staleAfterFailedRefresh = derivePoolRefreshView({
    data: cachedOnline,
    isPending: false,
    isFetching: false,
    isError: true,
    dataUpdatedAt: ts,
  });
  assert.equal(staleAfterFailedRefresh.fatalError, undefined);
  assert.match(staleAfterFailedRefresh.staleWarning ?? "", /可能已过期/);
  assert.match(staleAfterFailedRefresh.lastUpdatedText ?? "", /最近成功更新：/);

  const counts = summarizeAccountCounts(cachedOnline.accounts);
  assert.match(counts, /1 可用 \/ 共 5 个账号/);
  assert.match(counts, /休眠 1/);
  assert.match(counts, /冷却 1/);
  assert.match(counts, /需登录 1/);
  assert.match(counts, /已禁用 1/);
});
