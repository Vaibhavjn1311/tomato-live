import crypto from 'node:crypto';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import {
  serializeOrder,
  type AuthUser,
  type GeoPoint,
  type OrderDTO,
  type OrderItem,
  type OrderRecord,
  type OrderStatus,
  type RestaurantRecord,
  type RiderRecord,
} from '../../types';
import { haversineDistanceKm, travelTimeSeconds } from '../geo/math';
import type { SurgeService } from '../geo/surge';
import { assertValidTransition } from './stateMachine';

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItem[];
  dropoff?: GeoPoint & { address?: string };
  pickup?: GeoPoint;
  total?: number;
  currency?: string;
}

export interface OrderDomainHooks {
  onOrderReady?: (orderId: string) => void;
  onOrderChanged?: (order: OrderDTO, eventType: string) => void;
}

export class OrderService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly surgeService: SurgeService,
    private readonly hooks: OrderDomainHooks = {}
  ) {}

  public recordEvent(
    orderId: string,
    eventType: string,
    opts?: {
      fromStatus?: OrderStatus | null;
      toStatus?: OrderStatus | null;
      actorId?: string | null;
      actorRole?: string | null;
      metadata?: Record<string, unknown>;
    }
  ): void {
    this.db.run(
      `INSERT INTO order_events (id, order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      `evt_${crypto.randomUUID()}`,
      orderId,
      eventType,
      opts?.fromStatus ?? null,
      opts?.toStatus ?? null,
      opts?.actorId ?? null,
      opts?.actorRole ?? null,
      opts?.metadata ? JSON.stringify(opts.metadata) : null,
      Date.now()
    );
  }

  public createOrder(
    actor: AuthUser,
    idempotencyKey: string,
    input: CreateOrderInput
  ): { statusCode: number; body: OrderDTO; replayed: boolean } {
    const scope = `POST:/api/orders:${actor.sub}`;
    const canonicalPayload = JSON.stringify({
      restaurant_id: input.restaurant_id,
      items: input.items,
      dropoff: input.dropoff ?? null,
      pickup: input.pickup ?? null,
      total: input.total ?? null,
      currency: input.currency ?? 'INR',
    });
    const requestHash = crypto.createHash('sha256').update(canonicalPayload).digest('hex');

    const result = this.db.transaction(() => {
      const existingKey = this.db.get<{
        request_hash: string;
        response_status: number;
        response_body: string;
      }>(
        'SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE scope = ? AND idempotency_key = ?',
        scope,
        idempotencyKey
      );

      if (existingKey) {
        if (existingKey.request_hash !== requestHash) {
          throw Errors.conflict(
            'IDEMPOTENCY_KEY_REUSED',
            'Idempotency-Key was already used with a different request payload'
          );
        }
        return {
          statusCode: existingKey.response_status,
          body: JSON.parse(existingKey.response_body) as OrderDTO,
          replayed: true,
        };
      }

      const restaurant = this.db.get<RestaurantRecord>(
        'SELECT * FROM restaurants WHERE id = ?',
        input.restaurant_id
      );
      if (!restaurant) {
        throw Errors.notFound('RESTAURANT_NOT_FOUND', `Restaurant '${input.restaurant_id}' not found`);
      }

      const pickup: GeoPoint = input.pickup ?? { lat: restaurant.lat, lng: restaurant.lng };
      const dropoff: GeoPoint & { address?: string | null } = input.dropoff ?? {
        lat: Number((restaurant.lat + 0.012).toFixed(6)),
        lng: Number((restaurant.lng + 0.012).toFixed(6)),
        address: null,
      };

      const itemsTotal = input.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
      const total = Number((input.total !== undefined ? input.total : itemsTotal).toFixed(2));
      if (total <= 0) {
        throw Errors.badRequest('INVALID_TOTAL', 'Order total must be greater than zero');
      }

      const surge = this.surgeService.getZoneSurge(pickup);
      const tripKm = haversineDistanceKm(pickup, dropoff);
      const deliverySeconds = travelTimeSeconds(tripKm, this.config.riderAvgSpeedKmh);
      const initialEtaSeconds = restaurant.avg_prep_seconds + deliverySeconds;

      const orderId = `ord_${crypto.randomUUID()}`;
      const now = Date.now();
      const promisedAt = now + (initialEtaSeconds + 300) * 1000;

      this.db.run(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, status, payment_status,
          total, currency, items_json,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address,
          surge_multiplier, batch_id, eta_seconds, promised_at,
          placed_at, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
        orderId,
        actor.sub,
        restaurant.id,
        total,
        input.currency ?? 'INR',
        JSON.stringify(input.items),
        pickup.lat,
        pickup.lng,
        dropoff.lat,
        dropoff.lng,
        dropoff.address ?? null,
        surge.multiplier,
        initialEtaSeconds,
        promisedAt,
        now,
        now,
        now
      );

      this.recordEvent(orderId, 'ORDER_PLACED', {
        fromStatus: null,
        toStatus: 'PLACED',
        actorId: actor.sub,
        actorRole: actor.role,
        metadata: { total, surge_multiplier: surge.multiplier, initial_eta_seconds: initialEtaSeconds },
      });

      const created = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', orderId)!;
      const dto = serializeOrder(created);

      this.db.run(
        'INSERT INTO idempotency_keys (scope, idempotency_key, request_hash, response_status, response_body, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        scope,
        idempotencyKey,
        requestHash,
        201,
        JSON.stringify(dto),
        now
      );

      return { statusCode: 201, body: dto, replayed: false };
    });

    if (!result.replayed && this.hooks.onOrderChanged) {
      this.hooks.onOrderChanged(result.body, 'ORDER_PLACED');
    }

    return result;
  }

  public getOrderById(orderId: string): OrderRecord {
    const order = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', orderId);
    if (!order) {
      throw Errors.notFound('ORDER_NOT_FOUND', `Order '${orderId}' not found`);
    }
    return order;
  }

  public assertCanViewOrder(order: OrderRecord, actor: AuthUser): void {
    if (actor.role === 'admin') return;
    if (actor.role === 'customer' && order.customer_id === actor.sub) return;
    if (actor.role === 'restaurant') {
      const rest = this.db.get<{ user_id: string }>('SELECT user_id FROM restaurants WHERE id = ?', order.restaurant_id);
      if (rest && rest.user_id === actor.sub) return;
    }
    if (actor.role === 'rider' && order.rider_id) {
      const rider = this.db.get<{ user_id: string }>('SELECT user_id FROM riders WHERE id = ?', order.rider_id);
      if (rider && rider.user_id === actor.sub) return;
    }
    if (actor.role === 'rider' && order.status === 'READY' && !order.rider_id) {
      // Allow a rider who currently has an active offer for this order to inspect it
      const rider = this.db.get<{ id: string }>('SELECT id FROM riders WHERE user_id = ?', actor.sub);
      if (rider) {
        const offer = this.db.get<{ id: string }>(
          "SELECT id FROM dispatch_offers WHERE order_id = ? AND rider_id = ? AND status IN ('PENDING', 'ACCEPTED')",
          order.id,
          rider.id
        );
        if (offer) return;
      }
    }
    throw Errors.forbidden('ORDER_ACCESS_DENIED', 'You do not have permission to view this order');
  }

  public transitionStatus(
    orderId: string,
    actor: AuthUser,
    targetStatus: OrderStatus,
    reason?: string
  ): OrderDTO {
    let shouldEnqueueDispatch = false;

    const updated = this.db.transaction(() => {
      const order = this.getOrderById(orderId);
      const restaurant = this.db.get<RestaurantRecord>(
        'SELECT * FROM restaurants WHERE id = ?',
        order.restaurant_id
      );
      const assignedRider = order.rider_id
        ? this.db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', order.rider_id)
        : undefined;

      assertValidTransition({
        order,
        targetStatus,
        actorRole: actor.role,
        actorOwnsRestaurant: Boolean(restaurant && restaurant.user_id === actor.sub),
        actorOwnsRider: Boolean(assignedRider && assignedRider.user_id === actor.sub),
        actorIsCustomer: order.customer_id === actor.sub,
      });

      const now = Date.now();
      const timestampCol =
        targetStatus === 'ACCEPTED'
          ? 'accepted_at'
          : targetStatus === 'READY'
            ? 'ready_at'
            : targetStatus === 'PICKED_UP'
              ? 'picked_up_at'
              : targetStatus === 'DELIVERED'
                ? 'delivered_at'
                : targetStatus === 'CANCELLED'
                  ? 'cancelled_at'
                  : null;

      let sql = 'UPDATE orders SET status = ?, updated_at = ?';
      const params: Array<string | number | null> = [targetStatus, now];

      if (timestampCol) {
        sql += `, ${timestampCol} = ?`;
        params.push(now);
      }
      if (targetStatus === 'CANCELLED' && reason) {
        sql += ', cancellation_reason = ?';
        params.push(reason);
      }
      if (targetStatus === 'DELIVERED') {
        sql += ', eta_seconds = 0';
      }

      sql += ' WHERE id = ? AND status = ?';
      params.push(order.id, order.status);

      const updateResult = this.db.run(sql, ...params);
      if (updateResult.changes !== 1) {
        throw Errors.conflict(
          'CONCURRENT_MODIFICATION',
          'Order status changed concurrently; please retry'
        );
      }

      // Free rider capacity on DELIVERED or CANCELLED
      if ((targetStatus === 'DELIVERED' || targetStatus === 'CANCELLED') && order.rider_id) {
        this.db.run(
          'UPDATE riders SET active_orders_count = MAX(0, active_orders_count - 1), updated_at = ? WHERE id = ?',
          now,
          order.rider_id
        );
      }

      // Cancel any pending offers/dispatch jobs if order is cancelled
      if (targetStatus === 'CANCELLED') {
        this.db.run(
          "UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = ? WHERE order_id = ? AND status = 'PENDING'",
          now,
          order.id
        );
        this.db.run(
          "UPDATE dispatch_jobs SET status = 'CANCELLED', updated_at = ? WHERE order_id = ? AND status IN ('PENDING', 'PROCESSING', 'RETRY')",
          now,
          order.id
        );
      }

      // Enqueue async dispatch job atomically when order transitions to READY.
      // Never dispatch inside the HTTP request!
      if (targetStatus === 'READY' && !order.rider_id) {
        this.db.run(
          `INSERT INTO dispatch_jobs (id, order_id, status, attempts, attempted_rider_ids_json, next_run_at, created_at, updated_at)
           VALUES (?, ?, 'PENDING', 0, '[]', ?, ?, ?)
           ON CONFLICT(order_id) DO UPDATE SET
             status = 'PENDING',
             next_run_at = excluded.next_run_at,
             updated_at = excluded.updated_at`,
          `job_${crypto.randomUUID()}`,
          order.id,
          now,
          now,
          now
        );
        shouldEnqueueDispatch = true;
      }

      this.recordEvent(order.id, `STATUS_${targetStatus}`, {
        fromStatus: order.status,
        toStatus: targetStatus,
        actorId: actor.sub,
        actorRole: actor.role,
        metadata: reason ? { reason } : undefined,
      });

      const refreshed = this.getOrderById(order.id);
      return serializeOrder(refreshed);
    });

    if (shouldEnqueueDispatch && this.hooks.onOrderReady) {
      this.hooks.onOrderReady(updated.id);
    }

    if (this.hooks.onOrderChanged) {
      this.hooks.onOrderChanged(updated, `STATUS_${updated.status}`);
    }

    return updated;
  }

  public getOrderEvents(orderId: string): Array<{
    id: string;
    event_type: string;
    from_status: string | null;
    to_status: string | null;
    actor_id: string | null;
    actor_role: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }> {
    const rows = this.db.all<{
      id: string;
      event_type: string;
      from_status: string | null;
      to_status: string | null;
      actor_id: string | null;
      actor_role: string | null;
      metadata_json: string | null;
      created_at: number;
    }>('SELECT * FROM order_events WHERE order_id = ? ORDER BY created_at ASC', orderId);

    return rows.map((r) => ({
      id: r.id,
      event_type: r.event_type,
      from_status: r.from_status,
      to_status: r.to_status,
      actor_id: r.actor_id,
      actor_role: r.actor_role,
      metadata: r.metadata_json ? (JSON.parse(r.metadata_json) as Record<string, unknown>) : null,
      created_at: new Date(r.created_at).toISOString(),
    }));
  }
}
