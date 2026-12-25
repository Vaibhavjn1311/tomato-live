import type { AppConfig } from '../../config';
import type { GeoPoint, OrderRecord } from '../../types';
import { haversineDistanceKm, travelTimeSeconds } from '../geo/math';

export interface EtaInput {
  order: Pick<
    OrderRecord,
    'status' | 'pickup_lat' | 'pickup_lng' | 'dropoff_lat' | 'dropoff_lng' | 'placed_at' | 'surge_multiplier'
  >;
  riderLocation: GeoPoint | null;
  riderSpeedKmh?: number | null;
  isBatched?: boolean;
  config: AppConfig;
}

export function calculateOrderEtaSeconds(input: EtaInput): number {
  const { order, riderLocation, riderSpeedKmh, isBatched, config } = input;

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return 0;
  }

  const pickup: GeoPoint = { lat: order.pickup_lat, lng: order.pickup_lng };
  const dropoff: GeoPoint = { lat: order.dropoff_lat, lng: order.dropoff_lng };

  // Blend observed rider speed with city average to avoid wildly noisy ETAs
  const effectiveSpeedKmh =
    riderSpeedKmh && riderSpeedKmh >= 8 && riderSpeedKmh <= 65
      ? riderSpeedKmh * 0.6 + config.riderAvgSpeedKmh * 0.4
      : config.riderAvgSpeedKmh;

  // Mild congestion factor under high surge
  const surgeFactor = 1 + Math.max(0, order.surge_multiplier - 1) * 0.15;
  const batchPenalty = isBatched ? config.batchStopPenaltySeconds : 0;

  if (order.status === 'PICKED_UP') {
    const origin = riderLocation ?? pickup;
    const remainingKm = haversineDistanceKm(origin, dropoff);
    return Math.round(travelTimeSeconds(remainingKm, effectiveSpeedKmh) * surgeFactor + batchPenalty);
  }

  if (order.status === 'READY') {
    const pickupToDropSec = travelTimeSeconds(haversineDistanceKm(pickup, dropoff), effectiveSpeedKmh);
    const riderToPickupSec = riderLocation
      ? travelTimeSeconds(haversineDistanceKm(riderLocation, pickup), effectiveSpeedKmh)
      : 180; // Assume ~3 min until nearest rider arrives when unassigned
    return Math.round((riderToPickupSec + pickupToDropSec) * surgeFactor + batchPenalty);
  }

  // PLACED / ACCEPTED: remaining prep time + delivery leg
  const elapsedPrepSec = Math.floor((Date.now() - order.placed_at) / 1000);
  const remainingPrepSec = Math.max(60, config.defaultPrepTimeSeconds - elapsedPrepSec);
  const deliverySec = travelTimeSeconds(haversineDistanceKm(pickup, dropoff), effectiveSpeedKmh);
  return Math.round((remainingPrepSec + deliverySec) * surgeFactor);
}
