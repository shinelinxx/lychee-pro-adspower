import { LycheeError } from "../errors.ts";

export function cancelled() {
  return new LycheeError("cancelled", "The AdsPower operation was cancelled.");
}

export function checkCancellation(signal: AbortSignal) {
  if (signal.aborted) throw cancelled();
}

// The React Native globals used by the client omit Node's AbortSignal.any type.
const nodeAbortSignal = AbortSignal as typeof AbortSignal & { any(signals: AbortSignal[]): AbortSignal };

export function combineSignals(...signals: AbortSignal[]) {
  return nodeAbortSignal.any(signals);
}

export class SerialQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(signal: AbortSignal, work: () => T | Promise<T>): Promise<T> {
    if (signal.aborted) return Promise.reject(cancelled());
    const operation = this.tail.then(() => {
      checkCancellation(signal);
      return work();
    });
    this.tail = operation.catch(() => {});

    // A waiting caller can leave immediately. The next operation still waits for any work already in flight.
    return new Promise((resolve, reject) => {
      const abort = () => reject(cancelled());
      signal.addEventListener("abort", abort, { once: true });
      operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
  }
}
