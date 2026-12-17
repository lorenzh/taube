// Coalesces frequent updates while keeping the final update durable at shutdown.
import type { SessionProgress } from "../contract.ts";

export class CallerProgress {
  private timer?: ReturnType<typeof setTimeout>;
  private write = Promise.resolve();
  private pending?: SessionProgress;
  latest?: SessionProgress;

  constructor(
    publish: (progress: SessionProgress) => Promise<void>,
    fail: (error: unknown) => void,
  ) {
    this.publish = publish;
    this.fail = fail;
  }

  private readonly publish: (progress: SessionProgress) => Promise<void>;
  private readonly fail: (error: unknown) => void;

  update(progress: SessionProgress) {
    this.latest = progress;
    this.pending = progress;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      this.write = this.write.then(() => this.flush());
      void this.write.catch(this.fail);
    }, 250);
  }

  private async flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const progress = this.pending;
    this.pending = undefined;
    if (progress) await this.publish(progress);
  }

  async close(ownsSession: boolean) {
    clearTimeout(this.timer);
    if (!ownsSession) this.pending = undefined;
    await this.write;
    await this.flush();
  }
}
