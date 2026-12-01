import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import { conversationSchema, messageSchema, type Conversation, type LycheeMessage } from "../../shared/protocol.ts";
import { LycheeError } from "../errors.ts";
import { SerialQueue } from "./queue.ts";

const maxConversations = 200;
const defaultDataDir = join(homedir(), ".paseo", "plugin-data", "lychee-pro");

const mimeToExt: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
};

const allowedExtensions = new Set(["png", "jpg", "jpeg", "webp", "gif", "avif", "svg", "pdf", "bin"]);
const assetUrlPattern = /^lizhi-asset:\/\/([a-f0-9]{64}\.[a-z0-9]{1,8})\/?$/;

const persistedStoreSchema = z.object({
  version: z.literal(1),
  conversations: z.array(conversationSchema),
  messages: z.record(z.string(), z.array(messageSchema)),
});

type PersistedStore = z.infer<typeof persistedStoreSchema>;

export interface StoredAsset {
  url: string;
  path: string;
  filename: string;
}

export interface AppendTurnInput {
  conversationId?: string;
  title?: string;
  profileId: string;
  nativeUrl?: string;
  userMessage: LycheeMessage;
  assistantMessage: LycheeMessage;
}

function sortTime(value: number | string) {
  return typeof value === "number" ? value : Date.parse(value) || 0;
}

function emptyStore(): PersistedStore {
  return { version: 1, conversations: [], messages: {} };
}

function normalizeExtension(mimeOrExt?: string): string {
  if (!mimeOrExt) return "png";
  const lower = mimeOrExt.trim().toLowerCase().split(";")[0]?.trim() ?? "";
  if (mimeToExt[lower]) return mimeToExt[lower];
  const stripped = lower.replace(/^\./, "");
  if (allowedExtensions.has(stripped)) return stripped === "jpeg" ? "jpg" : stripped;
  return "bin";
}

function defaultTitle(prompt: string): string {
  const compact = prompt.replace(/\s+/g, " ").trim();
  if (!compact) return "Gemini conversation";
  return compact.length > 60 ? `${compact.slice(0, 57)}...` : compact;
}

export function isPathInside(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export class LocalStore {
  readonly dataDir: string;
  readonly assetsDir: string;
  readonly conversationsFile: string;
  private readonly writeQueue = new SerialQueue();
  private cache?: PersistedStore;

  constructor(dataDir = defaultDataDir) {
    this.dataDir = dataDir;
    this.assetsDir = join(dataDir, "assets");
    this.conversationsFile = join(dataDir, "conversations.json");
  }

  async listConversations(signal?: AbortSignal): Promise<Conversation[]> {
    const data = await this.load(signal);
    return [...data.conversations]
      .sort((a, b) => sortTime(b.updatedAt) - sortTime(a.updatedAt))
      .map((entry) => ({ ...entry, nativeThreads: { ...entry.nativeThreads } }));
  }

  async getConversation(conversationId: string, signal?: AbortSignal): Promise<Conversation | undefined> {
    const data = await this.load(signal);
    const found = data.conversations.find((entry) => entry.id === conversationId);
    return found ? { ...found, nativeThreads: { ...found.nativeThreads } } : undefined;
  }

  async getMessages(conversationId: string, signal?: AbortSignal): Promise<LycheeMessage[]> {
    const data = await this.load(signal);
    return [...(data.messages[conversationId] ?? [])];
  }

  async appendTurn(input: AppendTurnInput, signal = new AbortController().signal): Promise<Conversation> {
    return this.writeQueue.run(signal, async () => {
      const data = await this.load(signal);
      const id = input.conversationId ?? input.assistantMessage.conversationId;
      const now = Date.now();
      const existingIndex = data.conversations.findIndex((entry) => entry.id === id);
      const existing = existingIndex >= 0 ? data.conversations[existingIndex] : undefined;

      const userText = input.userMessage.blocks
        .map((block) => (typeof block.text === "string" ? block.text : typeof block.markdown === "string" ? block.markdown : ""))
        .join(" ");

      const conversation: Conversation = {
        id,
        title: existing?.title || input.title || defaultTitle(userText),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        nativeThreads: {
          ...(existing?.nativeThreads ?? {}),
          ...(input.nativeUrl ? { [input.profileId]: input.nativeUrl } : {}),
        },
      };

      const nextConversations = existingIndex >= 0
        ? data.conversations.map((entry, idx) => (idx === existingIndex ? conversation : entry))
        : [conversation, ...data.conversations];

      nextConversations.sort((a, b) => sortTime(b.updatedAt) - sortTime(a.updatedAt));
      const retained = nextConversations.slice(0, maxConversations);
      const retainedIds = new Set(retained.map((entry) => entry.id));

      const nextMessages: Record<string, LycheeMessage[]> = {};
      for (const [convId, list] of Object.entries(data.messages)) {
        if (retainedIds.has(convId)) nextMessages[convId] = list;
      }
      nextMessages[id] = [...(nextMessages[id] ?? []), input.userMessage, input.assistantMessage];

      const nextStore: PersistedStore = {
        version: 1,
        conversations: retained,
        messages: nextMessages,
      };
      await this.persist(nextStore);
      this.cache = nextStore;
      return { ...conversation, nativeThreads: { ...conversation.nativeThreads } };
    });
  }

  async saveAsset(bytes: Uint8Array, mimeOrExt?: string): Promise<StoredAsset> {
    if (bytes.byteLength === 0) {
      throw new LycheeError("protocol", "Generated image asset was empty.");
    }
    const hash = createHash("sha256").update(bytes).digest("hex");
    const ext = normalizeExtension(mimeOrExt);
    const filename = `${hash}.${ext}`;

    await mkdir(this.assetsDir, { recursive: true, mode: 0o700 });
    const rootReal = await realpath(this.assetsDir);
    const targetPath = join(rootReal, filename);
    if (!isPathInside(rootReal, targetPath)) {
      throw new LycheeError("protocol", "Asset path escaped the plugin assets directory.");
    }

    const existing = await stat(targetPath).catch(() => undefined);
    if (!existing) {
      const temporary = join(rootReal, `.${filename}.${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, bytes, { flag: "wx", mode: 0o600 });
        await rename(temporary, targetPath);
      } catch (error) {
        await rm(temporary, { force: true }).catch(() => {});
        throw new LycheeError("protocol", `Failed to persist asset: ${error instanceof Error ? error.message : "write error"}`);
      }
    }

    const resolved = await this.verifyContainedFile(targetPath);
    if (!resolved) {
      throw new LycheeError("protocol", "Persisted asset failed realpath containment verification.");
    }
    return { url: `lizhi-asset://${filename}`, path: resolved, filename };
  }

  async resolveAssetPath(assetUrl: string): Promise<string | undefined> {
    const match = assetUrlPattern.exec(assetUrl);
    if (!match) return undefined;
    try {
      const rootReal = await realpath(this.assetsDir);
      return await this.verifyContainedFile(join(rootReal, match[1]));
    } catch {
      return undefined;
    }
  }

  async verifyContainedFile(candidatePath: string): Promise<string | undefined> {
    try {
      const rootReal = await realpath(this.assetsDir);
      const candidateReal = await realpath(candidatePath);
      if (!isPathInside(rootReal, candidateReal)) return undefined;
      const info = await stat(candidateReal);
      return info.isFile() ? candidateReal : undefined;
    } catch {
      return undefined;
    }
  }

  private async load(signal?: AbortSignal): Promise<PersistedStore> {
    if (signal?.aborted) {
      throw new LycheeError("cancelled", "The AdsPower operation was cancelled.");
    }
    if (this.cache) return this.cache;
    let raw: string;
    try {
      raw = await readFile(this.conversationsFile, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        this.cache = emptyStore();
        return this.cache;
      }
      throw new LycheeError("protocol", "Could not read the local LycheePro conversation store.");
    }
    try {
      const parsed = persistedStoreSchema.safeParse(JSON.parse(raw));
      if (!parsed.success) {
        throw new LycheeError("protocol", "The local LycheePro conversation store is corrupted.");
      }
      this.cache = parsed.data;
      return this.cache;
    } catch (error) {
      if (error instanceof LycheeError) throw error;
      throw new LycheeError("invalid_json", "The local LycheePro conversation store contains invalid JSON.");
    }
  }

  private async persist(store: PersistedStore): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.conversationsFile}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, JSON.stringify(store, null, 2), { flag: "wx", mode: 0o600 });
      await rename(temporary, this.conversationsFile);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      throw new LycheeError("protocol", "Could not persist the local LycheePro conversation store.");
    }
  }
}
