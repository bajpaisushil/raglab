import type { ExperimentSummary } from '@/core/types';
import { RagEngine } from './engine';

/**
 * Holds the live experiments for one runtime.
 *
 * In the browser (the default execution mode) this is the whole persistence
 * story: experiments live in a tab and vanish with it.
 *
 * On the server this is intentionally process-local, with a caveat worth
 * stating plainly: a serverless deployment may run several instances and may
 * recycle them at any time, so a server-mode experiment can disappear before
 * its TTL. RAGLab treats that as acceptable — everything here is explicitly
 * ephemeral — and the UI reports it rather than pretending otherwise. Making
 * server-mode experiments durable would require the permanent document store
 * RAGLab deliberately does not have.
 */
export class ExperimentRegistry {
  private engines = new Map<string, RagEngine>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private listeners = new Set<() => void>();

  register(engine: RagEngine): RagEngine {
    this.engines.set(engine.experiment.id, engine);
    this.emit();
    return engine;
  }

  get(id: string): RagEngine | undefined {
    const engine = this.engines.get(id);
    if (engine && engine.isExpired()) {
      void this.expire(id);
      return undefined;
    }
    return engine;
  }

  has(id: string): boolean {
    return this.get(id) !== undefined;
  }

  list(): RagEngine[] {
    this.sweep();
    return [...this.engines.values()];
  }

  summaries(): ExperimentSummary[] {
    return this.list().map((e) => e.summary);
  }

  async remove(id: string): Promise<void> {
    const engine = this.engines.get(id);
    if (!engine) return;
    await engine.destroy();
    this.engines.delete(id);
    this.emit();
  }

  private async expire(id: string): Promise<void> {
    const engine = this.engines.get(id);
    if (!engine) return;
    await engine.destroy();
    this.engines.delete(id);
    this.emit();
  }

  /** Destroys every experiment whose TTL has elapsed. Safe to call often. */
  sweep(): number {
    let removed = 0;
    for (const [id, engine] of this.engines) {
      if (engine.isExpired()) {
        void engine.destroy();
        this.engines.delete(id);
        removed += 1;
      }
    }
    if (removed > 0) this.emit();
    return removed;
  }

  async destroyAll(): Promise<void> {
    await Promise.all([...this.engines.values()].map((e) => e.destroy()));
    this.engines.clear();
    this.emit();
  }

  /**
   * Periodic sweeper. A timer alone is not enough — a serverless instance may
   * be frozen between requests — so `get()` and `list()` also check expiry
   * lazily. The timer exists so a long-lived browser tab releases memory
   * without needing an interaction.
   */
  startSweeper(intervalMs = 30_000): () => void {
    if (this.timer) return () => this.stopSweeper();
    this.timer = setInterval(() => this.sweep(), intervalMs);
    return () => this.stopSweeper();
  }

  stopSweeper(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit() {
    this.listeners.forEach((fn) => fn());
  }

  get size(): number {
    return this.engines.size;
  }
}

/** Shared registry for the current runtime (one per browser tab, one per server instance). */
export const experimentRegistry = new ExperimentRegistry();
