import assert from "node:assert/strict";
import test from "node:test";
import {
  buildLycheePillMenuItems,
  isEligiblePillAgent,
  LYCHEE_PILL_ICON,
  LYCHEE_PILL_ID,
  LYCHEE_PILL_LABEL,
  LYCHEE_PILL_TITLE,
  registerLycheeComposerPills,
} from "../client/pills.ts";
import { applyComposerDirective } from "../shared/commands.ts";

function flushMicrotasks() {
  return new Promise((resolve) => setImmediate(resolve));
}

test("isEligiblePillAgent filters foreground active agents with a valid workspaceId", () => {
  assert.equal(
    isEligiblePillAgent({ id: "a1", workspaceId: "ws1", background: false, archivedAt: null }),
    true,
  );
  assert.equal(isEligiblePillAgent({ id: "a2", workspaceId: "ws1" }), true);
  assert.equal(isEligiblePillAgent(null), false);
  assert.equal(isEligiblePillAgent(undefined), false);
  assert.equal(isEligiblePillAgent({ id: "", workspaceId: "ws1" }), false);
  assert.equal(isEligiblePillAgent({ id: "a3", workspaceId: "ws1", background: true }), false);
  assert.equal(
    isEligiblePillAgent({ id: "a4", workspaceId: "ws1", archivedAt: "2026-12-01T10:00:00Z" }),
    false,
  );
  assert.equal(isEligiblePillAgent({ id: "a5", workspaceId: undefined }), false);
  assert.equal(isEligiblePillAgent({ id: "a6", workspaceId: "   " }), false);
});

test("buildLycheePillMenuItems wires prompt directives, separator, 0-token accounts screen, and settings", async () => {
  let prompt = "已有草稿";
  const focusCalls = [];
  const sentMessages = [];
  const openedScreens = [];
  const openedSettings = [];

  const mockClient = {
    composers({ agentId }) {
      if (agentId !== "agent-1") return [];
      return [
        {
          get prompt() {
            return prompt;
          },
          setPrompt(next) {
            prompt = next;
          },
          async focus(opts) {
            focusCalls.push(opts);
          },
        },
      ];
    },
    openScreen(input) {
      openedScreens.push(input);
    },
    openSettings(screenId) {
      openedSettings.push(screenId);
    },
    paseo: {
      agents: {
        ref(agentId) {
          return {
            async send(text) {
              sentMessages.push({ agentId, text });
            },
          };
        },
      },
    },
  };

  const items = buildLycheePillMenuItems(mockClient, "agent-1");
  assert.deepEqual(
    items.map((item) => (item.kind === "separator" ? `sep:${item.id}` : `${item.id}:${item.title}`)),
    [
      "ask:用 Gemini 问答",
      "search:Gemini 联网搜索",
      "image:Gemini 生图 / P图",
      "review:请 Gemini 二审",
      "sep:sep-tools",
      "accounts:查看账号池状态",
      "settings:打开 LycheePro 设置",
    ],
  );

  // Trigger each prompt directive item
  const byId = new Map(items.filter((i) => i.kind === "item").map((i) => [i.id, i]));
  await byId.get("ask").behavior.onPress();
  assert.equal(prompt, applyComposerDirective("已有草稿", "ask"));
  assert.deepEqual(focusCalls.at(-1), {
    selection: { start: prompt.length, end: prompt.length },
  });

  await byId.get("search").behavior.onPress();
  assert.equal(prompt, applyComposerDirective("已有草稿", "search"));

  await byId.get("image").behavior.onPress();
  assert.equal(prompt, applyComposerDirective("已有草稿", "image"));

  await byId.get("review").behavior.onPress();
  assert.equal(prompt, applyComposerDirective("已有草稿", "review"));

  // Trigger accounts (0-Token openScreen, must NOT send an Agent message) & settings
  await byId.get("accounts").behavior.onPress();
  assert.deepEqual(openedScreens, [{ screenId: "accounts" }]);
  assert.deepEqual(sentMessages, []);

  await byId.get("settings").behavior.onPress();
  assert.deepEqual(openedSettings, ["connection"]);

  // Missing composer is a safe no-op
  const emptyItems = buildLycheePillMenuItems(mockClient, "agent-missing");
  const askMissing = emptyItems.find((i) => i.kind === "item" && i.id === "ask");
  await askMissing.behavior.onPress();
});

test("registerLycheeComposerPills subscribes, short-circuits streaming updates, reconciles, and cleans up", async () => {
  const added = [];
  const removed = [];
  let listOptions = null;
  let observer = null;
  let observerUnsubscribed = 0;
  let subscriptionReleased = 0;

  const mockClient = {
    addComposerPill(contribution) {
      const record = { contribution, removed: false };
      added.push(record);
      return {
        update() {},
        remove() {
          if (!record.removed) {
            record.removed = true;
            removed.push(`${contribution.workspaceId}:${contribution.agentId}`);
          }
        },
      };
    },
    composers() {
      return [];
    },
    openScreen() {},
    openSettings() {},
    paseo: {
      agents: {
        async list(options) {
          listOptions = options;
          return {
            entries: [
              { agent: { id: "fg-1", workspaceId: "ws-1", background: false, archivedAt: null } },
              { agent: { id: "bg-1", workspaceId: "ws-1", background: true, archivedAt: null } },
              { agent: { id: "arc-1", workspaceId: "ws-1", background: false, archivedAt: "2026-12-01" } },
              { agent: { id: "no-ws", workspaceId: undefined, background: false, archivedAt: null } },
            ],
            subscription: {
              subscribe(nextObserver) {
                observer = nextObserver;
                return () => {
                  observerUnsubscribed += 1;
                };
              },
              async release() {
                subscriptionReleased += 1;
              },
            },
          };
        },
        ref() {
          return { async send() {} };
        },
      },
    },
  };

  const cleanup = registerLycheeComposerPills(mockClient);
  await flushMicrotasks();

  assert.equal(listOptions.scope, "active");
  assert.deepEqual(listOptions.subscribe, {});
  assert.equal(listOptions.signal.aborted, false);

  // Only fg-1 registered
  assert.equal(added.length, 1);
  assert.equal(added[0].contribution.id, LYCHEE_PILL_ID);
  assert.equal(added[0].contribution.workspaceId, "ws-1");
  assert.equal(added[0].contribution.agentId, "fg-1");
  assert.equal(added[0].contribution.button.title, LYCHEE_PILL_TITLE);
  assert.equal(added[0].contribution.button.label, LYCHEE_PILL_LABEL);
  assert.equal(added[0].contribution.button.icon, LYCHEE_PILL_ICON);
  assert.equal(added[0].contribution.button.behavior.kind, "menu");

  // Streaming status update for same agent + workspaceId short-circuits (no rebuild)
  observer.update({
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: { id: "fg-1", workspaceId: "ws-1", background: false, archivedAt: null },
    },
  });
  assert.equal(added.length, 1);
  assert.equal(removed.length, 0);

  // New foreground agent arrives
  observer.update({
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: { id: "fg-2", workspaceId: "ws-2", background: false, archivedAt: null },
    },
  });
  assert.equal(added.length, 2);
  assert.equal(added[1].contribution.agentId, "fg-2");

  // Agent archived -> pill removed
  observer.update({
    type: "agent_update",
    payload: {
      kind: "upsert",
      agent: { id: "fg-2", workspaceId: "ws-2", background: false, archivedAt: "2026-12-01T12:00:00Z" },
    },
  });
  assert.deepEqual(removed, ["ws-2:fg-2"]);

  // Snapshot reconciliation adds fg-3 and removes fg-1 if absent
  observer.snapshot({
    entries: [
      { agent: { id: "fg-3", workspaceId: "ws-3", background: false, archivedAt: null } },
    ],
  });
  assert.equal(added.length, 3);
  assert.equal(added[2].contribution.agentId, "fg-3");
  assert.deepEqual(removed, ["ws-2:fg-2", "ws-1:fg-1"]);

  // Cleanup aborts, unsubscribes, releases subscription, and removes remaining pills
  cleanup();
  cleanup(); // idempotent
  assert.equal(listOptions.signal.aborted, true);
  assert.equal(observerUnsubscribed, 1);
  assert.equal(subscriptionReleased, 1);
  assert.deepEqual(removed, ["ws-2:fg-2", "ws-1:fg-1", "ws-3:fg-3"]);
});

test("registerLycheeComposerPills releases late-resolving subscription without adding pills after cleanup", async () => {
  let resolveList;
  let addedCount = 0;
  let releasedCount = 0;

  const mockClient = {
    addComposerPill() {
      addedCount += 1;
      return { update() {}, remove() {} };
    },
    composers() {
      return [];
    },
    openScreen() {},
    openSettings() {},
    paseo: {
      agents: {
        list() {
          return new Promise((resolve) => {
            resolveList = resolve;
          });
        },
        ref() {
          return { async send() {} };
        },
      },
    },
  };

  const cleanup = registerLycheeComposerPills(mockClient);
  cleanup();

  resolveList({
    entries: [{ agent: { id: "fg-late", workspaceId: "ws-1" } }],
    subscription: {
      subscribe() {
        return () => {};
      },
      async release() {
        releasedCount += 1;
      },
    },
  });
  await flushMicrotasks();

  assert.equal(addedCount, 0);
  assert.equal(releasedCount, 1);
});
