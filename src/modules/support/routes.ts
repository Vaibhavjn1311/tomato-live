import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import { createAuthenticate, requireRole } from '../auth/middleware';
import type { OrderService } from '../orders/service';
import type { GeminiSupportService } from './gemini';

const askSchema = z.object({
  question: z.string().min(1).max(1000),
  order_id: z.string().min(1).optional(),
});

export function registerSupportRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: AppConfig,
  orderService: OrderService,
  supportService: GeminiSupportService
): void {
  const authenticate = createAuthenticate(config.jwtSecret);

  app.post(
    '/api/support/ask',
    {
      preHandler: [authenticate],
      config: { rateLimitBucket: 'support' },
      schema: {
        tags: ['AI Support'],
        summary: 'Ask grounded support questions powered by Gemini function calling',
        security: [{ bearerAuth: [] }],
        body: {
          type: 'object',
          required: ['question'],
          properties: {
            question: { type: 'string', example: 'Where is my order and why is it late?' },
            order_id: { type: 'string', example: 'ord_demo_delivered' },
          },
        },
      },
    },
    async (req) => {
      const parsed = askSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid support ask payload', parsed.error.flatten());
      }

      const { question, order_id } = parsed.data;
      if (order_id) {
        const order = orderService.getOrderById(order_id);
        orderService.assertCanViewOrder(order, req.user!);
      } else if (req.user!.role !== 'admin') {
        throw Errors.badRequest('ORDER_ID_REQUIRED', 'order_id is required for non-admin support queries');
      }

      return supportService.ask(question, order_id);
    }
  );

  app.get(
    '/api/support/delays',
    {
      preHandler: [authenticate, requireRole('admin')],
      schema: {
        tags: ['AI Support'],
        summary: 'List ops delay reason classifications recorded by AI support',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const query = req.query as { order_id?: string; limit?: string };
      const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));

      const rows = query.order_id
        ? db.all<{
            id: string;
            order_id: string;
            reason_code: string;
            severity: string;
            summary: string;
            source: string;
            created_at: number;
          }>(
            'SELECT * FROM delay_classifications WHERE order_id = ? ORDER BY created_at DESC LIMIT ?',
            query.order_id,
            limit
          )
        : db.all<{
            id: string;
            order_id: string;
            reason_code: string;
            severity: string;
            summary: string;
            source: string;
            created_at: number;
          }>('SELECT * FROM delay_classifications ORDER BY created_at DESC LIMIT ?', limit);

      return {
        classifications: rows.map((r) => ({
          id: r.id,
          order_id: r.order_id,
          reason_code: r.reason_code,
          severity: r.severity,
          summary: r.summary,
          source: r.source,
          created_at: new Date(r.created_at).toISOString(),
        })),
      };
    }
  );
}
