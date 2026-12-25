import { loadConfig } from '../src/config';
import { AppDatabase } from '../src/db/database';
import { hashPassword } from '../src/modules/auth/password';

/**
 * Idempotent local demo seed script.
 * Creates realistic accounts, a restaurant, two riders, and sample orders so every
 * endpoint in Swagger UI (/docs) can be tested immediately with real IDs.
 *
 * Usage:
 *   npm run seed
 */
function main() {
  const config = loadConfig();
  const db = new AppDatabase(config.sqlitePath);
  const now = Date.now();
  const passwordHash = hashPassword('password123');

  const ensureUser = (id: string, email: string, name: string, role: 'customer' | 'restaurant' | 'rider' | 'admin'): string => {
    const existing = db.get<{ id: string }>('SELECT id FROM users WHERE email = ?', email);
    if (existing) return existing.id;
    db.run(
      'INSERT INTO users (id, email, password_hash, name, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      email,
      passwordHash,
      name,
      role,
      now
    );
    return id;
  };

  let customerId = '';
  let restaurantId = 'rest_demo_spice';
  let rider1Id = 'rider_demo_1';
  let rider2Id = 'rider_demo_2';

  db.transaction(() => {
    customerId = ensureUser('usr_demo_alice', 'alice@example.com', 'Alice', 'customer');
    const restUserId = ensureUser('usr_demo_spice', 'spice@example.com', 'Spice Garden', 'restaurant');
    const rider1UserId = ensureUser('usr_demo_rider_1', 'rider1@example.com', 'Ravi Kumar', 'rider');
    const rider2UserId = ensureUser('usr_demo_rider_2', 'rider2@example.com', 'Priya Singh', 'rider');
    ensureUser('usr_demo_admin', 'admin@example.com', 'Tomato Admin', 'admin');

    const existingRest = db.get<{ id: string }>('SELECT id FROM restaurants WHERE user_id = ?', restUserId);
    if (existingRest) {
      restaurantId = existingRest.id;
    } else {
      db.run(
        'INSERT INTO restaurants (id, user_id, name, lat, lng, avg_prep_seconds, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        restaurantId,
        restUserId,
        'Spice Garden',
        12.9716,
        77.5946,
        600,
        now
      );
    }

    const existingR1 = db.get<{ id: string }>('SELECT id FROM riders WHERE user_id = ?', rider1UserId);
    if (existingR1) {
      rider1Id = existingR1.id;
    } else {
      db.run(
        'INSERT INTO riders (id, user_id, name, capacity, active_orders_count, is_online, lat, lng, heading, speed_kmh, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, 2, 0, 1, 12.9720, 77.5950, 45, 24, ?, ?, ?)',
        rider1Id,
        rider1UserId,
        'Ravi Kumar',
        now,
        now,
        now
      );
    }

    const existingR2 = db.get<{ id: string }>('SELECT id FROM riders WHERE user_id = ?', rider2UserId);
    if (existingR2) {
      rider2Id = existingR2.id;
    } else {
      db.run(
        'INSERT INTO riders (id, user_id, name, capacity, active_orders_count, is_online, lat, lng, heading, speed_kmh, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, 2, 0, 1, 12.9740, 77.5970, 90, 22, ?, ?, ?)',
        rider2Id,
        rider2UserId,
        'Priya Singh',
        now,
        now,
        now
      );
    }

    // Seed a PLACED order ready for payment webhook & acceptance testing
    const demoPlacedId = 'ord_demo_placed';
    if (!db.get<{ id: string }>('SELECT id FROM orders WHERE id = ?', demoPlacedId)) {
      db.run(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, status, payment_status,
          total, currency, items_json,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address,
          surge_multiplier, batch_id, eta_seconds, promised_at,
          placed_at, created_at, updated_at
        ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', 500, 'INR', ?, 12.9716, 77.5946, 12.985, 77.605, 'Indiranagar, Bengaluru', 1.0, NULL, 960, ?, ?, ?, ?)`,
        demoPlacedId,
        customerId,
        restaurantId,
        JSON.stringify([{ name: 'Veg Biryani', quantity: 2, price: 250 }]),
        now + 25 * 60_000,
        now,
        now,
        now
      );
      db.run(
        'INSERT INTO order_events (id, order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?)',
        'evt_demo_placed_1',
        demoPlacedId,
        'ORDER_PLACED',
        'PLACED',
        customerId,
        'customer',
        JSON.stringify({ total: 500 }),
        now
      );
    }

    // Seed a DELIVERED order with full timeline events for inspection
    const demoDoneId = 'ord_demo_delivered';
    if (!db.get<{ id: string }>('SELECT id FROM orders WHERE id = ?', demoDoneId)) {
      db.run(
        `INSERT INTO orders (
          id, customer_id, restaurant_id, rider_id, status, payment_status,
          total, currency, items_json,
          pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, dropoff_address,
          surge_multiplier, batch_id, eta_seconds, promised_at,
          placed_at, accepted_at, ready_at, picked_up_at, delivered_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'DELIVERED', 'SUCCEEDED', 320, 'INR', ?, 12.9716, 77.5946, 12.982, 77.602, 'Koramangala, Bengaluru', 1.0, NULL, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
        demoDoneId,
        customerId,
        restaurantId,
        rider1Id,
        JSON.stringify([{ name: 'Paneer Tikka Roll', quantity: 2, price: 160 }]),
        now - 10 * 60_000,
        now - 35 * 60_000,
        now - 32 * 60_000,
        now - 24 * 60_000,
        now - 20 * 60_000,
        now - 12 * 60_000,
        now - 35 * 60_000,
        now - 12 * 60_000
      );
      const events = [
        ['evt_demo_done_1', 'ORDER_PLACED', null, 'PLACED', customerId, 'customer', now - 35 * 60_000],
        ['evt_demo_done_2', 'PAYMENT_SUCCEEDED', 'PLACED', 'PLACED', 'payment_webhook', 'system', now - 34 * 60_000],
        ['evt_demo_done_3', 'STATUS_ACCEPTED', 'PLACED', 'ACCEPTED', restUserId, 'restaurant', now - 32 * 60_000],
        ['evt_demo_done_4', 'STATUS_READY', 'ACCEPTED', 'READY', restUserId, 'restaurant', now - 24 * 60_000],
        ['evt_demo_done_5', 'RIDER_ASSIGNED', 'READY', 'READY', rider1UserId, 'rider', now - 23 * 60_000],
        ['evt_demo_done_6', 'STATUS_PICKED_UP', 'READY', 'PICKED_UP', rider1UserId, 'rider', now - 20 * 60_000],
        ['evt_demo_done_7', 'STATUS_DELIVERED', 'PICKED_UP', 'DELIVERED', rider1UserId, 'rider', now - 12 * 60_000],
      ] as const;
      for (const [eid, type, fromS, toS, actorId, actorRole, ts] of events) {
        db.run(
          'INSERT INTO order_events (id, order_id, event_type, from_status, to_status, actor_id, actor_role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          eid,
          demoDoneId,
          type,
          fromS,
          toS,
          actorId,
          actorRole,
          ts
        );
      }
    }
  });

  db.close();

  console.log('Seed completed cleanly!');
  console.log('DB:', config.sqlitePath);
  console.log('Accounts (password for seeded accounts: password123):');
  console.log('  customer:   alice@example.com');
  console.log('  restaurant: spice@example.com  -> restaurant_id:', restaurantId);
  console.log('  rider 1:    rider1@example.com -> rider_id:', rider1Id);
  console.log('  rider 2:    rider2@example.com -> rider_id:', rider2Id);
  console.log('  admin:      admin@example.com');
  console.log('Orders:');
  console.log('  PLACED (unpaid): ord_demo_placed (total: 500)');
  console.log('  DELIVERED:       ord_demo_delivered (total: 320)');
}

main();
