import type pino from "pino";

import type { TinyAsrEngineLike } from "./tinyasr-runtime.js";
import { TinyAsrSTT } from "./tinyasr-stt.js";

/**
 * Caches one tinyasr engine per key in the speech worker.
 *
 * Concurrent requests for the same key share the pending load, so two requests never instantiate
 * two ~40 MiB WASM engines. A failed load is dropped so the next request retries, and an engine
 * that traps with `WebAssembly.RuntimeError` is evicted and freed so the next request starts clean.
 */
export class TinyAsrProviderCache {
  private readonly providers = new Map<string, Promise<TinyAsrSTT>>();
  private readonly engines = new Map<string, TinyAsrEngineLike>();
  private readonly logger: pino.Logger;

  // No TypeScript parameter properties: the speech worker runs under Node's strip-only type mode.
  constructor(logger: pino.Logger) {
    this.logger = logger;
  }

  get(key: string, createEngine: () => Promise<TinyAsrEngineLike>): Promise<TinyAsrSTT> {
    const existing = this.providers.get(key);
    if (existing) {
      return existing;
    }
    const pending = createEngine().then((engine) => {
      this.engines.set(key, engine);
      return new TinyAsrSTT(
        { engine, onRuntimeError: (error) => this.evict(key, engine, error) },
        this.logger,
      );
    });
    this.providers.set(key, pending);
    pending.catch(() => {
      if (this.providers.get(key) === pending) {
        this.providers.delete(key);
      }
    });
    return pending;
  }

  evict(key: string, engine: TinyAsrEngineLike, error?: unknown): void {
    if (this.engines.get(key) !== engine) {
      return;
    }
    this.engines.delete(key);
    this.providers.delete(key);
    this.logger.warn({ err: error, key }, "Evicting tinyasr engine after a WASM runtime error");
    try {
      engine.free();
    } catch {
      // Memory of a trapped instance may be unusable; dropping the reference is enough.
    }
  }

  freeAll(): void {
    for (const engine of this.engines.values()) {
      try {
        engine.free();
      } catch {
        // ignore
      }
    }
    this.engines.clear();
    this.providers.clear();
  }
}
