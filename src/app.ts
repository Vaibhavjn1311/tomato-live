import fs from 'node:fs';
import path from 'node:path';
import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { loadConfig, type AppConfig } from './config';
import { AppDatabase } from './db/database';
import { AppError, formatError } from './errors';
import { registerAuthRoutes } from './modules/auth/routes';
import { DispatchQueue } from './modules/dispatch/queue';
import { registerDispatchRoutes } from './modules/dispatch/routes';
import { DispatchService } from './modules/dispatch/service';
import { DispatchWorker } from './modules/dispatch/worker';
import { registerEvalRoutes } from './modules/eval/routes';
import { LocationStore } from './modules/geo/locationStore';
import { registerGeoRoutes } from './modules/geo/routes';
import { SurgeService } from './modules/geo/surge';
import { registerHealthRoutes } from './modules/health/routes';
import { registerOrderRoutes } from './modules/orders/routes';
import { OrderService } from './modules/orders/service';
import { registerPaymentRoutes } from './modules/payments/routes';
import { PaymentService } from './modules/payments/webhook';
import { GeminiSupportService } from './modules/support/gemini';
import { registerSupportRoutes } from './modules/support/routes';
import { calculateOrderEtaSeconds } from './modules/tracking/eta';
import { TrackingHub } from './modules/tracking/hub';
import { registerTrackingRoutes } from './modules/tracking/routes';
import { registerOpenApi } from './plugins/openapi';
import { registerRateLimitPlugin } from './plugins/rateLimit';
import type { OrderRecord } from './types';

export interface AppContext {
  app: FastifyInstance;
  config: AppConfig;
  db: AppDatabase;
  locationStore: LocationStore;
  surgeService: SurgeService;
  dispatchQueue: DispatchQueue;
  dispatchWorker: DispatchWorker;
  dispatchService: DispatchService;
  orderService: OrderService;
  paymentService: PaymentService;
  trackingHub: TrackingHub;
  supportService: GeminiSupportService;
  startWorkers: () => void;
  stopWorkers: () => void;
}

export async function buildApp(configOverrides: Partial<AppConfig> = {}): Promise<AppContext> {
  const config = loadConfig(configOverrides);
  const db = new AppDatabase(config.sqlitePath);

  const app = Fastify({
    logger: config.nodeEnv === 'test' ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    trustProxy: true,
    bodyLimit: 1024 * 1024,
    ajv: {
      customOptions: {
        strict: false,
      },
    },
  });

  await app.register(cors, { origin: true });

  // Preserve exact raw request bytes for HMAC-SHA256 payment webhook signature verification
  app.addContentTypeParser(
    'application/json',
    { parseAs: 'buffer' },
    (req, body, done) => {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      req.rawBody = buf;
      if (buf.length === 0) {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(buf.toString('utf8')));
      } catch (err) {
        done(new AppError(400, 'INVALID_JSON', `Malformed JSON body: ${(err as Error).message}`));
      }
    }
  );

  // Single consistent error envelope across the entire API
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof AppError) {
      return reply
        .status(error.statusCode)
        .send(formatError(error.code, error.message, error.details));
    }

    const err = error as { statusCode?: number; code?: string; message?: string; validation?: unknown };
    if (err.validation) {
      return reply
        .status(400)
        .send(formatError('VALIDATION_ERROR', err.message ?? 'Validation failed', err.validation));
    }

    const statusCode = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (statusCode >= 500) {
      app.log.error(error);
    }

    return reply
      .status(statusCode)
      .send(
        formatError(
          err.code ?? (statusCode >= 500 ? 'INTERNAL_ERROR' : 'REQUEST_ERROR'),
          statusCode >= 500 ? 'An internal server error occurred' : (err.message ?? 'Request error')
        )
      );
  });

  app.setNotFoundHandler((req, reply) => {
    return reply
      .status(404)
      .send(formatError('ROUTE_NOT_FOUND', `Route ${req.method} ${req.url} not found`));
  });

  await registerOpenApi(app);
  registerRateLimitPlugin(app, config);

  // Core domain wiring
  const locationStore = new LocationStore(db, config);
  const surgeService = new SurgeService(db, locationStore, config);
  const dispatchQueue = new DispatchQueue();
  const trackingHub = new TrackingHub();

  const orderService = new OrderService(db, config, surgeService, {
    onOrderReady: (orderId) => {
      dispatchQueue.enqueue(orderId);
    },
    onOrderChanged: (order) => {
      const liveLoc = order.rider_id ? locationStore.getLocation(order.rider_id) : undefined;
      trackingHub.publishOrderUpdate(
        order,
        liveLoc ? { lat: liveLoc.lat, lng: liveLoc.lng } : null
      );
    },
  });

  const paymentService = new PaymentService(db, config, orderService, (order) => {
    trackingHub.publishOrderUpdate(order, null);
  });

  const dispatchWorker = new DispatchWorker(
    db,
    config,
    locationStore,
    surgeService,
    orderService,
    dispatchQueue
  );

  const dispatchService = new DispatchService(
    db,
    config,
    locationStore,
    orderService,
    dispatchQueue,
    (order) => {
      const liveLoc = order.rider_id ? locationStore.getLocation(order.rider_id) : undefined;
      trackingHub.publishOrderUpdate(
        order,
        liveLoc ? { lat: liveLoc.lat, lng: liveLoc.lng } : null
      );
    }
  );

  const supportService = new GeminiSupportService(db, config, locationStore);

  // Fan out rider GPS pings in realtime to all active orders assigned to that rider
  const onLocationUpdate = (
    riderId: string,
    lat: number,
    lng: number,
    speedKmh: number | null,
    ts: number
  ) => {
    const activeOrders = db.all<OrderRecord>(
      "SELECT * FROM orders WHERE rider_id = ? AND status IN ('READY', 'PICKED_UP')",
      riderId
    );
    if (activeOrders.length === 0) return;

    for (const order of activeOrders) {
      const etaSeconds = calculateOrderEtaSeconds({
        order,
        riderLocation: { lat, lng },
        riderSpeedKmh: speedKmh,
        isBatched: Boolean(order.batch_id),
        config,
      });

      db.run('UPDATE orders SET eta_seconds = ?, updated_at = ? WHERE id = ?', etaSeconds, ts, order.id);

      trackingHub.publish(order.id, {
        type: 'location',
        order_id: order.id,
        status: order.status,
        rider_id: riderId,
        rider_location: { lat, lng, speed_kmh: speedKmh },
        eta_seconds: etaSeconds,
        batch_id: order.batch_id,
        surge_multiplier: order.surge_multiplier,
        timestamp: new Date(ts).toISOString(),
      });
    }
  };

  // Register routes
  const publicDir = path.resolve(process.cwd(), 'public');
  const staticAssets: Record<string, { file: string; type: string }> = {
    '/': { file: 'index.html', type: 'text/html; charset=utf-8' },
    '/styles.css': { file: 'styles.css', type: 'text/css; charset=utf-8' },
    '/app.js': { file: 'app.js', type: 'application/javascript; charset=utf-8' },
  };
  for (const [routePath, asset] of Object.entries(staticAssets)) {
    app.get(routePath, { schema: { hide: true } }, async (_req, reply) => {
      const fullPath = path.join(publicDir, asset.file);
      if (!fs.existsSync(fullPath)) {
        return reply.status(404).send(formatError('ASSET_NOT_FOUND', `Missing ${asset.file}`));
      }
      return reply.type(asset.type).send(fs.readFileSync(fullPath));
    });
  }

  registerHealthRoutes(app, config, locationStore, dispatchWorker, trackingHub);
  registerAuthRoutes(app, db, config);
  registerGeoRoutes(app, db, config, locationStore, surgeService, onLocationUpdate);
  registerOrderRoutes(app, db, config, orderService);
  registerPaymentRoutes(app, config, paymentService);
  registerDispatchRoutes(app, config, dispatchService, dispatchWorker);
  registerTrackingRoutes(app, db, config, orderService, locationStore, trackingHub);
  registerSupportRoutes(app, db, config, orderService, supportService);
  registerEvalRoutes(app, db, config);

  const startWorkers = () => {
    locationStore.start();
    dispatchWorker.start();
  };

  const stopWorkers = () => {
    dispatchWorker.stop();
    locationStore.stop();
    trackingHub.closeAll();
  };

  app.addHook('onClose', async () => {
    stopWorkers();
    db.close();
  });

  return {
    app,
    config,
    db,
    locationStore,
    surgeService,
    dispatchQueue,
    dispatchWorker,
    dispatchService,
    orderService,
    paymentService,
    trackingHub,
    supportService,
    startWorkers,
    stopWorkers,
  };
}
