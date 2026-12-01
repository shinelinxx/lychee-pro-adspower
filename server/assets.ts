import { randomUUID } from "node:crypto";
import { copyFile, link, lstat, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";

export interface Asset {
  kind: "image" | "file";
  url: string;
  label?: string;
  path?: string;
  workspacePath?: string;
}

export interface MirroredWorkspaceAsset {
  relativePath: string;
  absolutePath: string;
}

const workspaceImagesDirName = ".lychee-images";
const safeImageFilenamePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.(?:png|jpg|jpeg|webp|gif|avif|svg)$/i;

function isStrictlyInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Mirror a cached image file into `<workspaceCwd>/.lychee-images/<safeFilename>`
 * so Paseo clients can render it via standard relative Markdown image syntax.
 * Never modifies `.gitignore`; rejects path traversal and symlink escapes; returns
 * `undefined` on any error so callers degrade gracefully to the plugin cache path.
 */
export async function mirrorImageToWorkspace(
  sourcePath: string,
  workspaceCwd: string,
): Promise<MirroredWorkspaceAsset | undefined> {
  if (!sourcePath || !workspaceCwd || !isAbsolute(sourcePath) || !isAbsolute(workspaceCwd)) {
    return undefined;
  }
  const filename = basename(sourcePath);
  if (!safeImageFilenamePattern.test(filename) || filename.includes("..")) {
    return undefined;
  }

  try {
    const cwdReal = await realpath(workspaceCwd);
    if (!(await stat(cwdReal)).isDirectory()) return undefined;

    const sourceReal = await realpath(sourcePath);
    if (!(await stat(sourceReal)).isFile()) return undefined;

    const targetDir = join(cwdReal, workspaceImagesDirName);
    const existingDir = await lstat(targetDir).catch(() => undefined);
    if (existingDir) {
      if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) return undefined;
    } else {
      await mkdir(targetDir, { recursive: true });
    }
    const targetDirReal = await realpath(targetDir);
    if (targetDirReal !== targetDir || !isStrictlyInside(cwdReal, targetDirReal)) return undefined;

    const targetPath = join(targetDirReal, filename);
    if (!isStrictlyInside(targetDirReal, targetPath)) return undefined;

    const existing = await lstat(targetPath).catch(() => undefined);
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isFile()) return undefined;
    } else {
      const tempPath = join(targetDirReal, `.${filename}.${randomUUID()}.tmp`);
      try {
        try {
          await link(sourceReal, tempPath);
        } catch {
          await copyFile(sourceReal, tempPath);
        }
        await rename(tempPath, targetPath);
      } catch {
        await rm(tempPath, { force: true }).catch(() => {});
        return undefined;
      }
    }

    const finalInfo = await lstat(targetPath);
    if (finalInfo.isSymbolicLink() || !finalInfo.isFile()) return undefined;
    const finalReal = await realpath(targetPath);
    if (finalReal !== targetPath || !isStrictlyInside(targetDirReal, finalReal)) {
      return undefined;
    }
    return {
      relativePath: `${workspaceImagesDirName}/${filename}`,
      absolutePath: finalReal,
    };
  } catch {
    return undefined;
  }
}

export function displayUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\s\u0000-\u001f\u007f<>]/u.test(value)) return;
  if (value.startsWith("lizhi-asset://")) return value;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return undefined;
  }
}

export function createAssetResolver(root: string) {
  return async (url: string): Promise<string | undefined> => {
    const match = /^lizhi-asset:\/\/([a-f0-9]{64}\.[a-z0-9]{1,8})\/?$/.exec(url);
    if (!match) return;
    try {
      const cache = await realpath(root);
      const candidate = await realpath(join(cache, match[1]));
      const local = relative(cache, candidate);
      if (!local || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return;
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // The reference remains usable in LycheePro when the daemon cannot resolve its cache.
      return undefined;
    }
  };
}

const pluginAssetResolver = createAssetResolver(join(homedir(), ".paseo", "plugin-data", "lychee-pro", "assets"));
const macResolver = createAssetResolver(join(homedir(), "Library/Application Support/荔枝Pro/lizhi/assets"));
export const resolveAsset = async (url: string) =>
  (await pluginAssetResolver(url)) ?? (process.platform === "darwin" ? await macResolver(url) : undefined);
