export interface CancellationTokenLike {
  readonly isCancellationRequested: boolean;
  onCancellationRequested?: (listener: () => void) => { dispose(): void };
}

export interface EnqueueOptions {
  /**
   * When true, if another coalescable task for the same key is already queued
   * (waiting behind an active or queued task), replace that pending task with
   * this latest one so rapid saves do not create a backlog of duplicate uploads.
   */
  coalesce?: boolean;
  /** Number of retry attempts for transient errors (defaults to queue defaultRetries). */
  retries?: number;
  /** VS Code CancellationToken or compatible lightweight token. */
  token?: CancellationTokenLike;
  /** Optional standard AbortSignal. */
  signal?: AbortSignal;
}

export interface TransferQueueOptions {
  /** Maximum number of tasks running concurrently across distinct keys. Default: 4. */
  maxConcurrency?: number;
  /** Default number of retries for transient failures. Default: 2. */
  defaultRetries?: number;
  /** Base delay (ms) for exponential backoff between retries. Default: 300. */
  baseRetryDelayMs?: number;
  /** Maximum delay (ms) for exponential backoff between retries. Default: 5000. */
  maxRetryDelayMs?: number;
  /** Optional custom predicate to decide whether an error is retryable. */
  shouldRetry?: (error: unknown) => boolean;
}

export class TransferCancelledError extends Error {
  readonly code = 'CANCELLED';
  readonly isCancellation = true;

  constructor(message = 'Transfer cancelled') {
    super(message);
    this.name = 'TransferCancelledError';
  }
}

interface Waiter<T> {
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

interface QueuedTask<T = unknown> {
  key: string;
  task: () => Promise<T>;
  coalesce: boolean;
  retries: number;
  token?: CancellationTokenLike;
  signal?: AbortSignal;
  waiters: Array<Waiter<T>>;
}

const NON_RETRYABLE_CODES = new Set([
  'CANCELLED',
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTDIR',
  'EISDIR',
  'EINVAL',
  'ERR_AUTH',
  'ERR_NOT_FOUND',
  'ERR_PERMISSION_DENIED',
]);

const NON_RETRYABLE_MESSAGE_PATTERN =
  /cancel|abort|auth(?:entication)?\s*fail|all configured authentication methods failed|permission denied|access denied|bad passphrase|invalid passphrase|wrong password|private key.*not found|ssh_auth_sock/i;

/**
 * Returns true if an error is permanent (cancellation, auth failure, invalid path)
 * and should never be retried.
 */
export function isNonRetryableError(error: unknown): boolean {
  if (error instanceof TransferCancelledError) {
    return true;
  }

  if (typeof error === 'object' && error !== null) {
    const errObj = error as {
      name?: unknown;
      code?: unknown;
      message?: unknown;
      isCancellation?: unknown;
      level?: unknown;
    };

    if (errObj.isCancellation === true || errObj.name === 'AbortError') {
      return true;
    }

    if (typeof errObj.level === 'string' && errObj.level === 'client-authentication') {
      return true;
    }

    if (typeof errObj.code === 'string' && NON_RETRYABLE_CODES.has(errObj.code)) {
      return true;
    }

    if (typeof errObj.code === 'number' && (errObj.code === 2 || errObj.code === 3)) {
      // SFTP status codes: 2 = NO_SUCH_FILE, 3 = PERMISSION_DENIED
      return true;
    }

    if (typeof errObj.message === 'string' && NON_RETRYABLE_MESSAGE_PATTERN.test(errObj.message)) {
      return true;
    }
  } else if (typeof error === 'string' && NON_RETRYABLE_MESSAGE_PATTERN.test(error)) {
    return true;
  }

  return false;
}

function isCancelled(token?: CancellationTokenLike, signal?: AbortSignal): boolean {
  return Boolean(token?.isCancellationRequested || signal?.aborted);
}

function sleepWithCancellation(
  ms: number,
  token?: CancellationTokenLike,
  signal?: AbortSignal
): Promise<void> {
  if (ms <= 0) {
    return isCancelled(token, signal)
      ? Promise.reject(new TransferCancelledError())
      : Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    if (isCancelled(token, signal)) {
      reject(new TransferCancelledError());
      return;
    }

    let settled = false;
    let tokenDisposable: { dispose(): void } | undefined;

    const cleanup = (): void => {
      clearTimeout(timer);
      if (signal) {
        signal.removeEventListener('abort', onCancel);
      }
      tokenDisposable?.dispose();
    };

    const onCancel = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      reject(new TransferCancelledError());
    };

    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      if (isCancelled(token, signal)) {
        reject(new TransferCancelledError());
      } else {
        resolve();
      }
    }, ms);

    if (signal) {
      signal.addEventListener('abort', onCancel, { once: true });
    }
    if (token?.onCancellationRequested) {
      tokenDisposable = token.onCancellationRequested(onCancel);
    }
  });
}

/**
 * Concurrency-bounded transfer queue that strictly serializes operations per key
 * (e.g. `${serverName}:${remotePath}`), coalesces rapid duplicate saves, and
 * retries transient failures with exponential backoff.
 */
export class TransferQueue {
  private readonly maxConcurrency: number;
  private readonly defaultRetries: number;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  private readonly shouldRetry: (error: unknown) => boolean;

  private readonly activeKeys = new Set<string>();
  private readonly pendingByKey = new Map<string, QueuedTask[]>();
  private readonly keyOrder: string[] = [];
  private readonly idleWaiters: Array<() => void> = [];

  constructor(options: TransferQueueOptions = {}) {
    this.maxConcurrency = Math.max(1, Math.floor(options.maxConcurrency ?? 4));
    this.defaultRetries = Math.max(0, Math.floor(options.defaultRetries ?? 2));
    this.baseRetryDelayMs = Math.max(0, options.baseRetryDelayMs ?? 300);
    this.maxRetryDelayMs = Math.max(this.baseRetryDelayMs, options.maxRetryDelayMs ?? 5000);
    this.shouldRetry = options.shouldRetry ?? ((err) => !isNonRetryableError(err));
  }

  enqueue<T>(key: string, task: () => Promise<T>, options: EnqueueOptions = {}): Promise<T> {
    if (isCancelled(options.token, options.signal)) {
      return Promise.reject(new TransferCancelledError());
    }

    const coalesce = Boolean(options.coalesce);
    const retries = Math.max(0, Math.floor(options.retries ?? this.defaultRetries));

    return new Promise<T>((resolve, reject) => {
      const waiter: Waiter<T> = { resolve, reject };
      let queueForKey = this.pendingByKey.get(key);

      if (coalesce && queueForKey && queueForKey.length > 0) {
        const lastPending = queueForKey[queueForKey.length - 1];
        if (lastPending.coalesce) {
          // Replace the pending duplicate task with the latest one and share its outcome
          // across all coalesced callers so no promise is leaked or orphaned.
          lastPending.task = task as () => Promise<unknown>;
          lastPending.retries = retries;
          lastPending.token = options.token;
          lastPending.signal = options.signal;
          lastPending.waiters.push(waiter as Waiter<unknown>);
          this.drain();
          return;
        }
      }

      if (!queueForKey) {
        queueForKey = [];
        this.pendingByKey.set(key, queueForKey);
        this.keyOrder.push(key);
      }

      queueForKey.push({
        key,
        task: task as () => Promise<unknown>,
        coalesce,
        retries,
        token: options.token,
        signal: options.signal,
        waiters: [waiter as Waiter<unknown>],
      });

      this.drain();
    });
  }

  getPendingCount(): number {
    let total = 0;
    for (const items of this.pendingByKey.values()) {
      total += items.length;
    }
    return total;
  }

  getActiveCount(): number {
    return this.activeKeys.size;
  }

  clearPending(): void {
    const cancelError = new TransferCancelledError('Pending transfer cleared');
    for (const items of this.pendingByKey.values()) {
      for (const item of items) {
        for (const waiter of item.waiters) {
          waiter.reject(cancelError);
        }
      }
    }
    this.pendingByKey.clear();
    this.keyOrder.length = 0;
    this.notifyIdleIfDone();
  }

  onIdle(): Promise<void> {
    if (this.activeKeys.size === 0 && this.getPendingCount() === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.idleWaiters.push(resolve);
    });
  }

  private drain(): void {
    while (this.activeKeys.size < this.maxConcurrency) {
      const nextKeyIndex = this.keyOrder.findIndex((key) => {
        if (this.activeKeys.has(key)) {
          return false;
        }
        const items = this.pendingByKey.get(key);
        return Boolean(items && items.length > 0);
      });

      if (nextKeyIndex === -1) {
        break;
      }

      const key = this.keyOrder[nextKeyIndex];
      const items = this.pendingByKey.get(key)!;
      const item = items.shift()!;

      if (items.length === 0) {
        this.pendingByKey.delete(key);
        this.keyOrder.splice(nextKeyIndex, 1);
      } else {
        // Rotate key to back for fair scheduling across different keys
        this.keyOrder.splice(nextKeyIndex, 1);
        this.keyOrder.push(key);
      }

      this.activeKeys.add(key);
      void this.runItem(item);
    }
  }

  private async runItem(item: QueuedTask): Promise<void> {
    try {
      const result = await this.executeWithRetry(item);
      for (const waiter of item.waiters) {
        waiter.resolve(result);
      }
    } catch (error) {
      for (const waiter of item.waiters) {
        waiter.reject(error);
      }
    } finally {
      this.activeKeys.delete(item.key);
      this.drain();
      this.notifyIdleIfDone();
    }
  }

  private async executeWithRetry(item: QueuedTask): Promise<unknown> {
    let attempt = 0;

    while (true) {
      if (isCancelled(item.token, item.signal)) {
        throw new TransferCancelledError();
      }

      try {
        return await item.task();
      } catch (error) {
        if (isCancelled(item.token, item.signal) || isNonRetryableError(error)) {
          throw error;
        }

        if (attempt >= item.retries || !this.shouldRetry(error)) {
          throw error;
        }

        const delayMs = Math.min(
          this.maxRetryDelayMs,
          this.baseRetryDelayMs * Math.pow(2, attempt)
        );
        attempt += 1;
        await sleepWithCancellation(delayMs, item.token, item.signal);
      }
    }
  }

  private notifyIdleIfDone(): void {
    if (this.activeKeys.size === 0 && this.pendingByKey.size === 0 && this.idleWaiters.length > 0) {
      const waiters = this.idleWaiters.splice(0, this.idleWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }
}
