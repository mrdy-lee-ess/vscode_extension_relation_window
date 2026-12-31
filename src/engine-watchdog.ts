import { clearInterval, setInterval } from 'node:timers';
import type { NavigationRequest } from './navigation-query';

const probeIntervalMs = 5_000;
export const heartbeatTimeoutMs = 30_000;
const workTimeoutMs = 180_000;
const cancellationTimeoutMs = 30_000;

export type WatchdogPong = { type: 'watchdog-pong'; sequence: number; rss: number };
export interface EngineFailure {
  type?: never;
  error: string;
  code?: string;
  stalledNavigation?: Pick<NavigationRequest, 'view' | 'operation'>;
}
export type EngineError = Error & Pick<EngineFailure, 'code' | 'stalledNavigation'>;

export function startWatchdogTimer(check: (now: number, interrupted: boolean) => void) {
  let previous = Date.now();
  const timer = setInterval(() => {
    const now = Date.now();
    const interrupted = now < previous || now - previous > 2 * probeIntervalMs;
    previous = now;
    check(now, interrupted);
  }, probeIntervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

export class WorkWatchdog {
  private readonly pending = new Map<number, Int32Array | undefined>();
  private lastProgress = Date.now();
  private cancelledAt?: number;
  private pausedAt?: number;

  start(id: number, cancellation?: Int32Array) {
    if (!this.pending.size) this.progress();
    this.pending.set(id, cancellation);
  }

  progress() { this.lastProgress = this.pausedAt ?? Date.now(); }

  complete(id: number) {
    const active = this.pending.keys().next().value;
    this.pending.delete(id);
    if (id === active) {
      this.cancelledAt = undefined;
      this.progress();
    }
  }

  cancel(id: number) {
    const cancellation = this.pending.get(id);
    if (cancellation) Atomics.store(cancellation, 0, 1);
  }

  setForeground(active: boolean, now: number) {
    if (!active) { this.pausedAt = now; return; }
    if (this.pausedAt === undefined) return;
    const hiddenTime = now - this.pausedAt;
    this.lastProgress += hiddenTime;
    if (this.cancelledAt !== undefined) this.cancelledAt += hiddenTime;
    this.pausedAt = undefined;
  }

  resetWindow(now: number) {
    const activeTime = this.pausedAt ?? now;
    this.lastProgress = activeTime;
    if (this.cancelledAt !== undefined) this.cancelledAt = activeTime;
  }

  expired(now: number) {
    if (this.pausedAt !== undefined || !this.pending.size) return false;
    if (this.cancelledAt !== undefined) return now - this.cancelledAt >= cancellationTimeoutMs;
    if (now - this.lastProgress < workTimeoutMs) return false;
    const cancellation = this.pending.values().next().value;
    if (!cancellation) return true;
    Atomics.store(cancellation, 0, 1);
    this.cancelledAt = now;
    return false;
  }
}
