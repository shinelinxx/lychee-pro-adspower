import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { buildStagedFilename, stageAttachmentsForBrowser } from "../server/adspower/attachmentStage.ts";
import { LycheeError } from "../server/errors.ts";

test("buildStagedFilename sanitizes names, preserves lowercase extension, and disambiguates duplicates", () => {
  assert.equal(buildStagedFilename(0, "/Users/test/Documents/Photo 01.JPG"), "01-Photo_01.jpg");
  assert.equal(buildStagedFilename(1, "/Users/test/Documents/婚纱照_主图.JPEG"), "02-file.jpeg");
  assert.equal(buildStagedFilename(2, "/tmp/dir1/same.png"), "03-same.png");
  assert.equal(buildStagedFilename(3, "/tmp/dir2/same.png"), "04-same.png");
  assert.equal(buildStagedFilename(4, "/tmp/../../weird..name"), "05-weird.name");
});

test("stageAttachmentsForBrowser copies bytes into isolated 0o700 dir with 0o600 files (no hard links) and cleans up idempotently", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lychee-stage-src-"));
  const tempRoot = await mkdtemp(join(tmpdir(), "lychee-stage-root-"));
  try {
    const dirA = join(workDir, "a");
    const dirB = join(workDir, "b");
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });

    const src1 = join(dirA, "photo.JPG");
    const src2 = join(dirB, "photo.JPG");
    const linkSrc = join(workDir, "alias.webp");
    const bytes1 = Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x01, 0x02, 0x03]);
    const bytes2 = Buffer.from("second-image-payload");
    await writeFile(src1, bytes1);
    await writeFile(src2, bytes2);
    await symlink(src1, linkSrc);

    const staged = await stageAttachmentsForBrowser([src1, src2, linkSrc], undefined, { tempRoot });
    assert.equal(staged.files.length, 3);
    assert.ok(staged.dir);

    const dirInfo = await lstat(staged.dir);
    assert.equal(dirInfo.isDirectory(), true);
    assert.equal(dirInfo.mode & 0o777, 0o700);

    // Distinct filenames even when source basenames collide
    assert.equal(basename(staged.files[0]), "01-photo.jpg");
    assert.equal(basename(staged.files[1]), "02-photo.jpg");
    assert.equal(basename(staged.files[2]), "03-alias.webp");

    // Regular copied files (0o600, not symlinks, not hard links)
    const src1Stat = await stat(src1);
    const dst1Lstat = await lstat(staged.files[0]);
    const dst3Lstat = await lstat(staged.files[2]);
    assert.equal(dst1Lstat.isFile(), true);
    assert.equal(dst1Lstat.isSymbolicLink(), false);
    assert.equal(dst1Lstat.mode & 0o777, 0o600);
    assert.equal(dst1Lstat.nlink, 1);
    assert.notEqual(dst1Lstat.ino, src1Stat.ino);
    assert.equal(dst3Lstat.isFile(), true);
    assert.equal(dst3Lstat.isSymbolicLink(), false);

    assert.deepEqual(await readFile(staged.files[0]), bytes1);
    assert.deepEqual(await readFile(staged.files[1]), bytes2);
    assert.deepEqual(await readFile(staged.files[2]), bytes1);

    await staged.cleanup();
    await staged.cleanup(); // idempotent
    await assert.rejects(() => stat(staged.dir));
    assert.deepEqual(await readdir(tempRoot), []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test("stageAttachmentsForBrowser rejects invalid inputs/aborts and leaves zero leaked temp directories", async () => {
  const workDir = await mkdtemp(join(tmpdir(), "lychee-stage-err-"));
  const tempRoot = await mkdtemp(join(tmpdir(), "lychee-stage-err-root-"));
  try {
    const validFile = join(workDir, "ok.jpg");
    const subDir = join(workDir, "nested");
    const brokenLink = join(workDir, "broken.jpg");
    await writeFile(validFile, "ok");
    await mkdir(subDir);
    await symlink(join(workDir, "missing-target.jpg"), brokenLink);

    // Relative path
    await assert.rejects(
      () => stageAttachmentsForBrowser(["relative/photo.jpg"], undefined, { tempRoot }),
      (err) => err instanceof LycheeError && err.kind === "attachment",
    );
    assert.deepEqual(await readdir(tempRoot), []);

    // Directory after a valid file -> cleans up partial staging dir
    await assert.rejects(
      () => stageAttachmentsForBrowser([validFile, subDir], undefined, { tempRoot }),
      (err) => err instanceof LycheeError && err.kind === "attachment",
    );
    assert.deepEqual(await readdir(tempRoot), []);

    // Broken symlink after a valid file -> cleans up partial staging dir
    await assert.rejects(
      () => stageAttachmentsForBrowser([validFile, brokenLink], undefined, { tempRoot }),
      (err) => err instanceof LycheeError && err.kind === "attachment",
    );
    assert.deepEqual(await readdir(tempRoot), []);

    // Pre-aborted signal -> creates nothing
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(
      () => stageAttachmentsForBrowser([validFile], ac.signal, { tempRoot }),
      (err) => err instanceof LycheeError && err.kind === "cancelled",
    );
    assert.deepEqual(await readdir(tempRoot), []);

    // Empty array -> no-op
    const empty = await stageAttachmentsForBrowser([], undefined, { tempRoot });
    assert.deepEqual(empty.files, []);
    await empty.cleanup();
    assert.deepEqual(await readdir(tempRoot), []);
  } finally {
    await rm(workDir, { recursive: true, force: true });
    await rm(tempRoot, { recursive: true, force: true });
  }
});
