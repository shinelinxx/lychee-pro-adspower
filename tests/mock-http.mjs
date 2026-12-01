import { createServer } from "node:http";
import { once } from "node:events";

export async function mockHttp(test, handler) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  test.after(() => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

export function reply(response, body, status = 200) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

export const message = {
  id: "sample-reply",
  conversationId: "sample-conversation",
  role: "assistant",
  platform: "gemini",
  accountId: "sample-account",
  status: "done",
  createdAt: 1740000000000,
  updatedAt: 1740000000000,
  blocks: [{ kind: "markdown", id: "answer", text: "Sample answer." }],
};
