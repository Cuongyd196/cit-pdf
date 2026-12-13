/**
 * Undo history of one document in Studio: every tool applied adds a state,
 * undo and redo move between them. The file as it was opened is kept apart
 * so "back to the original" works even after old steps were dropped.
 */

export interface HistoryStep {
  label: string;
  bytes: Uint8Array;
}

export const MAX_STEPS = 20;
/** Past this much memory the oldest steps go, all but the last one. */
export const MAX_HISTORY_BYTES = 1024 * 1024 * 1024;

const extended = new WeakMap<Uint8Array, Uint8Array>();

/** `bytes` is `base` with something after it (an incremental update). */
export function noteExtends(bytes: Uint8Array, base: Uint8Array): void {
  extended.set(bytes, base);
}

export class EditHistory {
  original: Uint8Array;
  /** states[0] is the base: the original, or the oldest state still kept. */
  private states: HistoryStep[];
  private index = 0;
  private saved: Uint8Array;
  /** What a state's bytes were before they came to share memory. */
  private readonly renamed = new WeakMap<Uint8Array, Uint8Array>();

  constructor(
    original: Uint8Array,
    private readonly maxSteps = MAX_STEPS,
    private readonly maxBytes = MAX_HISTORY_BYTES
  ) {
    this.original = original;
    this.states = [{ label: '', bytes: original }];
    this.saved = original;
  }

  get current(): Uint8Array {
    return this.states[this.index].bytes;
  }

  get canUndo(): boolean {
    return this.index > 0;
  }

  get canRedo(): boolean {
    return this.index < this.states.length - 1;
  }

  /** Differs from what was last saved (or opened). */
  get dirty(): boolean {
    return this.current !== this.saved;
  }

  /** Labels of the steps applied so far, oldest first (undone ones left out). */
  get steps(): string[] {
    return this.states.slice(1, this.index + 1).map((step) => step.label);
  }

  /** Labels of the steps that redo would bring back, next one first. */
  get undone(): string[] {
    return this.states.slice(this.index + 1).map((step) => step.label);
  }

  push(label: string, bytes: Uint8Array): void {
    this.states = this.states.slice(0, this.index + 1);
    if (extended.get(bytes) === this.current) this.share(bytes);
    this.states.push({ label, bytes });
    // Too many: the oldest step becomes the base, which undo stops at.
    while (
      this.states.length - 1 > this.maxSteps ||
      (this.states.length > 2 && this.memory() > this.maxBytes)
    ) {
      this.states.shift();
    }
    this.index = this.states.length - 1;
  }

  /**
   * The new bytes begin with the current ones, and with any earlier state
   * the current ones began with: keep those as views of the new bytes, so
   * that a large document is in memory once and not once a step.
   */
  private share(bytes: Uint8Array): void {
    const { buffer } = this.current;
    const views = new Map<Uint8Array, Uint8Array>();
    const view = (old: Uint8Array): Uint8Array => {
      if (old.buffer !== buffer || old.byteOffset !== 0) return old;
      let made = views.get(old);
      if (!made) {
        made = new Uint8Array(bytes.buffer, bytes.byteOffset, old.length);
        views.set(old, made);
        this.renamed.set(old, made);
      }
      return made;
    };
    for (const state of this.states) state.bytes = view(state.bytes);
    this.original = view(this.original);
    this.saved = view(this.saved);
  }

  /** Memory the states take, shared memory counted once. */
  private memory(): number {
    const buffers = new Set<ArrayBufferLike>([this.original.buffer]);
    for (const { bytes } of this.states) buffers.add(bytes.buffer);
    let total = 0;
    for (const buffer of buffers) total += buffer.byteLength;
    return total;
  }

  undo(): Uint8Array | null {
    if (!this.canUndo) return null;
    this.index--;
    return this.current;
  }

  redo(): Uint8Array | null {
    if (!this.canRedo) return null;
    this.index++;
    return this.current;
  }

  /** Back to the file as it was opened, as one more step that undo reverts. */
  revert(label: string): Uint8Array | null {
    if (this.current === this.original) return null;
    this.push(label, this.original);
    return this.current;
  }

  markSaved(bytes: Uint8Array = this.current): void {
    let now = bytes;
    for (;;) {
      const next = this.renamed.get(now);
      if (!next) break;
      now = next;
    }
    this.saved = now;
  }
}
