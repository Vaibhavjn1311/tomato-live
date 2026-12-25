import type { GeoPoint } from '../../types';

const EARTH_RADIUS_KM = 6371;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

export function haversineDistanceKm(a: GeoPoint, b: GeoPoint): number {
  const dLat = (b.lat - a.lat) * DEG_TO_RAD;
  const dLng = (b.lng - a.lng) * DEG_TO_RAD;
  const lat1 = a.lat * DEG_TO_RAD;
  const lat2 = b.lat * DEG_TO_RAD;

  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDegrees(from: GeoPoint, to: GeoPoint): number {
  const lat1 = from.lat * DEG_TO_RAD;
  const lat2 = to.lat * DEG_TO_RAD;
  const dLng = (to.lng - from.lng) * DEG_TO_RAD;

  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  const deg = Math.atan2(y, x) * RAD_TO_DEG;
  return (deg + 360) % 360;
}

export function angleDifferenceDegrees(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

/**
 * Grid cell size ~1.1km at the equator (0.01 deg lat/lng).
 * Used for O(1) spatial index bucket updates and surge zone aggregation.
 */
export const GRID_CELL_DEG = 0.01;

export function gridCellKey(lat: number, lng: number): string {
  const r = Math.floor(lat / GRID_CELL_DEG);
  const c = Math.floor(lng / GRID_CELL_DEG);
  return `${r}:${c}`;
}

export function neighborCellKeys(lat: number, lng: number, radiusKm: number): string[] {
  const degLat = radiusKm / 111.32;
  const cosLat = Math.max(0.1, Math.cos(lat * DEG_TO_RAD));
  const degLng = radiusKm / (111.32 * cosLat);

  const rMin = Math.floor((lat - degLat) / GRID_CELL_DEG);
  const rMax = Math.floor((lat + degLat) / GRID_CELL_DEG);
  const cMin = Math.floor((lng - degLng) / GRID_CELL_DEG);
  const cMax = Math.floor((lng + degLng) / GRID_CELL_DEG);

  const keys: string[] = [];
  for (let r = rMin; r <= rMax; r++) {
    for (let c = cMin; c <= cMax; c++) {
      keys.push(`${r}:${c}`);
    }
  }
  return keys;
}

export function travelTimeSeconds(distanceKm: number, avgSpeedKmh: number, roadFactor = 1.25): number {
  const speed = Math.max(5, avgSpeedKmh);
  const roadDistanceKm = distanceKm * roadFactor;
  return Math.max(15, Math.round((roadDistanceKm / speed) * 3600));
}
