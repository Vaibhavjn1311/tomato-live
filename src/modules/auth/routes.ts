import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import type { UserRole } from '../../types';
import { signJwt } from './jwt';
import { createAuthenticate } from './middleware';
import { hashPassword, verifyPassword } from './password';

const registerSchema = z.object({
  email: z.string().email(),
  password: z.string().min(6).max(128),
  name: z.string().min(1).max(120),
  role: z.enum(['customer', 'restaurant', 'rider', 'admin']).default('customer'),
  // Optional profile fields for restaurant/rider roles
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
  avg_prep_seconds: z.number().int().min(60).max(7200).optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

interface UserRow {
  id: string;
  email: string;
  password_hash: string;
  name: string;
  role: UserRole;
  created_at: number;
}

export function registerAuthRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: AppConfig
): void {
  const authenticate = createAuthenticate(config.jwtSecret);

  app.post(
    '/api/auth/register',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Register a user (customer, restaurant, rider, or admin)',
        body: {
          type: 'object',
          required: ['email', 'password', 'name'],
          properties: {
            email: { type: 'string', format: 'email', example: 'alice@example.com' },
            password: { type: 'string', minLength: 6, example: 'password123' },
            name: { type: 'string', example: 'Alice' },
            role: {
              type: 'string',
              enum: ['customer', 'restaurant', 'rider', 'admin'],
              default: 'customer',
              example: 'customer',
            },
            lat: { type: 'number', example: 12.9716 },
            lng: { type: 'number', example: 77.5946 },
            capacity: { type: 'integer', minimum: 1, maximum: 10, example: 2 },
            avg_prep_seconds: { type: 'integer', minimum: 60, maximum: 7200, example: 600 },
          },
        },
      },
    },
    async (req, reply) => {
      const parsed = registerSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid registration payload', parsed.error.flatten());
      }

      const data = parsed.data;
      const existing = db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', data.email.toLowerCase());
      if (existing) {
        throw Errors.conflict('EMAIL_EXISTS', 'An account with this email already exists');
      }

      const userId = `usr_${crypto.randomUUID()}`;
      const now = Date.now();
      const passwordHash = hashPassword(data.password);
      let restaurantId: string | undefined;
      let riderId: string | undefined;

      db.transaction(() => {
        db.run(
          'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          userId,
          data.email.toLowerCase(),
          passwordHash,
          data.name,
          data.role,
          now
        );

        if (data.role === 'restaurant') {
          restaurantId = `rest_${crypto.randomUUID()}`;
          db.run(
            'INSERT INTO restaurants (id, user_id, name, lat, lng, avg_prep_seconds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
            restaurantId,
            userId,
            data.name,
            data.lat ?? 12.9716,
            data.lng ?? 77.5946,
            data.avg_prep_seconds ?? config.defaultPrepTimeSeconds,
            now
          );
        } else if (data.role === 'rider') {
          riderId = `rider_${crypto.randomUUID()}`;
          db.run(
            'INSERT INTO riders (id, user_id, name, capacity, active_orders_count, is_online, lat, lng, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)',
            riderId,
            userId,
            data.name,
            data.capacity ?? 2,
            data.lat ?? null,
            data.lng ?? null,
            now,
            now
          );
        }
      });

      const token = signJwt(
        { sub: userId, role: data.role, email: data.email.toLowerCase(), name: data.name },
        config.jwtSecret,
        config.jwtExpiresInSeconds
      );

      return reply.status(201).send({
        token,
        user: {
          id: userId,
          email: data.email.toLowerCase(),
          name: data.name,
          role: data.role,
          restaurant_id: restaurantId,
          rider_id: riderId,
        },
      });
    }
  );

  app.post(
    '/api/auth/login',
    {
      schema: {
        tags: ['Auth'],
        summary: 'Authenticate and receive a JWT',
        body: {
          type: 'object',
          required: ['email', 'password'],
          properties: {
            email: { type: 'string', format: 'email', example: 'alice@example.com' },
            password: { type: 'string', minLength: 1, example: 'password123' },
          },
        },
      },
    },
    async (req) => {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid login payload', parsed.error.flatten());
      }

      const email = parsed.data.email.toLowerCase();
      const user = db.get<UserRow>('SELECT * FROM users WHERE email = ?', email);
      if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
        throw Errors.unauthorized('INVALID_CREDENTIALS', 'Invalid email or password');
      }

      const token = signJwt(
        { sub: user.id, role: user.role, email: user.email, name: user.name },
        config.jwtSecret,
        config.jwtExpiresInSeconds
      );

      const restaurant = user.role === 'restaurant'
        ? db.get<{ id: string }>('SELECT id FROM restaurants WHERE user_id = ?', user.id)
        : undefined;
      const rider = user.role === 'rider'
        ? db.get<{ id: string; capacity: number }>('SELECT id, capacity FROM riders WHERE user_id = ?', user.id)
        : undefined;

      return {
        token,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          restaurant_id: restaurant?.id,
          rider_id: rider?.id,
          capacity: rider?.capacity,
        },
      };
    }
  );

  app.get(
    '/api/auth/me',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Auth'],
        summary: 'Return current authenticated user profile',
        security: [{ bearerAuth: [] }],
      },
    },
    async (req) => {
      const u = req.user!;
      const restaurant = u.role === 'restaurant'
        ? db.get<{ id: string; lat: number; lng: number }>('SELECT id, lat, lng FROM restaurants WHERE user_id = ?', u.sub)
        : undefined;
      const rider = u.role === 'rider'
        ? db.get<{ id: string; capacity: number; active_orders_count: number; is_online: number }>('SELECT id, capacity, active_orders_count, is_online FROM riders WHERE user_id = ?', u.sub)
        : undefined;

      return {
        id: u.sub,
        email: u.email,
        name: u.name,
        role: u.role,
        restaurant,
        rider,
      };
    }
  );
}
