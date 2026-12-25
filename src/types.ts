export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED' | 'CANCELLED';

export type DispatchJobStatus = 'PENDING' | 'PROCESSING' | 'RETRY' | 'COMPLETED' | 'CANCELLED';

export type DelayReasonCode =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_PREP_DELAY'
  | 'NO_RIDERS_AVAILABLE'
  | 'RIDER_OFFER_TIMEOUT'
  | 'RIDER_OFFLINE'
  | 'TRAFFIC_OR_DISTANCE'
  | 'CANCELLED'
  | 'UNKNOWN';

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface OrderItem {
  id?: string;
  name: string;
  quantity: number;
  price: number;
}

export interface AuthUser {
  sub: string;
  role: UserRole;
  email: string;
  name: string;
}

export interface RiderRecord {
  id: string;
  user_id: string;
  name: string;
  capacity: number;
  active_orders_count: number;
  is_online: number;
  lat: number | null;
  lng: number | null;
  heading: number | null;
  speed_kmh: number | null;
  last_seen_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface RestaurantRecord {
  id: string;
  user_id: string;
  name: string;
  lat: number;
  lng: number;
  avg_prep_seconds: number;
  created_at: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  currency: string;
  items_json: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  dropoff_address: string | null;
  surge_multiplier: number;
  batch_id: string | null;
  eta_seconds: number | null;
  promised_at: number;
  placed_at: number;
  accepted_at: number | null;
  ready_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  cancellation_reason: string | null;
  created_at: number;
  updated_at: number;
}

export interface OrderDTO {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  currency: string;
  items: OrderItem[];
  pickup: GeoPoint;
  dropoff: GeoPoint & { address?: string | null };
  surge_multiplier: number;
  batch_id: string | null;
  eta_seconds: number | null;
  promised_at: string;
  placed_at: string;
  accepted_at: string | null;
  ready_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  cancellation_reason: string | null;
  created_at: string;
  updated_at: string;
}

export function serializeOrder(row: OrderRecord): OrderDTO {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    total: Number(row.total.toFixed(2)),
    currency: row.currency,
    items: JSON.parse(row.items_json) as OrderItem[],
    pickup: { lat: row.pickup_lat, lng: row.pickup_lng },
    dropoff: {
      lat: row.dropoff_lat,
      lng: row.dropoff_lng,
      address: row.dropoff_address,
    },
    surge_multiplier: Number(row.surge_multiplier.toFixed(2)),
    batch_id: row.batch_id,
    eta_seconds: row.eta_seconds,
    promised_at: new Date(row.promised_at).toISOString(),
    placed_at: new Date(row.placed_at).toISOString(),
    accepted_at: row.accepted_at ? new Date(row.accepted_at).toISOString() : null,
    ready_at: row.ready_at ? new Date(row.ready_at).toISOString() : null,
    picked_up_at: row.picked_up_at ? new Date(row.picked_up_at).toISOString() : null,
    delivered_at: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
    cancelled_at: row.cancelled_at ? new Date(row.cancelled_at).toISOString() : null,
    cancellation_reason: row.cancellation_reason,
    created_at: new Date(row.created_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
  };
}
