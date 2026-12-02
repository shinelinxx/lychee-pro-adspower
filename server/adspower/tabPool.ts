import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { LycheeError } from "../errors.ts";
import type { AdsPowerApi, AdsPowerDebugger } from "./api.ts";
import { CdpClient, CdpCommandError, type CdpSession, type CdpSocketFactory } from "./cdp.ts";
import { browserWebSocketUrl, debugPortSchema, fetchLoopbackJson } from "./loopback.ts";
import { checkCancellation, combineSignals, SerialQueue } from "./queue.ts";

const geminiUrl = "https://gemini.google.com/app";
const targetIdSchema = z.string().regex(/^[A-Za-z0-9_-]+$/);
const createTargetSchema = z.object({ targetId: targetIdSchema });
const versionSchema = z.object({ webSocketDebuggerUrl: z.string() });
const ownershipSchema = z.object({ browser: z.string().regex(/^[a-f0-9]{64}$/), targetId: targetIdSchema.optional() });
type Ownership = z.infer<typeof ownershipSchema>;

interface ProfileTab {
  queue: SerialQueue;
  browser?: CdpClient;
  session?: CdpSession;
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function registryError() {
  return new LycheeError("protocol", "Could not read or update the AdsPower managed tab registry.");
}

async function resolveBrowserAddress(endpoint: AdsPowerDebugger, signal: AbortSignal) {
  if (endpoint.browserWs) return browserWebSocketUrl(endpoint.browserWs, endpoint.debugPort).href;
  const port = debugPortSchema.safeParse(endpoint.debugPort);
  if (!port.success) throw new LycheeError("protocol", "AdsPower did not report a valid browser debugger port.");
  const response = await fetchLoopbackJson(new URL(`http://127.0.0.1:${port.data}/json/version`), 5_000, signal);
  const version = versionSchema.safeParse(response);
  if (!version.success) throw new LycheeError("protocol", "The AdsPower debugger did not report its browser address.");
  return browserWebSocketUrl(version.data.webSocketDebuggerUrl, port.data).href;
}

export class TabPool {
  private readonly profiles = new Map<string, ProfileTab>();
  private readonly lifetime = new AbortController();

  constructor(
    private readonly api: AdsPowerApi,
    private readonly ownershipDirectory: string,
    private readonly socketFactory?: CdpSocketFactory,
  ) {}

  async withTab<T>(
    profileId: string,
    run: (tab: CdpSession, signal: AbortSignal) => Promise<T>,
    signal?: AbortSignal,
    options?: { resolvedEndpoint?: AdsPowerDebugger },
  ): Promise<T> {
    this.api.assertAllowed(profileId);
    const operation = signal ? combineSignals(signal, this.lifetime.signal) : combineSignals(this.lifetime.signal);
    checkCancellation(operation);

    let profile = this.profiles.get(profileId);
    if (!profile) {
      profile = { queue: new SerialQueue() };
      this.profiles.set(profileId, profile);
    }
    const entry = profile;
    return entry.queue.run(operation, async () => {
      const session = await this.getSession(profileId, entry, operation, options?.resolvedEndpoint);
      const ended = new AbortController();
      const lease = combineSignals(this.lifetime.signal, ended.signal);
      const subscriptions = new Set<() => void>();
      const tab: CdpSession = {
        get isOpen() { return session.isOpen && !lease.aborted; },
        send: (method, params, options) => session.send(method, params, {
          ...options,
          // A caller can bound a cleanup command separately while it still holds the Profile lock.
          signal: combineSignals(lease, options?.signal ?? operation),
        }),
        on(method, listener) {
          checkCancellation(lease);
          const unsubscribe = session.on(method, (params) => {
            if (!lease.aborted) listener(params);
          });
          const remove = () => {
            unsubscribe();
            subscriptions.delete(remove);
          };
          subscriptions.add(remove);
          return remove;
        },
      };
      try {
        checkCancellation(operation);
        return await run(tab, operation);
      } finally {
        ended.abort();
        for (const remove of subscriptions) remove();
      }
    });
  }

  dispose() {
    this.lifetime.abort();
    for (const { browser } of this.profiles.values()) browser?.dispose();
    this.profiles.clear();
  }

  private async getSession(
    profileId: string,
    profile: ProfileTab,
    signal: AbortSignal,
    resolvedEndpoint?: AdsPowerDebugger,
  ): Promise<CdpSession> {
    if (profile.session?.isOpen) return profile.session;
    if (resolvedEndpoint) {
      try {
        return await this.connectEndpoint(profileId, profile, resolvedEndpoint, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        // Pre-resolved endpoint may have gone stale (e.g. browser restarted); fall back to live probe.
      }
    }
    const endpoint =
      (await this.api.activeProfile(profileId, signal, { forceRefresh: true }))
      ?? (await this.api.startProfile(profileId, signal));
    return this.connectEndpoint(profileId, profile, endpoint, signal);
  }

  private async connectEndpoint(
    profileId: string,
    profile: ProfileTab,
    endpoint: AdsPowerDebugger,
    signal: AbortSignal,
  ): Promise<CdpSession> {
    const address = await resolveBrowserAddress(endpoint, signal);
    const browser = await CdpClient.connect(address, { signal }, this.socketFactory);
    profile.browser = browser;
    try {
      checkCancellation(signal);
      const registryPath = join(this.ownershipDirectory, `${sha256(profileId)}.json`);
      const targetId = await this.getTarget(browser, sha256(address), registryPath, signal);
      profile.session = await browser.attach(targetId, signal);
      return profile.session;
    } catch (error) {
      browser.dispose();
      throw error;
    }
  }

  private async getTarget(browser: CdpClient, browserId: string, path: string, signal: AbortSignal) {
    const owned = await this.readOwnership(path);
    if (owned?.browser === browserId) {
      if (!owned.targetId) {
        throw new LycheeError("protocol", "AdsPower tab creation could not be confirmed. Restart the Profile before retrying.");
      }
      try {
        await browser.send("Target.getTargetInfo", { targetId: owned.targetId }, { signal });
        return owned.targetId;
      } catch (error) {
        if (!(error instanceof CdpCommandError && error.targetMissing)) throw error;
      }
    }

    checkCancellation(signal);
    // Record the attempt before sending a command that may succeed even if its reply is lost.
    await this.writeOwnership(path, { browser: browserId });
    let created: unknown;
    try {
      checkCancellation(signal);
    } catch (error) {
      await this.clearOwnership(path);
      throw error;
    }
    try {
      // Finish ownership bookkeeping even if the caller cancels after create has been issued.
      created = await browser.send("Target.createTarget", { url: geminiUrl, background: true }, {
        signal: this.lifetime.signal,
      });
    } catch (error) {
      if (error instanceof CdpCommandError) await this.clearOwnership(path);
      throw error;
    }
    const target = createTargetSchema.safeParse(created);
    if (!target.success) throw new LycheeError("protocol", "The AdsPower debugger did not identify the created tab.");
    await this.writeOwnership(path, { browser: browserId, targetId: target.data.targetId });
    return target.data.targetId;
  }

  private async readOwnership(path: string): Promise<Ownership | undefined> {
    try {
      const entry = ownershipSchema.safeParse(JSON.parse(await readFile(path, "utf8")));
      if (entry.success) return entry.data;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    }
    throw registryError();
  }

  private async writeOwnership(path: string, entry: Ownership) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await mkdir(this.ownershipDirectory, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(entry), { flag: "wx", mode: 0o600 });
      await rename(temporary, path);
    } catch {
      await rm(temporary, { force: true }).catch(() => {});
      throw registryError();
    }
  }

  private async clearOwnership(path: string) {
    try {
      await rm(path, { force: true });
    } catch {
      throw registryError();
    }
  }
}
