import crypto from 'node:crypto';

/**
 * G2 Simulator Script for Tomato Live.
 * Spawns 100 moving riders (pinging GPS) and 200 orders over HTTP against a running server,
 * accepts offers concurrently, drives deliveries to completion, and verifies invariants.
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 WEBHOOK_SECRET=whsec_aiopen_r2_test npm run simulate
 */
const BASE_URL = process.env.BASE_URL ?? 'http://localhost:3000';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const NUM_RIDERS = Number.parseInt(process.env.NUM_RIDERS ?? '100', 10);
const NUM_ORDERS = Number.parseInt(process.env.NUM_ORDERS ?? '200', 10);
const NUM_RESTAURANTS = Number.parseInt(process.env.NUM_RESTAURANTS ?? '12', 10);
const NUM_CUSTOMERS = Number.parseInt(process.env.NUM_CUSTOMERS ?? '50', 10);
const RIDER_CAPACITY = Number.parseInt(process.env.RIDER_CAPACITY ?? '2', 10);

interface RiderActor {
  id: string;
  token: string;
  capacity: number;
  lat: number;
  lng: number;
  activeOrders: Set<string>;
}

interface RestaurantActor {
  id: string;
  token: string;
}

interface CustomerActor {
  id: string;
  token: string;
}

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', WEBHOOK_SECRET).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function httpJson<T>(path: string, opts: RequestInit = {}): Promise<{ status: number; data: T }> {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...opts,
    headers: {
      'content-type': 'application/json',
      ...(opts.headers ?? {}),
    },
  });
  const data = (await res.json().catch(() => ({}))) as T;
  return { status: res.status, data };
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, index: number) => Promise<void>): Promise<void> {
  let idx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (idx < items.length) {
      const current = idx++;
      await fn(items[current], current);
    }
  });
  await Promise.all(workers);
}

async function main() {
  const startedAt = Date.now();
  console.log(`Tomato Live Simulator -> ${BASE_URL}`);
  console.log(`Config: ${NUM_RIDERS} riders (cap=${RIDER_CAPACITY}), ${NUM_ORDERS} orders, ${NUM_RESTAURANTS} restaurants`);

  const center = { lat: 12.9716, lng: 77.5946 };

  // 1. Provision actors using eval hook
  const actorsRes = await httpJson<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: RestaurantActor[];
    customers: CustomerActor[];
  }>('/api/eval/actors', {
    method: 'POST',
    body: JSON.stringify({
      riders: NUM_RIDERS,
      restaurants: NUM_RESTAURANTS,
      customers: NUM_CUSTOMERS,
      near: center,
      rider_capacity: RIDER_CAPACITY,
    }),
  });

  if (actorsRes.status !== 200) {
    throw new Error(`Failed to provision actors (is ENABLE_EVAL_HOOKS=true?): ${actorsRes.status} ${JSON.stringify(actorsRes.data)}`);
  }

  const riders: RiderActor[] = actorsRes.data.riders.map((r, i) => ({
    ...r,
    lat: center.lat + ((i % 10) - 5) * 0.004,
    lng: center.lng + (Math.floor(i / 10) - 5) * 0.004,
    activeOrders: new Set<string>(),
  }));
  const { restaurants, customers } = actorsRes.data;

  // 2. Send initial rider GPS pings & start periodic movement loop
  let running = true;
  const pingAllRiders = async () => {
    await runPool(riders, 25, async (r) => {
      // Simulate gentle random walk (~50-100m per tick)
      r.lat += (Math.random() - 0.5) * 0.0012;
      r.lng += (Math.random() - 0.5) * 0.0012;
      await httpJson(`/api/riders/${r.id}/location`, {
        method: 'POST',
        headers: { authorization: `Bearer ${r.token}` },
        body: JSON.stringify({ lat: r.lat, lng: r.lng, speed_kmh: 20 + Math.random() * 15 }),
      });
    });
  };

  await pingAllRiders();
  const moveTimer = setInterval(() => {
    if (running) void pingAllRiders();
  }, 5000);

  // 3. Create, pay, accept, and mark READY all orders
  console.log(`Creating and marking ${NUM_ORDERS} orders READY...`);
  const orderIds: string[] = [];
  const orderOwners = new Map<string, string>();
  const riderTokenById = new Map(riders.map((r) => [r.id, r.token]));

  await runPool(Array.from({ length: NUM_ORDERS }, (_, i) => i), 20, async (i) => {
    const cust = customers[i % customers.length];
    const rest = restaurants[i % restaurants.length];
    const orderRes = await httpJson<{ id: string; total: number }>('/api/orders', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cust.token}`,
        'idempotency-key': `sim-${startedAt}-${i}`,
      },
      body: JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Simulated Meal', quantity: 1, price: 199 + (i % 5) * 50 }],
        dropoff: {
          lat: center.lat + ((i % 10) - 5) * 0.005 + 0.008,
          lng: center.lng + (Math.floor(i / 20) - 5) * 0.005 + 0.008,
        },
      }),
    });
    if (orderRes.status !== 201) return;
    const { id, total } = orderRes.data;
    orderIds.push(id);

    const rawPay = JSON.stringify({
      id: `evt_sim_${startedAt}_${i}`,
      type: 'payment.succeeded',
      data: { order_id: id, amount: total },
    });
    await httpJson('/api/payments/webhook', {
      method: 'POST',
      headers: { 'x-signature': signWebhook(rawPay) },
      body: rawPay,
    });

    await httpJson(`/api/orders/${id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    await httpJson(`/api/orders/${id}/status`, {
      method: 'POST',
      headers: { authorization: `Bearer ${rest.token}` },
      body: JSON.stringify({ status: 'READY' }),
    });
  });

  // 4. Poll offers, accept concurrently, and complete deliveries
  let assignedCount = 0;
  let deliveredCount = 0;
  let doubleAssignments = 0;
  let maxObservedLoad = 0;

  console.log('Dispatching and completing orders...');
  const deadline = Date.now() + 90_000;

  while (Date.now() < deadline && deliveredCount < orderIds.length) {
    await runPool(riders, 25, async (r) => {
      const offersRes = await httpJson<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${r.id}/offers`,
        { headers: { authorization: `Bearer ${r.token}` } }
      );
      for (const off of offersRes.data.offers ?? []) {
        const acc = await httpJson<{ accepted?: boolean; order?: { id: string } }>(
          `/api/riders/${r.id}/offers/${off.offer_id}/accept`,
          { method: 'POST', headers: { authorization: `Bearer ${r.token}` } }
        );
        if (acc.status === 200) {
          const prevOwner = orderOwners.get(off.order_id);
          if (prevOwner && prevOwner !== r.id) {
            doubleAssignments += 1;
          }
          orderOwners.set(off.order_id, r.id);
          r.activeOrders.add(off.order_id);
          maxObservedLoad = Math.max(maxObservedLoad, r.activeOrders.size);
          assignedCount += 1;

          // Complete delivery promptly so rider frees capacity for remaining orders
          const tok = riderTokenById.get(r.id)!;
          await httpJson(`/api/orders/${off.order_id}/status`, {
            method: 'POST',
            headers: { authorization: `Bearer ${tok}` },
            body: JSON.stringify({ status: 'PICKED_UP' }),
          });
          const del = await httpJson(`/api/orders/${off.order_id}/status`, {
            method: 'POST',
            headers: { authorization: `Bearer ${tok}` },
            body: JSON.stringify({ status: 'DELIVERED' }),
          });
          if (del.status === 200) {
            r.activeOrders.delete(off.order_id);
            deliveredCount += 1;
          }
        }
      }
    });

    if (deliveredCount < orderIds.length) {
      await new Promise((res) => setTimeout(res, 750));
    }
  }

  running = false;
  clearInterval(moveTimer);

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log('\n--- Simulation Summary ---');
  console.log(`Elapsed:            ${elapsedSec}s`);
  console.log(`Orders created:     ${orderIds.length}`);
  console.log(`Orders assigned:    ${assignedCount}`);
  console.log(`Orders delivered:   ${deliveredCount}`);
  console.log(`Double assignments: ${doubleAssignments}`);
  console.log(`Max rider load:     ${maxObservedLoad} (limit: ${RIDER_CAPACITY})`);

  if (doubleAssignments > 0) {
    throw new Error(`FAIL: Detected ${doubleAssignments} double assignments!`);
  }
  if (maxObservedLoad > RIDER_CAPACITY) {
    throw new Error(`FAIL: Rider exceeded capacity (${maxObservedLoad} > ${RIDER_CAPACITY})!`);
  }
  console.log('PASS: Zero double assignments and strict capacity maintained.');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
