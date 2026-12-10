/**
 * Per-actor promise chains for gem sub-events (architecture.md §18.2): one
 * gem at a time, prompts in sequence. Separate from HostOperationQueue: an
 * open prompt here never holds up socket or inventory writes, which only
 * enter the host's queue to commit.
 */
export class GemEventSequencer {
  static #chains = new Map();

  /** Runs `task` after the earlier tasks of `key`, whatever their outcome. */
  static async run(key, task) {
    const previous = GemEventSequencer.#chains.get(key) ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => task());
    GemEventSequencer.#chains.set(key, run);
    try {
      return await run;
    } finally {
      if (GemEventSequencer.#chains.get(key) === run) {
        GemEventSequencer.#chains.delete(key);
      }
    }
  }
}
