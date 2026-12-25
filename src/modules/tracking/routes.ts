import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { createAuthenticate } from '../auth/middleware';
import type { LocationStore } from '../geo/locationStore';
import type { OrderService } from '../orders/service';
import { calculateOrderEtaSeconds } from './eta';
import type { TrackingHub } from './hub';

export function registerTrackingRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: AppConfig,
  orderService: OrderService,
  locationStore: LocationStore,
  trackingHub: TrackingHub
): void {
  const authenticate = createAuthenticate(config.jwtSecret);

  app.get(
    '/api/orders/:id/track',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Tracking'],
        summary: 'Subscribe to realtime order tracking via Server-Sent Events (SSE)',
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
        querystring: {
          type: 'object',
          properties: { token: { type: 'string', description: 'Optional JWT for EventSource clients' } },
        },
      },
    },
    async (req, reply) => {
      const { id } = req.params as { id: string };
      const order = orderService.getOrderById(id);
      orderService.assertCanViewOrder(order, req.user!);

      const liveLoc = order.rider_id ? locationStore.getLocation(order.rider_id) : undefined;
      const etaSeconds = calculateOrderEtaSeconds({
        order,
        riderLocation: liveLoc ? { lat: liveLoc.lat, lng: liveLoc.lng } : null,
        riderSpeedKmh: liveLoc?.speedKmh ?? null,
        isBatched: Boolean(order.batch_id),
        config,
      });

      // Hijack response so Fastify keeps the SSE socket open
      reply.hijack();
      const raw = reply.raw;
      raw.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      raw.flushHeaders();

      // Initial snapshot immediately on connect
      trackingHub.send(raw, 'snapshot', {
        type: 'snapshot',
        order_id: order.id,
        status: order.status,
        payment_status: order.payment_status,
        rider_id: order.rider_id,
        rider_location: liveLoc
          ? {
              lat: liveLoc.lat,
              lng: liveLoc.lng,
              heading: liveLoc.heading,
              speed_kmh: liveLoc.speedKmh,
            }
          : null,
        eta_seconds: etaSeconds,
        batch_id: order.batch_id,
        surge_multiplier: order.surge_multiplier,
        timestamp: new Date().toISOString(),
      });

      const unsubscribe = trackingHub.subscribe(order.id, raw);
      const heartbeat = setInterval(() => {
        if (!raw.writableEnded && !raw.destroyed) {
          raw.write(`: heartbeat ${Date.now()}\n\n`);
        }
      }, 15_000);
      heartbeat.unref();

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
      };

      req.raw.on('close', cleanup);
      raw.on('close', cleanup);
      raw.on('error', cleanup);
    }
  );
}
