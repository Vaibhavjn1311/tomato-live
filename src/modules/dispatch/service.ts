import crypto from 'node:crypto';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import {
  serializeOrder,
  type AuthUser,
  type OrderDTO,
  type OrderRecord,
  type RiderRecord,
} from '../../types';
import type { LocationStore } from '../geo/locationStore';
import type { OrderService } from '../orders/service';
import { calculateOrderEtaSeconds } from '../tracking/eta';
import type { DispatchQueue } from './queue';

export interface RiderOfferSummary {
  offer_id: string;
  order_id: string;
  status: string;
  distance_km: number;
  is_batched: boolean;
  surge_multiplier: number;
  expires_at: string;
}

export class DispatchService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly locationStore: LocationStore,
    private readonly orderService: OrderService,
    private readonly queue: DispatchQueue,
    private readonly onOrderAssigned?: (order: OrderDTO) => void
  ) {}

  public listOffersForRider(riderId: string, actor: AuthUser): { offers: RiderOfferSummary[] } {
    const rider = this.db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', riderId);
    if (!rider) {
      throw Errors.notFound('RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
    }

    if (actor.role === 'rider' && rider.user_id !== actor.sub) {
      throw Errors.forbidden('RIDER_MISMATCH', 'Riders can only view their own offers');
    }

    const now = Date.now();
    // Lazily exclude expired offers from active response
    const rows = this.db.all<{
      id: string;
      order_id: string;
      status: string;
      distance_km: number;
      is_batched: number;
      surge_multiplier: number;
      expires_at: number;
    }>(
      `SELECT id, order_id, status, distance_km, is_batched, surge_multiplier, expires_at
       FROM dispatch_offers
       WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
       ORDER BY offered_at ASC`,
      riderId,
      now
    );

    return {
      offers: rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
        status: r.status,
        distance_km: Number(r.distance_km.toFixed(3)),
        is_batched: Boolean(r.is_batched),
        surge_multiplier: Number(r.surge_multiplier.toFixed(2)),
        expires_at: new Date(r.expires_at).toISOString(),
      })),
    };
  }

  /**
   * Atomically accepts a dispatch offer inside a BEGIN IMMEDIATE transaction.
   * Guarantees:
   *  - Zero double assignment (conditional WHERE rider_id IS NULL + changes === 1)
   *  - Strict capacity enforcement (live COUNT(*) of active assigned orders < rider.capacity)
   *  - Late accepts after 30s timeout are rejected with 409 OFFER_EXPIRED
   */
  public acceptOffer(
    riderId: string,
    offerId: string,
    actor: AuthUser
  ): { accepted: true; offer_id: string; order: OrderDTO } {
    const now = Date.now();
    let shouldRequeueOrderId: string | null = null;

    const txResult = this.db.transaction(() => {
      const rider = this.db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', riderId);
      if (!rider) {
        throw Errors.notFound('RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
      }

      if (actor.role === 'rider' && rider.user_id !== actor.sub) {
        throw Errors.forbidden('RIDER_MISMATCH', 'Riders can only accept their own offers');
      }

      const offer = this.db.get<{
        id: string;
        order_id: string;
        rider_id: string;
        status: string;
        is_batched: number;
        batch_with_order_id: string | null;
        expires_at: number;
      }>('SELECT * FROM dispatch_offers WHERE id = ?', offerId);

      if (!offer || offer.rider_id !== riderId) {
        throw Errors.notFound('OFFER_NOT_FOUND', `Offer '${offerId}' not found for rider '${riderId}'`);
      }

      if (offer.status === 'EXPIRED' || (offer.status === 'PENDING' && offer.expires_at <= now)) {
        if (offer.status === 'PENDING') {
          this.db.run(
            "UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
            now,
            offer.id
          );
          shouldRequeueOrderId = offer.order_id;
        }
        throw Errors.conflict('OFFER_EXPIRED', 'Offer acceptance window (30s) has expired');
      }

      if (offer.status !== 'PENDING') {
        throw Errors.conflict(
          'OFFER_NOT_PENDING',
          `Offer cannot be accepted because its status is '${offer.status}'`
        );
      }

      const order = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', offer.order_id);
      if (!order) {
        this.db.run(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ?",
          now,
          offer.id
        );
        throw Errors.notFound('ORDER_NOT_FOUND', `Order '${offer.order_id}' not found`);
      }

      if (order.rider_id !== null || order.status !== 'READY') {
        this.db.run(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
          now,
          offer.id
        );
        throw Errors.conflict(
          'ORDER_ALREADY_ASSIGNED',
          `Order '${order.id}' is no longer available for assignment (status: '${order.status}')`
        );
      }

      // Live authoritative capacity check inside the serialized transaction
      const activeCountRow = this.db.get<{ cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')",
        rider.id
      );
      const activeCount = activeCountRow?.cnt ?? 0;

      if (activeCount >= rider.capacity) {
        this.db.run(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
          now,
          offer.id
        );
        shouldRequeueOrderId = order.id;
        throw Errors.conflict(
          'RIDER_AT_CAPACITY',
          `Rider '${rider.id}' is already at maximum capacity (${activeCount}/${rider.capacity})`
        );
      }

      // Compute batch_id if pairing with an existing active order
      let batchId: string | null = null;
      if (offer.is_batched && offer.batch_with_order_id) {
        const companion = this.db.get<{ id: string; batch_id: string | null }>(
          'SELECT id, batch_id FROM orders WHERE id = ?',
          offer.batch_with_order_id
        );
        if (companion) {
          batchId = companion.batch_id ?? `batch_${crypto.randomUUID()}`;
          if (!companion.batch_id) {
            this.db.run('UPDATE orders SET batch_id = ?, updated_at = ? WHERE id = ?', batchId, now, companion.id);
          }
        }
      }

      // Conditional atomic assignment — guaranteed zero double assignment
      const liveLoc = this.locationStore.getLocation(rider.id);
      const etaSeconds = calculateOrderEtaSeconds({
        order,
        riderLocation: liveLoc ? { lat: liveLoc.lat, lng: liveLoc.lng } : null,
        riderSpeedKmh: liveLoc?.speedKmh ?? rider.speed_kmh,
        isBatched: Boolean(batchId),
        config: this.config,
      });

      const assignRes = this.db.run(
        `UPDATE orders
         SET rider_id = ?, batch_id = ?, eta_seconds = ?, updated_at = ?
         WHERE id = ? AND status = 'READY' AND rider_id IS NULL`,
        rider.id,
        batchId,
        etaSeconds,
        now,
        order.id
      );

      if (assignRes.changes !== 1) {
        throw Errors.conflict('ORDER_ALREADY_ASSIGNED', 'Order was assigned concurrently to another rider');
      }

      const offerRes = this.db.run(
        "UPDATE dispatch_offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
        now,
        offer.id
      );
      if (offerRes.changes !== 1) {
        throw Errors.conflict('OFFER_NOT_PENDING', 'Offer status changed concurrently');
      }

      // Cancel any other pending offers for this order (defensive)
      this.db.run(
        "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND id != ? AND status = 'PENDING'",
        now,
        order.id,
        offer.id
      );

      // Mark dispatch job completed
      this.db.run(
        "UPDATE dispatch_jobs SET status = 'COMPLETED', updated_at = ? WHERE order_id = ?",
        now,
        order.id
      );

      // Keep denormalized active_orders_count in sync with authoritative count
      this.db.run(
        'UPDATE riders SET active_orders_count = ?, updated_at = ? WHERE id = ?',
        activeCount + 1,
        now,
        rider.id
      );

      this.orderService.recordEvent(order.id, 'RIDER_ASSIGNED', {
        fromStatus: order.status,
        toStatus: order.status,
        actorId: actor.sub,
        actorRole: actor.role,
        metadata: {
          rider_id: rider.id,
          offer_id: offer.id,
          is_batched: Boolean(batchId),
          batch_id: batchId,
          eta_seconds: etaSeconds,
        },
      });

      const refreshed = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', order.id)!;
      return {
        accepted: true as const,
        offer_id: offer.id,
        order: serializeOrder(refreshed),
      };
    });

    if (shouldRequeueOrderId) {
      this.db.run(
        "UPDATE dispatch_jobs SET status = 'RETRY', next_run_at = ?, updated_at = ? WHERE order_id = ? AND status IN ('PENDING', 'RETRY', 'PROCESSING')",
        now,
        now,
        shouldRequeueOrderId
      );
      this.queue.enqueue(shouldRequeueOrderId);
    }

    if (this.onOrderAssigned) {
      this.onOrderAssigned(txResult.order);
    }

    return txResult;
  }

  public declineOffer(
    riderId: string,
    offerId: string,
    actor: AuthUser
  ): { declined: true; offer_id: string; order_id: string } {
    const now = Date.now();
    const res = this.db.transaction(() => {
      const rider = this.db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', riderId);
      if (!rider) {
        throw Errors.notFound('RIDER_NOT_FOUND', `Rider '${riderId}' not found`);
      }
      if (actor.role === 'rider' && rider.user_id !== actor.sub) {
        throw Errors.forbidden('RIDER_MISMATCH', 'Riders can only decline their own offers');
      }

      const offer = this.db.get<{ id: string; order_id: string; rider_id: string; status: string }>(
        'SELECT * FROM dispatch_offers WHERE id = ?',
        offerId
      );
      if (!offer || offer.rider_id !== riderId) {
        throw Errors.notFound('OFFER_NOT_FOUND', `Offer '${offerId}' not found`);
      }
      if (offer.status !== 'PENDING') {
        throw Errors.conflict('OFFER_NOT_PENDING', `Offer is already '${offer.status}'`);
      }

      this.db.run(
        "UPDATE dispatch_offers SET status = 'DECLINED', responded_at = ? WHERE id = ? AND status = 'PENDING'",
        now,
        offer.id
      );

      this.orderService.recordEvent(offer.order_id, 'OFFER_DECLINED', {
        actorId: actor.sub,
        actorRole: actor.role,
        metadata: { rider_id: riderId, offer_id: offer.id },
      });

      this.db.run(
        "UPDATE dispatch_jobs SET status = 'RETRY', next_run_at = ?, updated_at = ? WHERE order_id = ? AND status IN ('PENDING', 'RETRY', 'PROCESSING')",
        now,
        now,
        offer.order_id
      );

      return { declined: true as const, offer_id: offer.id, order_id: offer.order_id };
    });

    this.queue.enqueue(res.order_id);
    return res;
  }
}
