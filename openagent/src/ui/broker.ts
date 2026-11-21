import type { ApprovalRequest, ApprovalResponse } from '../tools/permissions.js';

interface PendingApproval {
  request: ApprovalRequest;
  resolve: (response: ApprovalResponse) => void;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

/**
 * Bridges async tool permission checks to the Ink component tree.
 *
 * PermissionManager calls `handle()` and awaits a response. App subscribes to
 * the broker and renders the current request. Concurrent requests are queued so
 * the UI only ever shows one prompt at a time.
 */
export class ApprovalBroker {
  private readonly queue: PendingApproval[] = [];
  private readonly listeners = new Set<(request: ApprovalRequest | undefined) => void>();
  private closed = false;

  get current(): ApprovalRequest | undefined {
    return this.queue[0]?.request;
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  async handle(request: ApprovalRequest, signal?: AbortSignal): Promise<ApprovalResponse> {
    if (this.closed) return 'deny';
    if (signal?.aborted === true) return 'deny';

    return await new Promise<ApprovalResponse>((resolve) => {
      const onAbort = signal === undefined
        ? undefined
        : (): void => {
            const index = this.queue.findIndex((item) => item.resolve === resolve);
            if (index !== -1) this.queue.splice(index, 1);
            resolve('deny');
            this.notify();
          };

      if (signal !== undefined && onAbort !== undefined) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.queue.push({ request, resolve, signal, onAbort });
      this.notify();
    });
  }

  subscribe(listener: (request: ApprovalRequest | undefined) => void): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => {
      this.listeners.delete(listener);
    };
  }

  respond(response: ApprovalResponse): void {
    const next = this.queue.shift();
    if (next === undefined) return;
    if (next.signal !== undefined && next.onAbort !== undefined) {
      next.signal.removeEventListener('abort', next.onAbort);
    }
    next.resolve(response);
    this.notify();
  }

  /** Resolve every pending prompt as denied; used on abort/unmount. */
  close(): void {
    this.closed = true;
    while (this.queue.length > 0) {
      const next = this.queue.shift();
      if (next === undefined) continue;
      if (next.signal !== undefined && next.onAbort !== undefined) {
        next.signal.removeEventListener('abort', next.onAbort);
      }
      next.resolve('deny');
    }
    this.notify();
  }

  private notify(): void {
    const request = this.current;
    for (const listener of this.listeners) listener(request);
  }
}
