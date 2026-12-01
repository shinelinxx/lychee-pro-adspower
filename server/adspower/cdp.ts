import { z } from "zod";
import { LycheeError } from "../errors.ts";
import { browserWebSocketUrl, requireDirectConnection } from "./loopback.ts";
import { cancelled } from "./queue.ts";

export type CdpSocketFactory = (url: string) => WebSocket;
type CdpParams = Record<string, unknown>;
type CdpListener = (params: unknown) => void;
interface CommandOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface CdpSession {
  readonly isOpen: boolean;
  send<T = unknown>(method: string, params?: CdpParams, options?: CommandOptions): Promise<T>;
  on(method: string, listener: CdpListener): () => void;
}

interface PendingCommand {
  sessionId?: string;
  finish(error?: LycheeError, value?: unknown): void;
}

const defaultTimeoutMs = 10_000;
const targetSessionSchema = z.object({ sessionId: z.string().min(1) });
const frameSchema = z.object({
  id: z.number().int().optional(),
  sessionId: z.string().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ code: z.number().int(), message: z.string().optional() }).optional(),
});

function disconnected() {
  return new LycheeError("disconnected", "The AdsPower debugger connection ended.");
}

function timedOut() {
  return new LycheeError("timeout", "The AdsPower debugger did not respond in time.");
}

function invalidResponse() {
  return new LycheeError("protocol", "The AdsPower debugger returned an unexpected response.");
}

export class CdpCommandError extends LycheeError {
  constructor(readonly targetMissing: boolean) {
    super("protocol", "The AdsPower debugger rejected a command.");
  }
}

export class CdpClient {
  private readonly pending = new Map<number, PendingCommand>();
  private readonly listeners = new Map<string, Set<CdpListener>>();
  private readonly closed: AbortController = new AbortController();
  private failure?: LycheeError;
  private nextId = 0;
  private sessionId?: string;

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("error", this.onDisconnect);
    socket.addEventListener("close", this.onDisconnect);
    socket.addEventListener("message", this.onMessage);
  }

  static async connect(browserWs: string, options: CommandOptions = {}, socketFactory = (url: string) => new WebSocket(url)) {
    if (options.signal?.aborted) throw cancelled();
    const url = browserWebSocketUrl(browserWs);
    requireDirectConnection(url);
    let socket: WebSocket;
    try {
      socket = socketFactory(url.href);
    } catch {
      throw disconnected();
    }
    const client = new CdpClient(socket);
    try {
      await client.waitForOpen(options);
      return client;
    } catch (error) {
      client.dispose();
      throw error;
    }
  }

  get isOpen() {
    return !this.closed.signal.aborted && this.socket.readyState === WebSocket.OPEN;
  }

  send<T = unknown>(method: string, params?: CdpParams, options?: CommandOptions): Promise<T> {
    return this.sendCommand(method, params, options);
  }

  async attach(targetId: string, signal: AbortSignal): Promise<CdpSession> {
    const reply = await this.send("Target.attachToTarget", { targetId, flatten: true }, { signal });
    const session = targetSessionSchema.safeParse(reply);
    if (!session.success) throw invalidResponse();
    if (!this.isOpen) throw disconnected();
    const id = session.data.sessionId;
    this.sessionId = id;
    const client = this;
    return {
      get isOpen() { return client.isOpen; },
      send(method, params, options) {
        if (method.startsWith("Target.") || method.startsWith("Browser.")) {
          return Promise.reject(new LycheeError("configuration", "Use page commands in an AdsPower tab session."));
        }
        return client.sendCommand(method, params, options, id);
      },
      on: (method, listener) => client.subscribe(method, listener),
    };
  }

  dispose() {
    this.finish(disconnected());
  }

  private waitForOpen({ signal, timeoutMs = defaultTimeoutMs }: CommandOptions): Promise<void> {
    if (signal?.aborted) return Promise.reject(cancelled());
    if (this.isOpen) return Promise.resolve();
    if (this.socket.readyState !== WebSocket.CONNECTING) return Promise.reject(disconnected());

    return new Promise((resolve, reject) => {
      const open = () => finish();
      const cancel = () => finish(cancelled());
      const disconnect = () => finish(this.failure ?? disconnected());
      const timer = setTimeout(() => finish(timedOut()), timeoutMs);
      const finish = (error?: LycheeError) => {
        clearTimeout(timer);
        this.socket.removeEventListener("open", open);
        this.closed.signal.removeEventListener("abort", disconnect);
        signal?.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve();
      };
      this.socket.addEventListener("open", open);
      this.closed.signal.addEventListener("abort", disconnect, { once: true });
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  private sendCommand<T>(
    method: string, params?: CdpParams, { signal, timeoutMs = defaultTimeoutMs }: CommandOptions = {}, sessionId?: string,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(cancelled());
    if (!this.isOpen) return Promise.reject(disconnected());
    const id = ++this.nextId;

    return new Promise((resolve, reject) => {
      const cancel = () => finish(cancelled());
      const timer = setTimeout(() => finish(timedOut()), timeoutMs);
      const finish = (error?: LycheeError, value?: unknown) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve(value as T);
      };
      this.pending.set(id, { sessionId, finish });
      signal?.addEventListener("abort", cancel, { once: true });
      try {
        this.socket.send(JSON.stringify({ id, method, params, sessionId }));
      } catch {
        finish(disconnected());
      }
    });
  }

  private subscribe(method: string, listener: CdpListener) {
    if (!this.isOpen) throw disconnected();
    const listeners = this.listeners.get(method) ?? new Set();
    listeners.add(listener);
    this.listeners.set(method, listeners);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.listeners.get(method) === listeners) this.listeners.delete(method);
    };
  }

  private readonly onMessage: NonNullable<WebSocket["onmessage"]> = (event) => {
    let data: unknown;
    try {
      if (typeof event.data !== "string") throw invalidResponse();
      data = JSON.parse(event.data);
    } catch {
      this.finish(invalidResponse());
      return;
    }
    const frame = frameSchema.safeParse(data);
    if (!frame.success) {
      this.finish(invalidResponse());
      return;
    }
    const { id, method, params, sessionId, error, result } = frame.data;
    if (id !== undefined) {
      const command = this.pending.get(id);
      if (command?.sessionId !== sessionId) return;
      if (error) {
        const targetMissing = error.code === -32602 && error.message === "No target with given id found";
        command?.finish(new CdpCommandError(targetMissing));
      } else {
        command?.finish(result === undefined ? invalidResponse() : undefined, result);
      }
    } else if (method === "Target.detachedFromTarget" && sessionId === undefined) {
      // This connection attaches only its one owned target.
      this.finish(disconnected());
    } else if (method && sessionId && sessionId === this.sessionId) {
      for (const listener of this.listeners.get(method) ?? []) {
        try {
          listener(params);
        } catch {
          this.finish(new LycheeError("protocol", "An AdsPower debugger event could not be processed."));
        }
      }
    }
  };

  private readonly onDisconnect = () => this.finish(disconnected());

  private finish(error: LycheeError) {
    if (this.closed.signal.aborted) return;
    this.failure = error;
    this.closed.abort();
    for (const command of this.pending.values()) command.finish(error);
    this.listeners.clear();
    this.socket.removeEventListener("message", this.onMessage);
    this.socket.removeEventListener("close", this.onDisconnect);
    this.socket.removeEventListener("error", this.onDisconnect);
    if (this.socket.readyState < WebSocket.CLOSING) this.socket.close();
  }
}
