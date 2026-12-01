export type FailureKind =
  | "configuration"
  | "cancelled"
  | "timeout"
  | "offline"
  | "disconnected"
  | "redirect"
  | "http"
  | "rate_limit"
  | "invalid_json"
  | "protocol"
  | "attachment";

export class LycheeError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    readonly httpStatus?: number,
    readonly conversationId?: string,
  ) {
    super(message);
    this.name = "LycheeError";
  }
}
