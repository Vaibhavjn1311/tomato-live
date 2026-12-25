import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import { serializeOrder, type OrderRecord } from '../../types';
import { createAuthenticate, requireRole } from '../auth/middleware';
import type { OrderService } from './service';

const orderItemSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().min(1).max(200).optional(),
    quantity: z.number().int().positive().max(100).optional(),
    qty: z.number().int().positive().max(100).optional(),
    price: z.number().min(0).max(1_000_000).optional(),
  })
  .transform((val) => ({
    id: val.id,
    name: val.name ?? val.id ?? 'Item',
    quantity: val.quantity ?? val.qty ?? 1,
    price: val.price ?? 0,
  }));

const geoPointSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z.array(orderItemSchema).min(1).optional(),
  dropoff: geoPointSchema.extend({ address: z.string().max(300).optional() }).optional(),
  pickup: geoPointSchema.optional(),
  total: z.number().positive().max(10_000_000).optional(),
  currency: z.string().min(3).max(8).optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export function registerOrderRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: AppConfig,
  orderService: OrderService
): void {
  const authenticate = createAuthenticate(config.jwtSecret);

  app.get(
    '/api/restaurants',
    {
      schema: {
        tags: ['Orders'],
        summary: 'List available restaurants and their IDs/coordinates',
      },
    },
    async () => {
      const restaurants = db.all<{
        id: string;
        name: string;
        lat: number;
        lng: number;
        avg_prep_seconds: number;
      }>('SELECT id, name, lat, lng, avg_prep_seconds FROM restaurants ORDER BY created_at DESC LIMIT 100');
      return { restaurants };
    }
  );

  app.post(
    '/api/orders',
    {
      preHandler: [authenticate, requireRole('customer', 'admin')],
      schema: {
        tags: ['Orders'],
        summary: 'Create a new order (requires Idempotency-Key header)',
        security: [{ bearerAuth: [] }],
        headers: {
          type: 'object',
          properties: {
            'idempotency-key': { type: 'string', example: 'order-idem-001', description: 'Required idempotency key for safe retries' },
          },
        },
        body: {
          type: 'object',
          required: ['restaurant_id'],
          additionalProperties: true,
          properties: {
            restaurant_id: { type: 'string', example: 'rest_demo_spice' },
            items: {
              type: 'array',
              items: {
                type: 'object',
                additionalProperties: true,
                properties: {
                  name: { type: 'string', example: 'Veg Biryani' },
                  quantity: { type: 'integer', example: 2 },
                  price: { type: 'number', example: 250 },
                },
              },
            },
            dropoff: {
              type: 'object',
              properties: {
                lat: { type: 'number', example: 12.985 },
                lng: { type: 'number', example: 77.605 },
                address: { type: 'string', example: 'Indiranagar, Bengaluru' },
              },
            },
            total: { type: 'number', example: 500 },
            currency: { type: 'string', example: 'INR' },
          },
        },
      },
    },
    async (req, reply) => {
      const idempotencyKeyRaw = req.headers['idempotency-key'];
      const idempotencyKey = Array.isArray(idempotencyKeyRaw)
        ? idempotencyKeyRaw[0]
        : idempotencyKeyRaw;

      if (!idempotencyKey || idempotencyKey.trim().length === 0) {
        throw Errors.badRequest(
          'MISSING_IDEMPOTENCY_KEY',
          'Header Idempotency-Key is required for order creation'
        );
      }

      const parsed = createOrderSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid order payload', parsed.error.flatten());
      }

      const data = parsed.data;
      const items =
        data.items && data.items.length > 0
          ? data.items
          : data.total !== undefined
            ? [{ name: 'Order', quantity: 1, price: data.total }]
            : [];

      if (items.length === 0) {
        throw Errors.badRequest(
          'VALIDATION_ERROR',
          'Order must provide either non-empty items or a positive total'
        );
      }

      const result = orderService.createOrder(req.user!, idempotencyKey.trim(), {
        restaurant_id: data.restaurant_id,
        items,
        dropoff: data.dropoff,
        pickup: data.pickup,
        total: data.total,
        currency: data.currency,
      });

      if (result.replayed) {
        reply.header('Idempotency-Replayed', 'true');
      }
      return reply.status(result.statusCode).send(result.body);
    }
  );

  app.get(
    '/api/orders',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated user',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const user = req.user!;
      const query = req.query as { status?: string; limit?: string };
      const limit = Math.min(200, Math.max(1, Number.parseInt(query.limit ?? '50', 10) || 50));

      let rows: OrderRecord[] = [];
      if (user.role === 'admin') {
        rows = query.status
          ? db.all<OrderRecord>('SELECT * FROM orders WHERE status = ? ORDER BY created_at DESC LIMIT ?', query.status, limit)
          : db.all<OrderRecord>('SELECT * FROM orders ORDER BY created_at DESC LIMIT ?', limit);
      } else if (user.role === 'customer') {
        rows = query.status
          ? db.all<OrderRecord>('SELECT * FROM orders WHERE customer_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?', user.sub, query.status, limit)
          : db.all<OrderRecord>('SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT ?', user.sub, limit);
      } else if (user.role === 'restaurant') {
        const rest = db.get<{ id: string }>('SELECT id FROM restaurants WHERE user_id = ?', user.sub);
        if (rest) {
          rows = query.status
            ? db.all<OrderRecord>('SELECT * FROM orders WHERE restaurant_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?', rest.id, query.status, limit)
            : db.all<OrderRecord>('SELECT * FROM orders WHERE restaurant_id = ? ORDER BY created_at DESC LIMIT ?', rest.id, limit);
        }
      } else if (user.role === 'rider') {
        const rider = db.get<{ id: string }>('SELECT id FROM riders WHERE user_id = ?', user.sub);
        if (rider) {
          rows = query.status
            ? db.all<OrderRecord>('SELECT * FROM orders WHERE rider_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?', rider.id, query.status, limit)
            : db.all<OrderRecord>('SELECT * FROM orders WHERE rider_id = ? ORDER BY created_at DESC LIMIT ?', rider.id, limit);
        }
      }

      return { orders: rows.map(serializeOrder) };
    }
  );

  app.get(
    '/api/orders/:id',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get an order by ID',
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const order = orderService.getOrderById(id);
      orderService.assertCanViewOrder(order, req.user!);
      return serializeOrder(order);
    }
  );

  app.post(
    '/api/orders/:id/status',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Transition order status according to the state machine',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['status'],
          properties: {
            status: {
              type: 'string',
              enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
              example: 'ACCEPTED',
            },
            reason: { type: 'string', example: 'Customer requested cancellation' },
          },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const parsed = statusUpdateSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid status payload', parsed.error.flatten());
      }

      return orderService.transitionStatus(id, req.user!, parsed.data.status, parsed.data.reason);
    }
  );

  app.get(
    '/api/orders/:id/events',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Orders'],
        summary: 'Get order audit event timeline',
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const order = orderService.getOrderById(id);
      orderService.assertCanViewOrder(order, req.user!);
      return { order_id: id, events: orderService.getOrderEvents(id) };
    }
  );
}
