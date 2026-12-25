import { EventEmitter } from 'node:events';

/**
 * In-process wakeup queue backing the durable SQLite `dispatch_jobs` table.
 * HTTP handlers commit READY + dispatch_jobs row in a single transaction, then
 * call notify() so the background worker wakes asynchronously (never inside HTTP).
 */
export class DispatchQueue {
  private readonly emitter = new EventEmitter();
  private readonly pendingOrderIds = new Set<string>();

  public enqueue(orderId: string): void {
    this.pendingOrderIds.add(orderId);
    setImmediate(() => {
      this.emitter.emit('job', orderId);
    });
  }

  public notify(): void {
    setImmediate(() => {
      this.emitter.emit('job');
    });
  }

  public drain(): string[] {
    const ids = Array.from(this.pendingOrderIds);
    this.pendingOrderIds.clear();
    return ids;
  }

  public onJob(listener: () => void): void {
    this.emitter.on('job', listener);
  }

  public offJob(listener: () => void): void {
    this.emitter.off('job', listener);
  }
}
