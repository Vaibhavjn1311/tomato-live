import crypto from 'node:crypto';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import type { DelayReasonCode, OrderRecord, RiderRecord } from '../../types';
import type { LocationStore } from '../geo/locationStore';
import { calculateOrderEtaSeconds } from '../tracking/eta';

export interface SupportToolContext {
  db: AppDatabase;
  config: AppConfig;
  locationStore: LocationStore;
  allowedOrderId?: string;
}

export interface ToolExecutionResult {
  name: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

const VALID_DELAY_CODES = new Set<DelayReasonCode>([
  'ON_TIME',
  'PAYMENT_PENDING',
  'RESTAURANT_PREP_DELAY',
  'NO_RIDERS_AVAILABLE',
  'RIDER_OFFER_TIMEOUT',
  'RIDER_OFFLINE',
  'TRAFFIC_OR_DISTANCE',
  'CANCELLED',
  'UNKNOWN',
]);

export function executeSupportTool(
  ctx: SupportToolContext,
  name: string,
  args: Record<string, unknown>
): Record<string, unknown> {
  const orderId = typeof args.order_id === 'string' ? args.order_id : ctx.allowedOrderId;

  if (ctx.allowedOrderId && orderId && orderId !== ctx.allowedOrderId) {
    return { error: 'ACCESS_DENIED', message: 'You may only query the order specified in this request.' };
  }

  switch (name) {
    case 'get_order_status': {
      if (!orderId) return { error: 'MISSING_ORDER_ID' };
      const order = ctx.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', orderId);
      if (!order) return { error: 'ORDER_NOT_FOUND', order_id: orderId };

      const liveLoc = order.rider_id ? ctx.locationStore.getLocation(order.rider_id) : undefined;
      const etaSeconds = calculateOrderEtaSeconds({
        order,
        riderLocation: liveLoc ? { lat: liveLoc.lat, lng: liveLoc.lng } : null,
        riderSpeedKmh: liveLoc?.speedKmh ?? null,
        isBatched: Boolean(order.batch_id),
        config: ctx.config,
      });

      const now = Date.now();
      const isLate =
        order.status !== 'DELIVERED' &&
        order.status !== 'CANCELLED' &&
        (now > order.promised_at || now + etaSeconds * 1000 > order.promised_at);

      return {
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        total: order.total,
        currency: order.currency,
        rider_id: order.rider_id,
        batch_id: order.batch_id,
        surge_multiplier: order.surge_multiplier,
        eta_seconds: etaSeconds,
        promised_at: new Date(order.promised_at).toISOString(),
        is_late: isLate,
        minutes_past_promised: Math.max(0, Math.round((now - order.promised_at) / 60_000)),
        placed_at: new Date(order.placed_at).toISOString(),
        accepted_at: order.accepted_at ? new Date(order.accepted_at).toISOString() : null,
        ready_at: order.ready_at ? new Date(order.ready_at).toISOString() : null,
        picked_up_at: order.picked_up_at ? new Date(order.picked_up_at).toISOString() : null,
        delivered_at: order.delivered_at ? new Date(order.delivered_at).toISOString() : null,
        cancelled_at: order.cancelled_at ? new Date(order.cancelled_at).toISOString() : null,
        cancellation_reason: order.cancellation_reason,
      };
    }

    case 'get_order_timeline': {
      if (!orderId) return { error: 'MISSING_ORDER_ID' };
      const events = ctx.db.all<{
        event_type: string;
        from_status: string | null;
        to_status: string | null;
        metadata_json: string | null;
        created_at: number;
      }>('SELECT event_type, from_status, to_status, metadata_json, created_at FROM order_events WHERE order_id = ? ORDER BY created_at ASC', orderId);

      if (events.length === 0) return { error: 'NO_EVENTS_FOUND', order_id: orderId };
      return {
        order_id: orderId,
        events: events.map((e) => ({
          event_type: e.event_type,
          from_status: e.from_status,
          to_status: e.to_status,
          metadata: e.metadata_json ? (JSON.parse(e.metadata_json) as Record<string, unknown>) : null,
          timestamp: new Date(e.created_at).toISOString(),
        })),
      };
    }

    case 'get_rider_live_location': {
      const riderId = typeof args.rider_id === 'string' ? args.rider_id : undefined;
      if (!riderId) return { error: 'MISSING_RIDER_ID' };
      const rider = ctx.db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', riderId);
      if (!rider) return { error: 'RIDER_NOT_FOUND', rider_id: riderId };

      const live = ctx.locationStore.getLocation(riderId);
      const isOnline = live ? live.isOnline : Boolean(rider.is_online);
      const lastSeen = live?.lastSeenAt ?? rider.last_seen_at;

      return {
        rider_id: rider.id,
        name: rider.name,
        is_online: isOnline,
        lat: live?.lat ?? rider.lat,
        lng: live?.lng ?? rider.lng,
        speed_kmh: live?.speedKmh ?? rider.speed_kmh,
        active_orders_count: rider.active_orders_count,
        capacity: rider.capacity,
        seconds_since_last_ping: lastSeen ? Math.round((Date.now() - lastSeen) / 1000) : null,
        last_seen_at: lastSeen ? new Date(lastSeen).toISOString() : null,
      };
    }

    case 'get_dispatch_history': {
      if (!orderId) return { error: 'MISSING_ORDER_ID' };
      const offers = ctx.db.all<{
        id: string;
        rider_id: string;
        status: string;
        distance_km: number;
        is_batched: number;
        surge_multiplier: number;
        offered_at: number;
        expires_at: number;
        responded_at: number | null;
      }>('SELECT * FROM dispatch_offers WHERE order_id = ? ORDER BY offered_at ASC', orderId);

      const job = ctx.db.get<{
        status: string;
        attempts: number;
        last_error: string | null;
        next_run_at: number;
      }>('SELECT status, attempts, last_error, next_run_at FROM dispatch_jobs WHERE order_id = ?', orderId);

      return {
        order_id: orderId,
        dispatch_job: job
          ? {
              status: job.status,
              attempts: job.attempts,
              last_error: job.last_error,
              next_run_at: new Date(job.next_run_at).toISOString(),
            }
          : null,
        offers: offers.map((o) => ({
          offer_id: o.id,
          rider_id: o.rider_id,
          status: o.status,
          distance_km: o.distance_km,
          is_batched: Boolean(o.is_batched),
          surge_multiplier: o.surge_multiplier,
          offered_at: new Date(o.offered_at).toISOString(),
          expires_at: new Date(o.expires_at).toISOString(),
          responded_at: o.responded_at ? new Date(o.responded_at).toISOString() : null,
        })),
      };
    }

    case 'record_delay_classification': {
      if (!orderId) return { error: 'MISSING_ORDER_ID' };
      const rawCode = typeof args.reason_code === 'string' ? args.reason_code.toUpperCase() : 'UNKNOWN';
      const reasonCode: DelayReasonCode = VALID_DELAY_CODES.has(rawCode as DelayReasonCode)
        ? (rawCode as DelayReasonCode)
        : 'UNKNOWN';
      const rawSeverity = typeof args.severity === 'string' ? args.severity.toUpperCase() : 'LOW';
      const severity = rawSeverity === 'HIGH' || rawSeverity === 'MEDIUM' ? rawSeverity : 'LOW';
      const summary = typeof args.summary === 'string' ? args.summary.slice(0, 500) : reasonCode;

      const id = `dly_${crypto.randomUUID()}`;
      ctx.db.run(
        `INSERT INTO delay_classifications (id, order_id, reason_code, severity, summary, source, created_at)
         VALUES (?, ?, ?, ?, ?, 'gemini', ?)`,
        id,
        orderId,
        reasonCode,
        severity,
        summary,
        Date.now()
      );
      return {
        recorded: true,
        classification_id: id,
        order_id: orderId,
        reason_code: reasonCode,
        severity,
        summary,
      };
    }

    default:
      return { error: 'UNKNOWN_TOOL', name };
  }
}
