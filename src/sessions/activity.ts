// Limit activity-only writes and watch notifications independently per run.
// A pending deadline stays fixed even if more chunks arrive.
export class ActivityWindow {
  private next = 0;
  private timer?: ReturnType<typeof setTimeout>;

  ready(wake: () => void) {
    const delay = this.next - performance.now();
    if (delay <= 0) return true;
    this.timer ??= setTimeout(() => {
      this.timer = undefined;
      wake();
    }, Math.ceil(delay));
    return false;
  }

  published() {
    this.cancel();
    this.next = performance.now() + 5_000;
  }

  cancel() {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
