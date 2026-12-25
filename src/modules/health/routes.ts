import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config';
import type { DispatchWorker } from '../dispatch/worker';
import type { LocationStore } from '../geo/locationStore';
import type { TrackingHub } from '../tracking/hub';

export function registerHealthRoutes(
  app: FastifyInstance,
  config: AppConfig,
  locationStore: LocationStore,
  dispatchWorker: DispatchWorker,
  trackingHub: TrackingHub
): void {
  app.get(
    '/health',
    {
      schema: {
        tags: ['Health'],
        summary: 'Liveness and system metrics check',
      },
    },
    async () => ({
      status: 'ok',
      service: 'tomato-live',
      eval_hooks_enabled: config.enableEvalHooks,
      ai_support_configured: Boolean(config.geminiApiKey),
      bonuses: {
        batching: config.batchingEnabled,
        surge: config.surgeEnabled,
        rate_limiting: config.rateLimitEnabled,
      },
      metrics: {
        geo: locationStore.getStats(),
        dispatch: dispatchWorker.getStats(),
        tracking: trackingHub.getStats(),
      },
    })
  );
}
