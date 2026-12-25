import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import type { GeoPoint } from '../../types';
import { gridCellKey, haversineDistanceKm, neighborCellKeys } from './math';

export interface LiveRiderLocation {
  riderId: string;
  lat: number;
  lng: number;
  heading: number | null;
  speedKmh: number | null;
  lastSeenAt: number;
  isOnline: boolean;
  cellKey: string;
  recentPoints: Array<{ lat: number; lng: number; ts: number }>;
}

export interface NearbyRider {
  riderId: string;
  lat: number;
  lng: number;
  distanceKm: number;
  speedKmh: number | null;
  lastSeenAt: number;
}

const HISTORY_LIMIT = 20;

/**
 * In-process Redis-GEO-style spatial grid index.
 * - O(1) location ingestion into cell buckets (handles 5s pings effortlessly).
 * - O(k) radius queries scanning only overlapping grid cells + exact Haversine filter.
 * - Automatic offline eviction after riderOfflineTimeoutMs (default 60s).
 * - Periodic/on-update persistence to SQLite so state survives restarts.
 */
export class LocationStore {
  private readonly riders = new Map<string, LiveRiderLocation>();
  private readonly cells = new Map<string, Set<string>>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private onRiderOfflineListeners: Array<(riderId: string) => void> = [];
  private pingCount = 0;

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig
  ) {
    this.hydrateFromDb();
  }

  private hydrateFromDb(): void {
    const cutoff = Date.now() - this.config.riderOfflineTimeoutMs;
    const rows = this.db.all<{
      id: string;
      lat: number;
      lng: number;
      heading: number | null;
      speed_kmh: number | null;
      last_seen_at: number;
    }>(
      'SELECT id, lat, lng, heading, speed_kmh, last_seen_at FROM riders WHERE is_online = 1 AND lat IS NOT NULL AND lng IS NOT NULL AND last_seen_at >= ?',
      cutoff
    );

    for (const row of rows) {
      this.setInMemory(
        row.id,
        row.lat,
        row.lng,
        row.heading,
        row.speed_kmh,
        row.last_seen_at
      );
    }

    // Mark any stale rows offline on startup
    this.db.run(
      'UPDATE riders SET is_online = 0 WHERE is_online = 1 AND (last_seen_at IS NULL OR last_seen_at < ?)',
      cutoff
    );
  }

  public start(): void {
    if (this.sweepTimer) return;
    this.sweepTimer = setInterval(() => {
      this.evictOfflineRiders();
    }, this.config.riderLocationSweepMs);
    this.sweepTimer.unref();
  }

  public stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  public onRiderOffline(listener: (riderId: string) => void): void {
    this.onRiderOfflineListeners.push(listener);
  }

  public updateLocation(
    riderId: string,
    lat: number,
    lng: number,
    opts?: { heading?: number | null; speedKmh?: number | null; timestamp?: number }
  ): LiveRiderLocation {
    const now = opts?.timestamp ?? Date.now();
    const heading = opts?.heading ?? null;
    const speedKmh = opts?.speedKmh ?? null;

    const entry = this.setInMemory(riderId, lat, lng, heading, speedKmh, now);
    this.pingCount += 1;

    // Persist latest coordinates to SQLite
    this.db.run(
      'UPDATE riders SET lat = ?, lng = ?, heading = ?, speed_kmh = ?, is_online = 1, last_seen_at = ?, updated_at = ? WHERE id = ?',
      lat,
      lng,
      heading,
      speedKmh,
      now,
      now,
      riderId
    );

    return entry;
  }

  private setInMemory(
    riderId: string,
    lat: number,
    lng: number,
    heading: number | null,
    speedKmh: number | null,
    ts: number
  ): LiveRiderLocation {
    const newCell = gridCellKey(lat, lng);
    const existing = this.riders.get(riderId);

    if (existing) {
      if (existing.cellKey !== newCell) {
        const oldBucket = this.cells.get(existing.cellKey);
        if (oldBucket) {
          oldBucket.delete(riderId);
          if (oldBucket.size === 0) this.cells.delete(existing.cellKey);
        }
      }
      existing.lat = lat;
      existing.lng = lng;
      existing.heading = heading;
      existing.speedKmh = speedKmh;
      existing.lastSeenAt = ts;
      existing.isOnline = true;
      existing.cellKey = newCell;
      existing.recentPoints.push({ lat, lng, ts });
      if (existing.recentPoints.length > HISTORY_LIMIT) {
        existing.recentPoints.shift();
      }
      this.addToCell(newCell, riderId);
      return existing;
    }

    const entry: LiveRiderLocation = {
      riderId,
      lat,
      lng,
      heading,
      speedKmh,
      lastSeenAt: ts,
      isOnline: true,
      cellKey: newCell,
      recentPoints: [{ lat, lng, ts }],
    };
    this.riders.set(riderId, entry);
    this.addToCell(newCell, riderId);
    return entry;
  }

  private addToCell(cellKey: string, riderId: string): void {
    let bucket = this.cells.get(cellKey);
    if (!bucket) {
      bucket = new Set();
      this.cells.set(cellKey, bucket);
    }
    bucket.add(riderId);
  }

  private removeFromCell(cellKey: string, riderId: string): void {
    const bucket = this.cells.get(cellKey);
    if (bucket) {
      bucket.delete(riderId);
      if (bucket.size === 0) this.cells.delete(cellKey);
    }
  }

  public getLocation(riderId: string): LiveRiderLocation | undefined {
    const entry = this.riders.get(riderId);
    if (!entry) return undefined;
    const isFresh = Date.now() - entry.lastSeenAt <= this.config.riderOfflineTimeoutMs;
    if (!isFresh && entry.isOnline) {
      this.markOffline(riderId, entry);
    }
    return entry;
  }

  public isOnline(riderId: string, now = Date.now()): boolean {
    const entry = this.riders.get(riderId);
    if (!entry) return false;
    return entry.isOnline && now - entry.lastSeenAt <= this.config.riderOfflineTimeoutMs;
  }

  public findNearby(center: GeoPoint, radiusKm: number, now = Date.now()): NearbyRider[] {
    const keys = neighborCellKeys(center.lat, center.lng, radiusKm);
    const cutoff = now - this.config.riderOfflineTimeoutMs;
    const results: NearbyRider[] = [];

    for (const key of keys) {
      const bucket = this.cells.get(key);
      if (!bucket) continue;

      for (const riderId of bucket) {
        const entry = this.riders.get(riderId);
        if (!entry || !entry.isOnline || entry.lastSeenAt < cutoff) {
          continue;
        }
        const distanceKm = haversineDistanceKm(center, { lat: entry.lat, lng: entry.lng });
        if (distanceKm <= radiusKm) {
          results.push({
            riderId: entry.riderId,
            lat: entry.lat,
            lng: entry.lng,
            distanceKm,
            speedKmh: entry.speedKmh,
            lastSeenAt: entry.lastSeenAt,
          });
        }
      }
    }

    results.sort((a, b) => a.distanceKm - b.distanceKm);
    return results;
  }

  public countOnlineInCells(center: GeoPoint, radiusKm: number, now = Date.now()): number {
    return this.findNearby(center, radiusKm, now).length;
  }

  public evictOfflineRiders(now = Date.now()): string[] {
    const cutoff = now - this.config.riderOfflineTimeoutMs;
    const evicted: string[] = [];

    for (const [riderId, entry] of this.riders.entries()) {
      if (entry.isOnline && entry.lastSeenAt < cutoff) {
        this.markOffline(riderId, entry, now);
        evicted.push(riderId);
      }
    }

    return evicted;
  }

  private markOffline(riderId: string, entry: LiveRiderLocation, now = Date.now()): void {
    entry.isOnline = false;
    this.removeFromCell(entry.cellKey, riderId);
    this.db.run(
      'UPDATE riders SET is_online = 0, updated_at = ? WHERE id = ?',
      now,
      riderId
    );
    for (const listener of this.onRiderOfflineListeners) {
      try {
        listener(riderId);
      } catch {
        // Isolate listener failures
      }
    }
  }

  public getStats(): { onlineRiders: number; activeCells: number; totalPings: number } {
    const now = Date.now();
    const cutoff = now - this.config.riderOfflineTimeoutMs;
    let onlineRiders = 0;
    for (const entry of this.riders.values()) {
      if (entry.isOnline && entry.lastSeenAt >= cutoff) {
        onlineRiders += 1;
      }
    }
    return {
      onlineRiders,
      activeCells: this.cells.size,
      totalPings: this.pingCount,
    };
  }
}
