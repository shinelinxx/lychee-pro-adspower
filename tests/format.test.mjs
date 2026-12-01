import assert from "node:assert/strict";
import { lstat, mkdtemp, mkdir, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAssetResolver, mirrorImageToWorkspace } from "../server/assets.ts";
import { cleanMessage } from "../server/format.ts";
import { message } from "./mock-http.mjs";

const image = `lizhi-asset://${"a".repeat(64)}.png`;

test("formats source-backed block shapes, retains citations and assets, and gates thinking", async () => {
  const data = {
    ...message, nativeUrl: "https://gemini.google.com/app/example",
    blocks: [
      { kind: "markdown", text: "正文" },
      { kind: "thinking", text: "Optional summary" },
      { kind: "code", lang: "js", code: 'const fence = "```";' },
      { kind: "search", results: [{ title: "Result", url: "https://example.invalid/a", snippet: "Excerpt" }] },
      { kind: "citations", items: [{ title: "Citation", url: "https://example.invalid/c" }] },
      { kind: "artifact", type: "html", title: "Demo", source: "<p>Preview</p>" },
      { kind: "chart", engine: "echarts", title: "Chart", spec: { series: [] } },
      { kind: "diagram", engine: "mermaid", source: "flowchart LR\nA-->B" },
      { kind: "image", alt: "First", asset: { url: image } },
      { kind: "gallery", images: [{ url: image }, { url: "https://example.invalid/second.png" }] },
      { kind: "file", asset: { name: "Report", url: "https://example.invalid/file.pdf" } },
      { kind: "future", text: "Fallback text", private: "do not return" },
      { kind: "another", private: "do not return" },
    ],
  };
  const off = await cleanMessage(data, false, (url) => url === image ? "/verified/cache.png" : undefined);
  const on = await cleanMessage(data, true, () => undefined);
  for (const text of [
    "正文", "````js", "Excerpt", "https://example.invalid/c", "<p>Preview</p>", '"series": []',
    "flowchart LR", "Fallback text", "Unrecognized LycheePro response block",
  ]) assert.ok(off.text.includes(text), text);
  assert.equal(off.text.includes("Optional summary"), false);
  assert.equal(JSON.stringify(off.structuredContent).includes("Optional summary"), false);
  assert.equal(off.text.includes("do not return"), false);
  assert.ok(on.text.includes("Optional summary"));
  assert.equal(off.structuredContent.assets.length, 3);
  assert.equal(off.structuredContent.assets[0].path, "/verified/cache.png");
  assert.ok(off.text.includes("(/verified/cache.png)"));
  assert.equal(on.structuredContent.assets[0].url, image);
  assert.equal(on.structuredContent.assets[0].path, undefined);
  assert.equal(off.structuredContent.nativeUrl, data.nativeUrl);
});

test("separates quota notices, informational blocks and message failures", async () => {
  const info = await cleanMessage({ ...message, blocks: [{ kind: "error", info: true, message: "Info" }] }, false);
  const quota = await cleanMessage({
    ...message, status: "error", blocks: [{
      kind: "error", notice: "quota", message: "Quota exceeded", until: 1740000000000,
      link: { label: "Details", url: "https://example.invalid/" },
    }],
  }, false);
  const failed = await cleanMessage({ ...message, status: "error", blocks: [], error: "Wrong response" }, false);
  assert.equal(info.isError, false);
  assert.equal(quota.structuredContent.status, "quota");
  assert.equal(quota.isError, true);
  assert.match(quota.text, /Quota notice: Quota exceeded/);
  assert.match(quota.text, /2025-02-19T21:20:00.000Z/);
  assert.match(quota.text, /https:\/\/example.invalid/);
  assert.equal(failed.structuredContent.status, "error");
  assert.equal(failed.isError, true);
});

test("resolves only existing files inside the verified asset cache", async (test) => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-assets-test-"));
  test.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "assets");
  await mkdir(root);
  const genuine = image.slice("lizhi-asset://".length);
  const external = join(dir, "private");
  const link = `${"b".repeat(64)}.png`;
  await writeFile(join(root, genuine), "file");
  await writeFile(external, "outside");
  await symlink(external, join(root, link));
  const resolve = createAssetResolver(root);
  assert.equal(await resolve(image), await (await import("node:fs/promises")).realpath(join(root, genuine)));
  for (const url of [
    `lizhi-asset://${link}`, `lizhi-asset://${"c".repeat(64)}.png`,
    "lizhi-asset://../private", "lizhi-asset://%2e%2e/%2fprivate", "file:///etc/passwd",
  ]) assert.equal(await resolve(url), undefined);
});

test("mirrorImageToWorkspace copies cached image into .lychee-images safely and rejects traversal/symlinks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "lychee-mirror-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cacheDir = join(dir, "cache");
  const wsDir = join(dir, "workspace");
  const outsideDir = join(dir, "outside");
  await mkdir(cacheDir);
  await mkdir(wsDir);
  await mkdir(outsideDir);

  const safeName = `${"d".repeat(64)}.png`;
  const sourceFile = join(cacheDir, safeName);
  await writeFile(sourceFile, Buffer.from([0x89, 0x50, 0x4e, 0x47]));

  const mirrored = await mirrorImageToWorkspace(sourceFile, wsDir);
  assert.ok(mirrored);
  assert.equal(mirrored.relativePath, `.lychee-images/${safeName}`);
  const dstLstat = await lstat(mirrored.absolutePath);
  assert.equal(dstLstat.isSymbolicLink(), false);
  assert.equal(dstLstat.isFile(), true);
  // Same-volume mirroring prefers hardlink (same inode)
  const srcStat = await stat(sourceFile);
  assert.equal(dstLstat.ino, srcStat.ino);
  // Must never create or touch .gitignore
  await assert.rejects(() => stat(join(wsDir, ".gitignore")));

  // Reject unsafe filenames and relative paths
  assert.equal(await mirrorImageToWorkspace(join(cacheDir, ".hidden.png"), wsDir), undefined);
  assert.equal(await mirrorImageToWorkspace(join(cacheDir, "evil.sh"), wsDir), undefined);
  assert.equal(await mirrorImageToWorkspace("relative/a.png", wsDir), undefined);
  assert.equal(await mirrorImageToWorkspace(sourceFile, join(dir, "nonexistent")), undefined);

  // Reject symlink escape on .lychee-images directory (outside workspace)
  const symlinkWs = join(dir, "symlink-ws");
  await mkdir(symlinkWs);
  await symlink(outsideDir, join(symlinkWs, ".lychee-images"));
  assert.equal(await mirrorImageToWorkspace(sourceFile, symlinkWs), undefined);

  // ISS-010: reject workspace-internal symlink on .lychee-images directory
  const internalSymlinkWs = join(dir, "internal-symlink-ws");
  const internalSecret = join(internalSymlinkWs, "internal-secret");
  await mkdir(internalSecret, { recursive: true });
  await symlink(internalSecret, join(internalSymlinkWs, ".lychee-images"));
  assert.equal(await mirrorImageToWorkspace(sourceFile, internalSymlinkWs), undefined);
  assert.deepEqual(await readdir(internalSecret), []);

  // ISS-010: reject non-directory .lychee-images file
  const fileDirWs = join(dir, "file-dir-ws");
  await mkdir(fileDirWs);
  await writeFile(join(fileDirWs, ".lychee-images"), "not-a-dir");
  assert.equal(await mirrorImageToWorkspace(sourceFile, fileDirWs), undefined);

  // ISS-010: reject pre-existing symlink at target image path
  const fileSymlinkWs = join(dir, "file-symlink-ws");
  const fileSymlinkDir = join(fileSymlinkWs, ".lychee-images");
  await mkdir(fileSymlinkDir, { recursive: true });
  const outsideTarget = join(outsideDir, "target.png");
  await writeFile(outsideTarget, "outside");
  await symlink(outsideTarget, join(fileSymlinkDir, safeName));
  assert.equal(await mirrorImageToWorkspace(sourceFile, fileSymlinkWs), undefined);
});
