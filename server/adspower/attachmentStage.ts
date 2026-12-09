import { constants } from "node:fs";
import { chmod, copyFile, mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { LycheeError } from "../errors.ts";
import { checkCancellation } from "./queue.ts";

export interface StagedAttachments {
  readonly dir?: string;
  readonly files: readonly string[];
  cleanup(): Promise<void>;
}

export type AttachmentStager = (
  files: readonly string[],
  signal?: AbortSignal,
) => Promise<StagedAttachments>;

export interface StageAttachmentsOptions {
  tempRoot?: string;
}

const stageDirPrefix = "lychee-pro-attach-";

/**
 * Build a safe, deterministic filename inside the isolated staging directory
 * while preserving the lowercase file extension so Chromium MIME detection
 * and Gemini's uploader continue to recognize the attachment type.
 */
export function buildStagedFilename(index: number, originalPath: string): string {
  const rawBase = basename(originalPath);
  const extMatch = /(\.[A-Za-z0-9]{1,12})$/.exec(rawBase);
  const ext = extMatch ? extMatch[1].toLowerCase() : "";
  const stemRaw = ext ? rawBase.slice(0, -ext.length) : rawBase;
  const safeStem = stemRaw
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^[._-]+|[._-]+$/g, "")
    .slice(0, 64) || "file";
  const prefix = String(index + 1).padStart(2, "0");
  return `${prefix}-${safeStem}${ext}`;
}

/**
 * Copy verified local attachments from Paseo daemon space into an isolated
 * `0o700` temporary directory under `os.tmpdir()` (`0o600` regular files,
 * never hard links) so external browser processes such as AdsPower Chromium
 * can read them even when source paths live inside macOS TCC-protected
 * directories (e.g. `~/Documents`, `~/Desktop`, `~/Downloads`, `~/Pictures`).
 */
export async function stageAttachmentsForBrowser(
  files: readonly string[],
  signal?: AbortSignal,
  options: StageAttachmentsOptions = {},
): Promise<StagedAttachments> {
  if (files.length === 0) {
    return { files: [], async cleanup() {} };
  }
  if (signal) checkCancellation(signal);

  const root = options.tempRoot ?? tmpdir();
  const rawStageDir = await mkdtemp(join(root, stageDirPrefix));
  let stageDir = rawStageDir;
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    await chmod(rawStageDir, 0o700);
    stageDir = await realpath(rawStageDir);
    const stagePrefix = stageDir.endsWith(sep) ? stageDir : `${stageDir}${sep}`;
    const stagedFiles: string[] = [];

    for (let i = 0; i < files.length; i++) {
      if (signal) checkCancellation(signal);
      const sourcePath = files[i]!;
      if (!isAbsolute(sourcePath)) {
        throw new LycheeError("attachment", "Attachments must use absolute paths on the Paseo daemon host.");
      }

      const resolvedSource = await realpath(sourcePath).catch(() => undefined);
      if (!resolvedSource) {
        throw new LycheeError("attachment", "An attachment is missing or is not accessible on the Paseo daemon host.");
      }
      const sourceInfo = await stat(resolvedSource).catch(() => undefined);
      if (!sourceInfo?.isFile()) {
        throw new LycheeError("attachment", "An attachment is missing or is not a regular file on the Paseo daemon host.");
      }

      const filename = buildStagedFilename(i, sourcePath);
      const destPath = resolve(stageDir, filename);
      if (!destPath.startsWith(stagePrefix) || destPath === stageDir) {
        throw new LycheeError("attachment", "Failed to prepare a safe staging path for an attachment.");
      }

      try {
        await copyFile(resolvedSource, destPath, constants.COPYFILE_EXCL);
        await chmod(destPath, 0o600);
      } catch (error) {
        if (error instanceof LycheeError) throw error;
        throw new LycheeError("attachment", "Failed to stage an attachment for browser upload.");
      }
      stagedFiles.push(destPath);
    }

    return {
      dir: stageDir,
      files: stagedFiles,
      cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
