import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { CdpClient } from "../server/adspower/cdp.ts";
import { MockSocket } from "./mock-cdp.mjs";
import { mockHttp } from "./mock-http.mjs";

const address = "ws://127.0.0.1:9222/devtools/browser/mock";

test("native WebSocket sends a command and reads a text response from a loopback mock", async (test) => {
  const server = createServer();
  let connection;
  server.on("upgrade", (request, socket) => {
    connection = socket;
    assert.equal(request.url, "/devtools/browser/mock");
    assert.equal(request.headers.origin, undefined);
    const acknowledgement = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acknowledgement}\r\n\r\n`);
    socket.once("data", () => {
      const payload = Buffer.from(JSON.stringify({ id: 1, result: { mocked: true } }));
      socket.write(Buffer.concat([Buffer.from([0x81, payload.length]), payload]));
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  test.after(() => new Promise((resolve) => {
    connection?.destroy();
    server.close(resolve);
  }));
  const client = await CdpClient.connect(`ws://localhost:${server.address().port}/devtools/browser/mock`);
  try {
    assert.deepEqual(await client.send("Browser.getVersion", {}, { timeoutMs: 1_000 }), { mocked: true });
  } finally {
    client.dispose();
  }
});

test("native WebSocket rejects debugger redirects and never follows the destination", async (test) => {
  let redirects = 0;
  const target = await mockHttp(test, (_request, response) => {
    redirects++;
    response.end();
  });
  const baseUrl = await mockHttp(test, (_request, response) => {
    response.writeHead(302, { Location: `${target}/devtools/browser/mock` });
    response.end();
  });
  await assert.rejects(CdpClient.connect(`${baseUrl.replace(/^http:/, "ws:")}/devtools/browser/mock`), { kind: "disconnected" });
  assert.equal(redirects, 0);
});

test("CDP rejects non-loopback addresses and cancels or times out a pending handshake", async () => {
  const unused = () => assert.fail("Unexpected socket");
  for (const url of ["ws://remote.invalid/devtools/browser/private", "ws://127.1/devtools/browser/mock",
    "ws://u:p@localhost/devtools/browser/mock", `${address}?secret=1`, "ws://localhost:9222/devtools/page/mock"])
    await assert.rejects(CdpClient.connect(url, {}, unused), { kind: "protocol" });

  const slow = new MockSocket();
  await assert.rejects(CdpClient.connect(address, { timeoutMs: 10 }, () => slow), { kind: "timeout" });
  assert.equal(slow.closeCalls, 1);

  const controller = new AbortController();
  const socket = new MockSocket();
  const connecting = CdpClient.connect(address, { signal: controller.signal }, () => socket);
  controller.abort();
  await assert.rejects(connecting, { kind: "cancelled" });
  assert.equal(socket.closeCalls, 1);
});

test("CDP scopes replies and events to the attached target, and sanitizes command failures", async () => {
  const socket = new MockSocket((command, socket) => {
    if (command.method === "Target.attachToTarget") socket.reply(command, { sessionId: "owned" });
  });
  const connecting = CdpClient.connect(address, {}, () => socket);
  socket.open();
  const client = await connecting;
  const session = await client.attach("tab", new AbortController().signal);
  assert.deepEqual(socket.commands[0].params, { targetId: "tab", flatten: true });

  const events = [];
  const remove = session.on("Runtime.bindingCalled", (params) => events.push(params));
  socket.frame({ method: "Runtime.bindingCalled", sessionId: "foreign", params: { private: true } });
  socket.frame({ method: "Runtime.bindingCalled", sessionId: "owned", params: { value: 1 } });
  remove();
  socket.frame({ method: "Runtime.bindingCalled", sessionId: "owned", params: { value: 2 } });
  assert.deepEqual(events, [{ value: 1 }]);
  await assert.rejects(session.send("Browser.close"), { kind: "configuration" });

  const pending = session.send("Runtime.evaluate", { expression: "fixture" });
  const command = socket.commands.at(-1);
  assert.equal(command.sessionId, "owned");
  socket.frame({ id: command.id, sessionId: "foreign", result: { value: "wrong" } });
  socket.reply(command, { value: "correct" });
  assert.deepEqual(await pending, { value: "correct" });

  const failed = session.send("Runtime.evaluate");
  const { id, sessionId } = socket.commands.at(-1);
  socket.frame({ id, sessionId, error: { code: -32000, message: "private error" } });
  await assert.rejects(failed, { kind: "protocol", message: "The AdsPower debugger rejected a command." });
  client.dispose();
});

test("CDP cleans up pending commands on cancel, timeout, disconnect and dispose", async () => {
  const socket = new MockSocket();
  socket.open();
  const client = await CdpClient.connect(address, {}, () => socket);
  const controller = new AbortController();
  const cancelled = client.send("Page.enable", {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(cancelled, { kind: "cancelled" });
  socket.reply(socket.commands.at(-1), {});
  await assert.rejects(client.send("Page.enable", {}, { timeoutMs: 10 }), { kind: "timeout" });

  const first = client.send("Page.enable");
  const second = client.send("Runtime.enable");
  socket.disconnect();
  await assert.rejects(first, { kind: "disconnected" });
  await assert.rejects(second, { kind: "disconnected" });
  assert.equal(client.isOpen, false);

  const nextSocket = new MockSocket();
  nextSocket.open();
  const next = await CdpClient.connect(address, {}, () => nextSocket);
  const abandoned = next.send("Page.enable");
  next.dispose();
  next.dispose();
  await assert.rejects(abandoned, { kind: "disconnected" });
  assert.equal(nextSocket.closeCalls, 1);
  assert.deepEqual(nextSocket.commands.map(({ method }) => method), ["Page.enable"]);
});
