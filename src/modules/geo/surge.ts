import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import type { GeoPoint } from '../../types';
import type { LocationStore } from './locationStore';
import { gridCellKey, neighborCellKeys } from './math';

export interface ZoneSurgeSnapshot {
  zone: string;
  demandOrders: number;
  availableRiders: number;
  ratio: number;
  multiplier: number;
  searchRadiusKm: number;
}

/**
 * Bonus: Surge-aware dispatch calculator.
 * Measures unassigned demand (READY/ACCEPTED orders) vs online riders in a 3km neighborhood.
 * Expands dispatch radius and boosts priority under high demand-to-supply ratios.
 */
export class SurgeService {
  constructor(
    private readonly db: AppDatabase,
    private readonly locationStore: LocationStore,
    private readonly config: AppConfig
  ) {}

  public getZoneSurge(center: GeoPoint): ZoneSurgeSnapshot {
    const zone = gridCellKey(center.lat, center.lng);
    if (!this.config.surgeEnabled) {
      return {
        zone,
        demandOrders: 0,
        availableRiders: this.locationStore.countOnlineInCells(center, this.config.dispatchRadiusKm),
        ratio: 0,
        multiplier: 1.0,
        searchRadiusKm: this.config.dispatchRadiusKm,
      };
    }

    const activeCellSet = new Set(neighborCellKeys(center.lat, center.lng, 3.0));
    const openOrders = this.db.all<{ pickup_lat: number; pickup_lng: number }>(
      "SELECT pickup_lat, pickup_lng FROM orders WHERE status IN ('ACCEPTED', 'READY') AND rider_id IS NULL"
    );

    let demandOrders = 0;
    for (const o of openOrders) {
      if (activeCellSet.has(gridCellKey(o.pickup_lat, o.pickup_lng))) {
        demandOrders += 1;
      }
    }

    const nearby = this.locationStore.findNearby(center, this.config.dispatchRadiusKm);
    let availableRiders = 0;
    if (nearby.length > 0) {
      const placeholders = nearby.map(() => '?').join(',');
      const riderRows = this.db.all<{ id: string; capacity: number; active_orders_count: number }>(
        `SELECT id, capacity, active_orders_count FROM riders WHERE id IN (${placeholders})`,
        ...nearby.map((r) => r.riderId)
      );
      for (const r of riderRows) {
        if (r.active_orders_count < r.capacity) availableRiders += 1;
      }
    }

    const ratio = availableRiders === 0 ? (demandOrders > 0 ? demandOrders + 1 : 0) : demandOrders / availableRiders;

    let multiplier = 1.0;
    if (ratio > 1.0 && ratio <= 1.5) multiplier = 1.25;
    else if (ratio > 1.5 && ratio <= 2.5) multiplier = 1.5;
    else if (ratio > 2.5 && ratio <= 4.0) multiplier = 2.0;
    else if (ratio > 4.0) multiplier = this.config.surgeMaxMultiplier;

    multiplier = Math.min(this.config.surgeMaxMultiplier, multiplier);

    // Dynamically expand dispatch radius under surge so starved orders reach farther riders
    const expanded = this.config.dispatchRadiusKm * Math.min(2.0, 1 + (multiplier - 1) * 0.75);
    const searchRadiusKm = Math.min(this.config.dispatchMaxRadiusKm, Number(expanded.toFixed(2)));

    return {
      zone,
      demandOrders,
      availableRiders,
      ratio: Number(ratio.toFixed(2)),
      multiplier: Number(multiplier.toFixed(2)),
      searchRadiusKm,
    };
  }

  public getAllActiveZones(): ZoneSurgeSnapshot[] {
    const openOrders = this.db.all<{ pickup_lat: number; pickup_lng: number }>(
      "SELECT pickup_lat, pickup_lng FROM orders WHERE status IN ('ACCEPTED', 'READY') AND rider_id IS NULL"
    );
    const seenZones = new Set<string>();
    const snapshots: ZoneSurgeSnapshot[] = [];
    for (const o of openOrders) {
      const z = gridCellKey(o.pickup_lat, o.pickup_lng);
      if (seenZones.has(z)) continue;
      seenZones.add(z);
      snapshots.push(this.getZoneSurge({ lat: o.pickup_lat, lng: o.pickup_lng }));
    }
    return snapshots;
  }
}
