import type { TFile } from "obsidian";

/** Obsidian may combine our write and the next user edit into one cache event. */
export class SelfWrites {
  private readonly pending = new WeakMap<TFile, { hash: string; time: number }>();

  constructor(
    private readonly windowMs = 5_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  mark(file: TFile, hash: string): void {
    this.pending.set(file, { hash, time: this.now() });
  }

  consume(file: TFile, hash: string): boolean {
    const expected = this.pending.get(file);
    this.pending.delete(file);
    return expected?.hash === hash && this.now() - expected.time < this.windowMs;
  }
}
