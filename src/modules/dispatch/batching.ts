import type { AppConfig } from '../../config';
import type { GeoPoint, OrderRecord } from '../../types';
import { angleDifferenceDegrees, bearingDegrees, haversineDistanceKm } from './../geo/math';

export interface BatchCompatibility {
  compatible: boolean;
  detourKm: number;
  withOrderId: string | null;
  reason?: string;
}

/**
 * Bonus: Route batching compatibility check for riders carrying 1 active order
 * who still have spare capacity (< rider.capacity).
 * Allows pairing 2 orders on one route when pickups are close and dropoffs share
 * a compatible direction/corridor within the detour budget.
 */
export function evaluateBatchCompatibility(
  riderPos: GeoPoint,
  activeOrders: OrderRecord[],
  candidateOrder: OrderRecord,
  config: AppConfig
): BatchCompatibility {
  if (activeOrders.length === 0) {
    return { compatible: true, detourKm: 0, withOrderId: null };
  }

  if (!config.batchingEnabled) {
    return {
      compatible: false,
      detourKm: Infinity,
      withOrderId: null,
      reason: 'batching_disabled',
    };
  }

  // Keep batches focused to 2 orders max on a single route corridor
  if (activeOrders.length >= 2) {
    return {
      compatible: false,
      detourKm: Infinity,
      withOrderId: null,
      reason: 'max_batch_size_reached',
    };
  }

  const existing = activeOrders[0];
  const existingPickup: GeoPoint = { lat: existing.pickup_lat, lng: existing.pickup_lng };
  const existingDropoff: GeoPoint = { lat: existing.dropoff_lat, lng: existing.dropoff_lng };
  const newPickup: GeoPoint = { lat: candidateOrder.pickup_lat, lng: candidateOrder.pickup_lng };
  const newDropoff: GeoPoint = { lat: candidateOrder.dropoff_lat, lng: candidateOrder.dropoff_lng };

  // Don't force a big backtrack if the existing order is already picked up and far away from new pickup
  const pickupGapKm = haversineDistanceKm(existingPickup, newPickup);
  const riderToNewPickupKm = haversineDistanceKm(riderPos, newPickup);
  if (Math.min(pickupGapKm, riderToNewPickupKm) > config.batchMaxPickupDetourKm) {
    return {
      compatible: false,
      detourKm: riderToNewPickupKm,
      withOrderId: existing.id,
      reason: 'pickup_too_far',
    };
  }

  // Compare dropoff heading alignment from the pickup centroid
  const bearingExisting = bearingDegrees(existingPickup, existingDropoff);
  const bearingNew = bearingDegrees(newPickup, newDropoff);
  const bearingDiff = angleDifferenceDegrees(bearingExisting, bearingNew);

  // Estimate extra route distance: rider -> newPickup -> closerDrop -> fartherDrop vs sequential single trip
  const baseSingleKm =
    haversineDistanceKm(riderPos, existingPickup) +
    haversineDistanceKm(existingPickup, existingDropoff);
  const routeOptionA =
    haversineDistanceKm(riderPos, newPickup) +
    haversineDistanceKm(newPickup, existingDropoff) +
    haversineDistanceKm(existingDropoff, newDropoff);
  const routeOptionB =
    haversineDistanceKm(riderPos, newPickup) +
    haversineDistanceKm(newPickup, newDropoff) +
    haversineDistanceKm(newDropoff, existingDropoff);
  const bestCombinedKm = Math.min(routeOptionA, routeOptionB);
  const addedDetourKm = Math.max(0, bestCombinedKm - baseSingleKm);

  const aligned = bearingDiff <= config.batchMaxDropoffBearingDeg;
  const withinDetour = addedDetourKm <= config.batchMaxRouteDetourKm;

  if (aligned || withinDetour) {
    return {
      compatible: true,
      detourKm: Number(addedDetourKm.toFixed(3)),
      withOrderId: existing.id,
    };
  }

  return {
    compatible: false,
    detourKm: Number(addedDetourKm.toFixed(3)),
    withOrderId: existing.id,
    reason: 'dropoff_direction_mismatch',
  };
}
