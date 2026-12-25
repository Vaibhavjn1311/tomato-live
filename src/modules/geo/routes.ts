import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import type { RiderRecord } from '../../types';
import { createAuthenticate, requireRole } from '../auth/middleware';
import type { LocationStore } from './locationStore';
import type { SurgeService } from './surge';

const locationPingSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).optional(),
  speed_kmh: z.number().min(0).max(200).optional(),
  speed: z.number().min(0).max(200).optional(),
});

export interface LocationPingCallback {
  (riderId: string, lat: number, lng: number, speedKmh: number | null, ts: number): void;
}

export function registerGeoRoutes(
  app: FastifyInstance,
  db: AppDatabase,
  config: AppConfig,
  locationStore: LocationStore,
  surgeService: SurgeService,
  onLocationUpdate?: LocationPingCallback
): void {
  const authenticate = createAuthenticate(config.jwtSecret);

  app.post(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate, requireRole('rider', 'admin')],
      config: { rateLimitBucket: 'location' },
      schema: {
        tags: ['Riders'],
        summary: 'Ingest rider GPS ping (expected every ~5s)',
        security: [{ bearerAuth: [] }],
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string' } },
        },
        body: {
          type: 'object',
          required: ['lat', 'lng'],
          properties: {
            lat: { type: 'number', example: 12.972 },
            lng: { type: 'number', example: 77.595 },
            heading: { type: 'number', example: 90 },
            speed_kmh: { type: 'number', example: 25 },
          },
        },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const parsed = locationPingSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid location payload', parsed.error.flatten());
      }

      const rider = db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', id);
      if (!rider) {
        throw Errors.notFound('RIDER_NOT_FOUND', `Rider '${id}' not found`);
      }

      if (req.user!.role === 'rider' && rider.user_id !== req.user!.sub) {
        throw Errors.forbidden('RIDER_MISMATCH', 'Riders can only update their own location');
      }

      const speedKmh = parsed.data.speed_kmh ?? parsed.data.speed ?? null;
      const updated = locationStore.updateLocation(id, parsed.data.lat, parsed.data.lng, {
        heading: parsed.data.heading ?? null,
        speedKmh,
      });

      if (onLocationUpdate) {
        onLocationUpdate(id, updated.lat, updated.lng, updated.speedKmh, updated.lastSeenAt);
      }

      return {
        rider_id: id,
        lat: updated.lat,
        lng: updated.lng,
        heading: updated.heading,
        speed_kmh: updated.speedKmh,
        is_online: true,
        last_seen_at: new Date(updated.lastSeenAt).toISOString(),
      };
    }
  );

  app.get(
    '/api/riders/:id/location',
    {
      preHandler: [authenticate],
      schema: {
        tags: ['Riders'],
        summary: 'Get latest known rider location and online status',
        security: [{ bearerAuth: [] }],
        params: { type: 'object', required: ['id'], properties: { id: { type: 'string' } } },
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const rider = db.get<RiderRecord>('SELECT * FROM riders WHERE id = ?', id);
      if (!rider) {
        throw Errors.notFound('RIDER_NOT_FOUND', `Rider '${id}' not found`);
      }

      const live = locationStore.getLocation(id);
      const isOnline = live ? live.isOnline : Boolean(rider.is_online);
      return {
        rider_id: id,
        is_online: isOnline,
        lat: live?.lat ?? rider.lat,
        lng: live?.lng ?? rider.lng,
        heading: live?.heading ?? rider.heading,
        speed_kmh: live?.speedKmh ?? rider.speed_kmh,
        active_orders_count: rider.active_orders_count,
        capacity: rider.capacity,
        last_seen_at: (live?.lastSeenAt ?? rider.last_seen_at)
          ? new Date((live?.lastSeenAt ?? rider.last_seen_at)!).toISOString()
          : null,
      };
    }
  );

  app.get(
    '/api/surge',
    {
      schema: {
        tags: ['Surge'],
        summary: 'Get surge multiplier for a coordinate or all active zones',
      },
    },
    async (req) => {
      const query = req.query as { lat?: string; lng?: string };
      if (query.lat !== undefined && query.lng !== undefined) {
        const lat = Number.parseFloat(query.lat);
        const lng = Number.parseFloat(query.lng);
        if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
          throw Errors.badRequest('INVALID_COORDINATES', 'Query parameters lat and lng must be valid coordinates');
        }
        return surgeService.getZoneSurge({ lat, lng });
      }
      return {
        enabled: config.surgeEnabled,
        zones: surgeService.getAllActiveZones(),
        stats: locationStore.getStats(),
      };
    }
  );
}
