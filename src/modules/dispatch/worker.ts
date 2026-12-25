import crypto from 'node:crypto';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import type { OrderRecord, RiderRecord } from '../../types';
import type { LocationStore } from '../geo/locationStore';
import type { SurgeService } from '../geo/surge';
import type { OrderService } from '../orders/service';
import { evaluateBatchCompatibility } from './batching';
import type { DispatchQueue } from './queue';

interface DispatchJobRow {
  id: string;
  order_id: string;
  status: string;
  attempts: number;
  attempted_rider_ids_json: string;
  next_run_at: number;
}

export interface DispatchWorkerStats {
  running: boolean;
  cyclesRun: number;
  offersCreated: number;
  offersExpired: number;
  pendingJobs: number;
  pendingOffers: number;
}

/**
 * Asynchronous dispatch worker driven by DispatchQueue + SQLite dispatch_jobs.
 * Responsibilities:
 *  1. Expire timed-out offers (30s) and re-enqueue their orders for the next rider.
 *  2. Claim runnable READY order jobs ordered by surge-aware priority & wait time.
 *  3. Score nearby online riders with spare capacity (including batching compatibility).
 *  4. Insert exactly ONE PENDING offer per order (enforced by partial unique index).
 */
export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private isTicking = false;
  private needsAnotherTick = false;
  private cyclesRun = 0;
  private offersCreated = 0;
  private offersExpired = 0;
  private readonly jobListener = () => {
    void this.tick();
  };

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly locationStore: LocationStore,
    private readonly surgeService: SurgeService,
    private readonly orderService: OrderService,
    private readonly queue: DispatchQueue
  ) {}

  public start(): void {
    if (this.timer) return;
    this.queue.onJob(this.jobListener);
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.dispatchPollIntervalMs);
    this.timer.unref();
    // Kick an initial sweep for jobs left pending across restarts
    void this.tick();
  }

  public stop(): void {
    this.queue.offJob(this.jobListener);
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async tick(): Promise<void> {
    if (this.isTicking) {
      this.needsAnotherTick = true;
      return;
    }
    this.isTicking = true;
    try {
      do {
        this.needsAnotherTick = false;
        this.cyclesRun += 1;
        this.queue.drain();
        this.expireTimedOutOffers();
        this.processPendingJobs();
      } while (this.needsAnotherTick);
    } finally {
      this.isTicking = false;
    }
  }

  public expireTimedOutOffers(now = Date.now()): number {
    const expired = this.db.all<{ id: string; order_id: string; rider_id: string }>(
      "SELECT id, order_id, rider_id FROM dispatch_offers WHERE status = 'PENDING' AND expires_at <= ?",
      now
    );

    if (expired.length === 0) return 0;

    let expiredCount = 0;
    this.db.transaction(() => {
      for (const offer of expired) {
        const res = this.db.run(
          "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
          now,
          offer.id
        );
        if (res.changes !== 1) continue;
        expiredCount += 1;
        this.offersExpired += 1;

        this.orderService.recordEvent(offer.order_id, 'OFFER_EXPIRED', {
          metadata: { offer_id: offer.id, rider_id: offer.rider_id },
        });

        const order = this.db.get<{ status: string; rider_id: string | null }>(
          'SELECT status, rider_id FROM orders WHERE id = ?',
          offer.order_id
        );

        if (order && order.status === 'READY' && order.rider_id === null) {
          this.db.run(
            `UPDATE dispatch_jobs
             SET status = 'RETRY', next_run_at = ?, updated_at = ?
             WHERE order_id = ? AND status != 'COMPLETED' AND status != 'CANCELLED'`,
            now,
            now,
            offer.order_id
          );
        }
      }
    });

    return expiredCount;
  }

  public processPendingJobs(now = Date.now()): number {
    // Recover any stale PROCESSING jobs older than 10s
    this.db.run(
      "UPDATE dispatch_jobs SET status = 'RETRY', next_run_at = ?, updated_at = ? WHERE status = 'PROCESSING' AND updated_at < ?",
      now,
      now,
      now - 10_000
    );

    // Fetch runnable jobs ordered by oldest ready_at (fairness under surge)
    const jobs = this.db.all<DispatchJobRow>(
      `SELECT j.id, j.order_id, j.status, j.attempts, j.attempted_rider_ids_json, j.next_run_at
       FROM dispatch_jobs j
       JOIN orders o ON o.id = j.order_id
       WHERE j.status IN ('PENDING', 'RETRY') AND j.next_run_at <= ?
       ORDER BY o.surge_multiplier DESC, COALESCE(o.ready_at, o.created_at) ASC
       LIMIT 50`,
      now
    );

    let dispatched = 0;
    for (const job of jobs) {
      if (this.tryDispatchJob(job, now)) {
        dispatched += 1;
      }
    }
    return dispatched;
  }

  private tryDispatchJob(job: DispatchJobRow, now: number): boolean {
    const order = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', job.order_id);
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      this.db.run(
        "UPDATE dispatch_jobs SET status = ?, updated_at = ? WHERE id = ?",
        order?.rider_id ? 'COMPLETED' : 'CANCELLED',
        now,
        job.id
      );
      return false;
    }

    // Skip if an active PENDING unexpired offer already exists for this order
    const existingPending = this.db.get<{ id: string }>(
      "SELECT id FROM dispatch_offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ?",
      order.id,
      now
    );
    if (existingPending) {
      return false;
    }

    const attemptedIds = new Set<string>(JSON.parse(job.attempted_rider_ids_json) as string[]);
    const pickup = { lat: order.pickup_lat, lng: order.pickup_lng };
    const surge = this.surgeService.getZoneSurge(pickup);

    // Query spatial index within surge-expanded radius
    const nearby = this.locationStore.findNearby(pickup, surge.searchRadiusKm, now);

    interface RankedCandidate {
      riderId: string;
      distanceKm: number;
      score: number;
      isBatched: boolean;
      batchWithOrderId: string | null;
    }

    const candidates: RankedCandidate[] = [];

    if (nearby.length > 0) {
      const placeholders = nearby.map(() => '?').join(',');
      const riderRows = this.db.all<RiderRecord>(
        `SELECT * FROM riders WHERE id IN (${placeholders})`,
        ...nearby.map((r) => r.riderId)
      );
      const riderMap = new Map(riderRows.map((r) => [r.id, r]));

      // Preload active orders for nearby riders that currently carry >= 1 order
      const busyIds = riderRows.filter((r) => r.active_orders_count > 0).map((r) => r.id);
      const activeOrdersByRider = new Map<string, OrderRecord[]>();
      if (busyIds.length > 0) {
        const bPlaceholders = busyIds.map(() => '?').join(',');
        const busyOrders = this.db.all<OrderRecord>(
          `SELECT * FROM orders WHERE rider_id IN (${bPlaceholders}) AND status IN ('READY', 'PICKED_UP')`,
          ...busyIds
        );
        for (const bo of busyOrders) {
          if (!bo.rider_id) continue;
          const list = activeOrdersByRider.get(bo.rider_id) ?? [];
          list.push(bo);
          activeOrdersByRider.set(bo.rider_id, list);
        }
      }

      // Count pending offers per rider to avoid spamming one rider simultaneously when free riders exist
      const pendingOffersRows = this.db.all<{ rider_id: string; cnt: number }>(
        `SELECT rider_id, COUNT(*) AS cnt FROM dispatch_offers
         WHERE rider_id IN (${placeholders}) AND status = 'PENDING' AND expires_at > ?
         GROUP BY rider_id`,
        ...nearby.map((r) => r.riderId),
        now
      );
      const pendingOfferCountMap = new Map(pendingOffersRows.map((r) => [r.rider_id, r.cnt]));

      for (const n of nearby) {
        if (attemptedIds.has(n.riderId)) continue;
        const rider = riderMap.get(n.riderId);
        if (!rider) continue;

        const activeOrders = activeOrdersByRider.get(rider.id) ?? [];
        const activeCount = activeOrders.length;
        const pendingOffersCount = pendingOfferCountMap.get(rider.id) ?? 0;

        // Hard capacity guard: never offer if already full or active + pending offers fills capacity
        if (activeCount >= rider.capacity) continue;
        if (activeCount + pendingOffersCount >= rider.capacity) continue;

        const batchEval = evaluateBatchCompatibility(
          { lat: n.lat, lng: n.lng },
          activeOrders,
          order,
          this.config
        );
        if (!batchEval.compatible) continue;

        // Lower score is better:
        //  - Prefer nearest rider
        //  - Slightly prefer idle riders over already-carrying riders unless detour is tiny
        //  - Slightly prefer riders with fewer pending offers
        const isBatched = activeCount > 0;
        const score =
          n.distanceKm +
          (isBatched ? 0.6 + batchEval.detourKm * 0.5 : 0) +
          pendingOffersCount * 0.4;

        candidates.push({
          riderId: rider.id,
          distanceKm: n.distanceKm,
          score,
          isBatched,
          batchWithOrderId: batchEval.withOrderId,
        });
      }
    }

    candidates.sort((a, b) => a.score - b.score);

    if (candidates.length === 0) {
      // If all riders were already tried in previous timeouts, reset tried list after backoff
      const nextAttemptedJson =
        attemptedIds.size > 0 ? '[]' : job.attempted_rider_ids_json;
      const backoffMs = Math.min(15_000, this.config.dispatchRetryBackoffMs * Math.min(4, job.attempts + 1));

      this.db.run(
        `UPDATE dispatch_jobs
         SET status = 'RETRY',
             attempts = attempts + 1,
             attempted_rider_ids_json = ?,
             next_run_at = ?,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`,
        nextAttemptedJson,
        now + backoffMs,
        `No eligible online rider within ${surge.searchRadiusKm}km`,
        now,
        job.id
      );
      return false;
    }

    const best = candidates[0];
    const offerId = `off_${crypto.randomUUID()}`;
    const expiresAt = now + this.config.dispatchOfferTimeoutMs;
    attemptedIds.add(best.riderId);

    try {
      const created = this.db.transaction(() => {
        const freshOrder = this.db.get<{ status: string; rider_id: string | null }>(
          'SELECT status, rider_id FROM orders WHERE id = ?',
          order.id
        );
        if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.rider_id !== null) {
          return false;
        }

        const activeCountRow = this.db.get<{ cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')",
          best.riderId
        );
        const riderRow = this.db.get<{ capacity: number }>('SELECT capacity FROM riders WHERE id = ?', best.riderId);
        if (!riderRow || (activeCountRow?.cnt ?? 0) >= riderRow.capacity) {
          return false;
        }

        this.db.run(
          `INSERT INTO dispatch_offers (
            id, order_id, rider_id, status, distance_km, is_batched, batch_with_order_id,
            surge_multiplier, score, offered_at, expires_at
          ) VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?, ?, ?)`,
          offerId,
          order.id,
          best.riderId,
          Number(best.distanceKm.toFixed(3)),
          best.isBatched ? 1 : 0,
          best.batchWithOrderId,
          surge.multiplier,
          Number(best.score.toFixed(3)),
          now,
          expiresAt
        );

        this.db.run(
          'UPDATE orders SET surge_multiplier = ?, updated_at = ? WHERE id = ?',
          surge.multiplier,
          now,
          order.id
        );

        this.db.run(
          `UPDATE dispatch_jobs
           SET status = 'PROCESSING',
               attempts = attempts + 1,
               attempted_rider_ids_json = ?,
               next_run_at = ?,
               last_error = NULL,
               updated_at = ?
           WHERE id = ?`,
          JSON.stringify(Array.from(attemptedIds)),
          expiresAt,
          now,
          job.id
        );

        this.orderService.recordEvent(order.id, 'OFFER_CREATED', {
          metadata: {
            offer_id: offerId,
            rider_id: best.riderId,
            distance_km: Number(best.distanceKm.toFixed(3)),
            is_batched: best.isBatched,
            surge_multiplier: surge.multiplier,
            expires_at: new Date(expiresAt).toISOString(),
          },
        });

        return true;
      });

      if (created) {
        this.offersCreated += 1;
      }
      return created;
    } catch (err) {
      // Partial unique index violation means another worker tick already created a pending offer
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        return false;
      }
      throw err;
    }
  }

  public getStats(): DispatchWorkerStats {
    const pendingJobs =
      this.db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM dispatch_jobs WHERE status IN ('PENDING', 'RETRY', 'PROCESSING')"
      )?.cnt ?? 0;
    const pendingOffers =
      this.db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'PENDING'"
      )?.cnt ?? 0;

    return {
      running: this.timer !== null,
      cyclesRun: this.cyclesRun,
      offersCreated: this.offersCreated,
      offersExpired: this.offersExpired,
      pendingJobs,
      pendingOffers,
    };
  }
}
