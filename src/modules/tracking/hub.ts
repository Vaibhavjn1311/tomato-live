import type { ServerResponse } from 'node:http';
import type { GeoPoint, OrderDTO, OrderStatus } from '../../types';

export interface TrackingEventPayload {
  type: 'snapshot' | 'status' | 'location' | 'eta' | 'heartbeat';
  order_id: string;
  status?: OrderStatus;
  payment_status?: string;
  rider_id?: string | null;
  rider_location?: (GeoPoint & { heading?: number | null; speed_kmh?: number | null }) | null;
  eta_seconds?: number | null;
  batch_id?: string | null;
  surge_multiplier?: number;
  timestamp: string;
}

interface Subscriber {
  res: ServerResponse;
  orderId: string;
}

/**
 * In-process SSE hub keyed by orderId.
 * Supports low-overhead fan-out whenever an order transitions or its assigned rider pings GPS.
 */
export class TrackingHub {
  private readonly subscribersByOrder = new Map<string, Set<Subscriber>>();

  public subscribe(orderId: string, res: ServerResponse): () => void {
    const sub: Subscriber = { res, orderId };
    let set = this.subscribersByOrder.get(orderId);
    if (!set) {
      set = new Set();
      this.subscribersByOrder.set(orderId, set);
    }
    set.add(sub);

    return () => {
      const current = this.subscribersByOrder.get(orderId);
      if (!current) return;
      current.delete(sub);
      if (current.size === 0) {
        this.subscribersByOrder.delete(orderId);
      }
    };
  }

  public send(res: ServerResponse, event: string, data: unknown): void {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  public publish(orderId: string, payload: TrackingEventPayload): void {
    const set = this.subscribersByOrder.get(orderId);
    if (!set || set.size === 0) return;

    for (const sub of set) {
      this.send(sub.res, payload.type, payload);
    }
  }

  public publishOrderUpdate(order: OrderDTO, riderLocation?: GeoPoint | null): void {
    this.publish(order.id, {
      type: 'status',
      order_id: order.id,
      status: order.status,
      payment_status: order.payment_status,
      rider_id: order.rider_id,
      rider_location: riderLocation ?? null,
      eta_seconds: order.eta_seconds,
      batch_id: order.batch_id,
      surge_multiplier: order.surge_multiplier,
      timestamp: new Date().toISOString(),
    });
  }

  public hasSubscribers(orderId: string): boolean {
    const set = this.subscribersByOrder.get(orderId);
    return Boolean(set && set.size > 0);
  }

  public getStats(): { activeOrdersTracked: number; activeConnections: number } {
    let activeConnections = 0;
    for (const set of this.subscribersByOrder.values()) {
      activeConnections += set.size;
    }
    return {
      activeOrdersTracked: this.subscribersByOrder.size,
      activeConnections,
    };
  }

  public closeAll(): void {
    for (const set of this.subscribersByOrder.values()) {
      for (const sub of set) {
        if (!sub.res.writableEnded) {
          sub.res.end();
        }
      }
    }
    this.subscribersByOrder.clear();
  }
}
