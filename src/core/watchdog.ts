import type { SuperPiEngine } from './engine.ts';

export type WatchdogOptions = {
  engine: SuperPiEngine;
  checkMachineOnline: () => Promise<boolean>;
  onMachineRecovered: () => Promise<void>;
  intervalMs?: number;
  report?: (error: unknown) => void;
};

/**
 * Lightweight 7x24 supervisor watchdog:
 * - Periodically probes the Mac mini execution node over Tailscale/pi-env.
 * - Automatically wakes queued Tickets when the execution node transitions offline -> online.
 */
export class Watchdog {
  readonly #options: WatchdogOptions;
  #timer: ReturnType<typeof setInterval> | undefined;
  #online = false;
  #lastCheckedAt: string | null = null;
  #running = false;

  constructor(options: WatchdogOptions) {
    this.#options = options;
  }

  status(): { online: boolean; lastCheckedAt: string | null } {
    return { online: this.#online, lastCheckedAt: this.#lastCheckedAt };
  }

  start(): void {
    if (this.#timer) return;
    void this.tick();
    this.#timer = setInterval(() => void this.tick(), this.#options.intervalMs ?? 30_000);
    this.#timer.unref();
  }

  stop(): void {
    if (this.#timer) {
      clearInterval(this.#timer);
      this.#timer = undefined;
    }
  }

  async tick(): Promise<boolean> {
    if (this.#running) return this.#online;
    this.#running = true;
    try {
      const wasOnline = this.#online;
      const nowOnline = await this.#options.checkMachineOnline().catch(() => false);
      this.#online = nowOnline;
      this.#lastCheckedAt = new Date().toISOString();
      if (!wasOnline && nowOnline) {
        const queued = this.#options.engine.listActiveTickets().some((t) => t.status === 'queued');
        if (queued) await this.#options.onMachineRecovered().catch(this.#options.report);
      }
      return nowOnline;
    } finally {
      this.#running = false;
    }
  }
}
