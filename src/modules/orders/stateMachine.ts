import { Errors } from '../../errors';
import type { OrderRecord, OrderStatus, UserRole } from '../../types';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

const ROLE_ALLOWED_TARGETS: Record<string, UserRole[]> = {
  'PLACED->ACCEPTED': ['restaurant', 'admin'],
  'PLACED->CANCELLED': ['customer', 'restaurant', 'admin'],
  'ACCEPTED->READY': ['restaurant', 'admin'],
  'ACCEPTED->CANCELLED': ['restaurant', 'admin'],
  'READY->PICKED_UP': ['rider', 'admin'],
  'READY->CANCELLED': ['restaurant', 'admin'],
  'PICKED_UP->DELIVERED': ['rider', 'admin'],
};

export interface TransitionCheckInput {
  order: OrderRecord;
  targetStatus: OrderStatus;
  actorRole: UserRole;
  actorOwnsRestaurant: boolean;
  actorOwnsRider: boolean;
  actorIsCustomer: boolean;
}

export function assertValidTransition(input: TransitionCheckInput): void {
  const { order, targetStatus, actorRole, actorOwnsRestaurant, actorOwnsRider, actorIsCustomer } = input;
  const from = order.status;

  if (from === targetStatus) {
    throw Errors.conflict(
      'INVALID_STATE_TRANSITION',
      `Order is already in status '${from}'`,
      { from, to: targetStatus, allowed: ALLOWED_TRANSITIONS[from] }
    );
  }

  const allowedTargets = ALLOWED_TRANSITIONS[from];
  if (!allowedTargets.includes(targetStatus)) {
    throw Errors.conflict(
      'INVALID_STATE_TRANSITION',
      `Illegal order status transition from '${from}' to '${targetStatus}'`,
      { from, to: targetStatus, allowed: allowedTargets }
    );
  }

  const key = `${from}->${targetStatus}`;
  const allowedRoles = ROLE_ALLOWED_TARGETS[key] ?? [];
  if (!allowedRoles.includes(actorRole)) {
    throw Errors.forbidden(
      'ROLE_CANNOT_TRANSITION',
      `Role '${actorRole}' cannot transition order from '${from}' to '${targetStatus}'`
    );
  }

  if (actorRole === 'restaurant' && !actorOwnsRestaurant) {
    throw Errors.forbidden('RESTAURANT_MISMATCH', 'Restaurant does not own this order');
  }
  if (actorRole === 'customer' && !actorIsCustomer) {
    throw Errors.forbidden('CUSTOMER_MISMATCH', 'Customer does not own this order');
  }
  if (actorRole === 'rider' && !actorOwnsRider) {
    throw Errors.forbidden('RIDER_MISMATCH', 'Only the assigned rider can perform this transition');
  }

  // M6 payment gate: cannot accept an order until payment has succeeded.
  if (targetStatus === 'ACCEPTED' && order.payment_status !== 'SUCCEEDED') {
    throw Errors.conflict(
      'PAYMENT_REQUIRED',
      `Cannot accept order before payment succeeds (current payment_status: '${order.payment_status}')`
    );
  }

  if (targetStatus === 'PICKED_UP' && !order.rider_id) {
    throw Errors.conflict(
      'RIDER_NOT_ASSIGNED',
      'Cannot mark order as PICKED_UP before a rider is assigned'
    );
  }
}
