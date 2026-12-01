import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LocalStore } from "../server/adspower/store.ts";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "lychee-store-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("LocalStore persists conversations and messages atomically across restarts", async () => {
  await withTempDir(async (dir) => {
    const store1 = new LocalStore(dir);
    await store1.appendTurn({
      conversationId: "conv_1",
      profileId: "profA",
      nativeUrl: "https://gemini.google.com/app/thread1",
      userMessage: {
        id: "m_u1",
        role: "user",
        conversationId: "conv_1",
        platform: "gemini",
        accountId: "profA",
        status: "ok",
        createdAt: 1000,
        blocks: [{ kind: "text", text: "Hello Gemini" }],
      },
      assistantMessage: {
        id: "m_a1",
        role: "assistant",
        conversationId: "conv_1",
        platform: "gemini",
        accountId: "profA",
        nativeUrl: "https://gemini.google.com/app/thread1",
        status: "ok",
        createdAt: 1001,
        blocks: [{ kind: "markdown", markdown: "Hi there!" }],
      },
    });

    const store2 = new LocalStore(dir);
    const convs = await store2.listConversations();
    assert.equal(convs.length, 1);
    assert.equal(convs[0].id, "conv_1");
    assert.equal(convs[0].title, "Hello Gemini");
    assert.equal(convs[0].nativeThreads.profA, "https://gemini.google.com/app/thread1");

    const msgs = await store2.getMessages("conv_1");
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].blocks[0].markdown, "Hi there!");
  });
});

test("LocalStore saves assets with SHA-256 naming and blocks path traversal / symlink escapes", async () => {
  await withTempDir(async (dir) => {
    const store = new LocalStore(dir);
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const saved = await store.saveAsset(pngBytes, "image/png");
    assert.match(saved.url, /^lizhi-asset:\/\/[a-f0-9]{64}\.png$/);
    assert.equal(await store.resolveAssetPath(saved.url), saved.path);

    // Reject path traversal strings
    assert.equal(await store.resolveAssetPath("lizhi-asset://../conversations.json"), undefined);
    assert.equal(await store.resolveAssetPath("../../etc/passwd"), undefined);

    // Create a secret file outside assets/ and symlink it inside assets/
    const outsideFile = join(dir, "secret.txt");
    await writeFile(outsideFile, "TOP_SECRET", "utf8");
    const escapedLink = join(store.assetsDir, `${"a".repeat(64)}.png`);
    await symlink(outsideFile, escapedLink);

    // realpath containment check must reject symlink escaping assetsDir
    assert.equal(await store.resolveAssetPath(`lizhi-asset://${"a".repeat(64)}.png`), undefined);
    assert.equal(await store.verifyContainedFile(escapedLink), undefined);
  });
});

test("LocalStore reports invalid_json on corrupt conversations.json", async () => {
  await withTempDir(async (dir) => {
    const store = new LocalStore(dir);
    await writeFile(store.conversationsFile, "{not-valid-json", "utf8");
    await assert.rejects(
      () => store.listConversations(),
      (err) => err?.kind === "invalid_json",
    );
  });
});
