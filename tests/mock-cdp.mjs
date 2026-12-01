export class MockSocket extends EventTarget {
  readyState = WebSocket.CONNECTING;
  commands = [];
  closeCalls = 0;

  constructor(handle) {
    super();
    this.handle = handle;
  }

  open() {
    if (this.readyState !== WebSocket.CONNECTING) return;
    this.readyState = WebSocket.OPEN;
    this.dispatchEvent(new Event("open"));
  }

  send(value) {
    const command = JSON.parse(value);
    this.commands.push(command);
    this.handle?.(command, this);
  }

  frame(frame) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
  }

  reply({ id, sessionId }, result) {
    this.frame({ id, sessionId, result });
  }

  disconnect() {
    this.readyState = WebSocket.CLOSED;
    this.dispatchEvent(new Event("close"));
  }

  close() {
    this.closeCalls++;
    this.disconnect();
  }
}
