import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import { signJwt } from '../auth/jwt';
import { hashPassword } from '../auth/password';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .default({ lat: 12.9716, lng: 77.5946 }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export function registerEvalRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: AppConfig
): void {
  app.post(
    '/api/eval/actors',
    {
      config: { rateLimitBucket: 'location' },
      schema: {
        tags: ['Eval'],
        summary: 'Provision test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        body: {
          type: 'object',
          properties: {
            riders: { type: 'integer', default: 2, example: 2 },
            restaurants: { type: 'integer', default: 1, example: 1 },
            customers: { type: 'integer', default: 1, example: 1 },
            near: {
              type: 'object',
              properties: {
                lat: { type: 'number', example: 12.9716 },
                lng: { type: 'number', example: 77.5946 },
              },
            },
            rider_capacity: { type: 'integer', default: 2, example: 2 },
          },
        },
      },
    },
    async (req, reply) => {
      if (!config.enableEvalHooks) {
        throw Errors.notFound(
          'EVAL_HOOKS_DISABLED',
          'Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.'
        );
      }

      const parsed = evalActorsSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid eval actors payload', parsed.error.flatten());
      }

      const { riders: nRiders, restaurants: nRestaurants, customers: nCustomers, near, rider_capacity } = parsed.data;
      const now = Date.now();
      const batchTag = crypto.randomUUID().slice(0, 8);
      // Precompute one password hash per request instead of running scrypt N*100 times (huge perf win for 300-order evals!)
      const sharedPasswordHash = hashPassword(`eval-${batchTag}`);

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      db.transaction(() => {
        for (let i = 0; i < nRiders; i++) {
          const userId = `usr_eval_r_${batchTag}_${i}`;
          const riderId = `rider_${batchTag}_${i}`;
          const email = `eval.rider.${batchTag}.${i}@tomato.local`;
          const name = `Eval Rider ${i + 1}`;
          db.run(
            'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            userId,
            email,
            sharedPasswordHash,
            name,
            'rider',
            now
          );
          db.run(
            'INSERT INTO riders (id, user_id, name, capacity, active_orders_count, is_online, lat, lng, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, NULL, NULL, ?, ?)',
            riderId,
            userId,
            name,
            rider_capacity,
            now,
            now
          );
          const token = signJwt(
            { sub: userId, role: 'rider', email, name },
            config.jwtSecret,
            config.jwtExpiresInSeconds
          );
          riders.push({ id: riderId, token, capacity: rider_capacity });
        }

        for (let i = 0; i < nRestaurants; i++) {
          const userId = `usr_eval_rest_${batchTag}_${i}`;
          const restaurantId = `rest_${batchTag}_${i}`;
          const email = `eval.restaurant.${batchTag}.${i}@tomato.local`;
          const name = `Eval Restaurant ${i + 1}`;
          // Small deterministic spread near `near` (~50-250m)
          const jitterLat = ((i % 5) - 2) * 0.001;
          const jitterLng = (Math.floor(i / 5) % 5 - 2) * 0.001;
          db.run(
            'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            userId,
            email,
            sharedPasswordHash,
            name,
            'restaurant',
            now
          );
          db.run(
            'INSERT INTO restaurants (id, user_id, name, lat, lng, avg_prep_seconds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            restaurantId,
            userId,
            name,
            Number((near.lat + jitterLat).toFixed(6)),
            Number((near.lng + jitterLng).toFixed(6)),
            config.defaultPrepTimeSeconds,
            now
          );
          const token = signJwt(
            { sub: userId, role: 'restaurant', email, name },
            config.jwtSecret,
            config.jwtExpiresInSeconds
          );
          restaurants.push({ id: restaurantId, token });
        }

        for (let i = 0; i < nCustomers; i++) {
          const userId = `usr_eval_c_${batchTag}_${i}`;
          const email = `eval.customer.${batchTag}.${i}@tomato.local`;
          const name = `Eval Customer ${i + 1}`;
          db.run(
            'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
            userId,
            email,
            sharedPasswordHash,
            name,
            'customer',
            now
          );
          const token = signJwt(
            { sub: userId, role: 'customer', email, name },
            config.jwtSecret,
            config.jwtExpiresInSeconds
          );
          customers.push({ id: userId, token });
        }
      });

      return reply.status(200).send({ riders, restaurants, customers });
    }
  );
}
