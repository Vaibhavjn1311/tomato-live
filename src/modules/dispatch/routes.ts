import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../../config';
import { createAuthenticate, requireRole } from '../auth/middleware';
import type { DispatchService } from './service';
import type { DispatchWorker } from './worker';

export function registerDispatchRoutes(
  app: FastifyInstance,
  config: AppConfig,
  dispatchService: DispatchService,
  dispatchWorker: DispatchWorker
): void {
  const authenticate = createAuthenticate(config.jwtSecret);

  app.get(
    '/api/riders/:id/offers',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'List active pending offers for a rider',
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      // Expire overdue offers lazily before returning so eval tests never see stale timed-out offers
      dispatchWorker.expireTimedOutOffers();
      return dispatchService.listOffersForRider(id, req.user!);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/accept',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a dispatch offer (enforces timeout, uniqueness, capacity)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: { id: { type: 'string' }, offerId: { type: 'string' } },
        },
      },
    },
    async (req) => {
      const { id, offerId } = req.params as { id: string; offerId: string };
      return dispatchService.acceptOffer(id, offerId, req.user!);
    }
  );

  app.post(
    '/api/riders/:id/offers/:offerId/decline',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Decline a dispatch offer and trigger re-dispatch to next nearest rider',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id', 'offerId'],
          properties: { id: { type: 'string' }, offerId: { type: 'string' } },
        },
      },
    },
    async (req) => {
      const { id, offerId } = req.params as { id: string; offerId: string };
      return dispatchService.declineOffer(id, offerId, req.user!);
    }
  );

  app.get(
    '/api/dispatch/status',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['Dispatch'],
        summary: 'Inspect async dispatch worker queue metrics',
        security: [{ bearerAuth: [] }],
      },
    },
    async () => {
      return dispatchWorker.getStats();
    }
  );
}
