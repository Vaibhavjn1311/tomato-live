import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, it } from 'node:test';
import { buildApp } from '../src/app';
import { executeSupportTool } from '../src/modules/support/tools';

const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function signWebhookBody(rawBody: string, secret = WEBHOOK_SECRET, timestamp?: number): string {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const v1 = crypto.createHmac('sha256', secret).update(`${t}.${rawBody}`).digest('hex');
  return `t=${t},v1=${v1}`;
}

async function createTestApp(overrides: Record<string, unknown> = {}) {
  const ctx = await buildApp({
    nodeEnv: 'test',
    sqlitePath: ':memory:',
    enableEvalHooks: true,
    paymentWebhookSecret: WEBHOOK_SECRET,
    dispatchPollIntervalMs: 5000, // Tests trigger worker.tick() deterministically or let queue wake it
    dispatchOfferTimeoutMs: 30_000,
    riderOfflineTimeoutMs: 60_000,
    rateLimitEnabled: true,
    rateLimitDefaultMax: 500,
    rateLimitLocationMax: 1000,
    rateLimitSupportMax: 50,
    ...overrides,
  });
  return ctx;
}

describe('Tomato Live Integration Suite', () => {
  it('enforces eval hooks flag, returns exact actor schema, and exposes /docs', async () => {
    const disabled = await createTestApp({ enableEvalHooks: false });
    const disabledRes = await disabled.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
    });
    assert.equal(disabledRes.statusCode, 404);
    await disabled.app.close();

    const ctx = await createTestApp();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/eval/actors',
      payload: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.riders.length, 2);
    assert.equal(body.restaurants.length, 1);
    assert.equal(body.customers.length, 1);
    assert.ok(body.riders[0].id && body.riders[0].token && body.riders[0].capacity === 2);
    assert.ok(body.restaurants[0].id && body.restaurants[0].token);
    assert.ok(body.customers[0].id && body.customers[0].token);

    const docsRes = await ctx.app.inject({ method: 'GET', url: '/docs/json' });
    assert.equal(docsRes.statusCode, 200);
    assert.equal(docsRes.json().info.title, 'Tomato Live API');

    await ctx.app.close();
  });

  it('enforces auth, roles, validation, consistent errors, and idempotent order creation', async () => {
    const ctx = await createTestApp();
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } },
      })
    ).json();
    const custToken = actors.customers[0].token;
    const riderToken = actors.riders[0].token;
    const restId = actors.restaurants[0].id;

    // Missing token -> consistent error envelope
    const unauth = await ctx.app.inject({ method: 'GET', url: '/api/orders' });
    assert.equal(unauth.statusCode, 401);
    assert.ok(unauth.json().error.code && unauth.json().error.message);

    // Wrong role (rider cannot create order)
    const wrongRole = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${riderToken}`, 'idempotency-key': 'k1' },
      payload: { restaurant_id: restId, items: [{ name: 'Biryani', quantity: 1, price: 250 }] },
    });
    assert.equal(wrongRole.statusCode, 403);

    // Missing Idempotency-Key
    const noKey = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}` },
      payload: { restaurant_id: restId, items: [{ name: 'Biryani', quantity: 1, price: 250 }] },
    });
    assert.equal(noKey.statusCode, 400);
    assert.equal(noKey.json().error.code, 'MISSING_IDEMPOTENCY_KEY');

    // Create order
    const payload = {
      restaurant_id: restId,
      items: [{ name: 'Biryani', quantity: 2, price: 250 }],
      dropoff: { lat: 12.985, lng: 77.605, address: 'Indiranagar' },
    };
    const create1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': 'idem-abc' },
      payload,
    });
    assert.equal(create1.statusCode, 201);
    const order1 = create1.json();
    assert.ok(order1.id);
    assert.equal(order1.status, 'PLACED');
    assert.equal(order1.total, 500);

    // Replay same key & payload -> same order ID
    const create2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': 'idem-abc' },
      payload,
    });
    assert.equal(create2.statusCode, 201);
    assert.equal(create2.headers['idempotency-replayed'], 'true');
    assert.equal(create2.json().id, order1.id);

    // Reuse same key with different payload -> 409 Conflict
    const conflict = await ctx.app.inject({
      method: 'POST',
      url: '/api/orders',
      headers: { authorization: `Bearer ${custToken}`, 'idempotency-key': 'idem-abc' },
      payload: { ...payload, items: [{ name: 'Dosa', quantity: 1, price: 100 }] },
    });
    assert.equal(conflict.statusCode, 409);
    assert.equal(conflict.json().error.code, 'IDEMPOTENCY_KEY_REUSED');

    await ctx.app.close();
  });

  it('rejects forged/replayed webhooks, deduplicates valid events, and gates ACCEPTED on payment', async () => {
    const ctx = await createTestApp();
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } },
      })
    ).json();

    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${actors.customers[0].token}`, 'idempotency-key': 'pay-1' },
        payload: { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Pizza', quantity: 1, price: 400 }] },
      })
    ).json();

    // Cannot ACCEPT before payment
    const acceptEarly = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    assert.equal(acceptEarly.statusCode, 409);
    assert.equal(acceptEarly.json().error.code, 'PAYMENT_REQUIRED');

    // Forged signature rejected
    const rawBody = JSON.stringify({ id: 'evt_pay_1', type: 'payment.succeeded', data: { order_id: order.id, amount: 400 } });
    const forged = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(rawBody, 'wrong_secret') },
      payload: rawBody,
    });
    assert.equal(forged.statusCode, 401);
    assert.equal(forged.json().error.code, 'INVALID_SIGNATURE');

    // Stale replay timestamp rejected
    const oldTs = Math.floor(Date.now() / 1000) - 999;
    const stale = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(rawBody, WEBHOOK_SECRET, oldTs) },
      payload: rawBody,
    });
    assert.equal(stale.statusCode, 401);
    assert.equal(stale.json().error.code, 'SIGNATURE_EXPIRED');

    // Valid signature accepted (with unusual whitespace to verify rawBody hashing)
    const spacedRaw = `{  "id": "evt_pay_1", "type": "payment.succeeded", "data": { "order_id": "${order.id}", "amount": 400 }  }`;
    const validSig = signWebhookBody(spacedRaw, WEBHOOK_SECRET);
    const ok1 = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': validSig },
      payload: spacedRaw,
    });
    assert.equal(ok1.statusCode, 200);
    assert.equal(ok1.json().duplicate, false);
    assert.equal(ok1.json().payment_status, 'SUCCEEDED');

    // Duplicate event processed idempotently
    const ok2 = await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': validSig },
      payload: spacedRaw,
    });
    assert.equal(ok2.statusCode, 200);
    assert.equal(ok2.json().duplicate, true);

    // Illegal jump PLACED -> READY rejected
    const illegal = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'READY' },
    });
    assert.equal(illegal.statusCode, 409);
    assert.equal(illegal.json().error.code, 'INVALID_STATE_TRANSITION');

    // Legal transition PLACED -> ACCEPTED succeeds now
    const accepted = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${actors.restaurants[0].token}` },
      payload: { status: 'ACCEPTED' },
    });
    assert.equal(accepted.statusCode, 200);
    assert.equal(accepted.json().status, 'ACCEPTED');

    await ctx.app.close();
  });

  it('prevents double assignment, rejects late accepts after 30s timeout, and reassigns to next rider', async () => {
    const ctx = await createTestApp({ dispatchOfferTimeoutMs: 200 });
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 1 },
      })
    ).json();
    const [riderA, riderB] = actors.riders;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    // Rider A closer (~200m), Rider B slightly farther (~800m)
    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${riderA.id}/location`,
      headers: { authorization: `Bearer ${riderA.token}` },
      payload: { lat: 12.972, lng: 77.595 },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${riderB.id}/location`,
      headers: { authorization: `Bearer ${riderB.token}` },
      payload: { lat: 12.978, lng: 77.600 },
    });

    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'disp-1' },
        payload: { restaurant_id: rest.id, items: [{ name: 'Burger', quantity: 1, price: 200 }] },
      })
    ).json();

    const payRaw = JSON.stringify({ id: 'evt_disp_1', type: 'payment.succeeded', data: { order_id: order.id, amount: 200 } });
    await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(payRaw) },
      payload: payRaw,
    });

    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });

    await ctx.dispatchWorker.tick();

    // Nearest rider A receives offer first
    const offersA = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${riderA.id}/offers`,
        headers: { authorization: `Bearer ${riderA.token}` },
      })
    ).json();
    assert.equal(offersA.offers.length, 1);
    assert.equal(offersA.offers[0].order_id, order.id);
    const expiredOfferId = offersA.offers[0].offer_id;

    // Wait past 200ms offer timeout
    await new Promise((r) => setTimeout(r, 260));
    await ctx.dispatchWorker.tick();

    // Late accept by Rider A MUST fail with 409 OFFER_EXPIRED
    const lateAccept = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${riderA.id}/offers/${expiredOfferId}/accept`,
      headers: { authorization: `Bearer ${riderA.token}` },
    });
    assert.equal(lateAccept.statusCode, 409);
    assert.equal(lateAccept.json().error.code, 'OFFER_EXPIRED');

    // Offer moved to Rider B
    const offersB = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${riderB.id}/offers`,
        headers: { authorization: `Bearer ${riderB.token}` },
      })
    ).json();
    assert.equal(offersB.offers.length, 1);
    assert.equal(offersB.offers[0].order_id, order.id);

    // Parallel race: Rider B fires 5 simultaneous accept requests for the same offer
    const raceResults = await Promise.all(
      Array.from({ length: 5 }, () =>
        ctx.app.inject({
          method: 'POST',
          url: `/api/riders/${riderB.id}/offers/${offersB.offers[0].offer_id}/accept`,
          headers: { authorization: `Bearer ${riderB.token}` },
        })
      )
    );
    const wins = raceResults.filter((r) => r.statusCode === 200);
    const conflicts = raceResults.filter((r) => r.statusCode === 409);
    assert.equal(wins.length, 1, 'Exactly one parallel accept must win');
    assert.equal(conflicts.length, 4, 'All losing parallel accepts must return 409');

    // Full delivery lifecycle: READY -> PICKED_UP -> DELIVERED
    const picked = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${riderB.token}` },
      payload: { status: 'PICKED_UP' },
    });
    assert.equal(picked.statusCode, 200);
    assert.equal(picked.json().status, 'PICKED_UP');

    const delivered = await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${riderB.token}` },
      payload: { status: 'DELIVERED' },
    });
    assert.equal(delivered.statusCode, 200);
    assert.equal(delivered.json().status, 'DELIVERED');
    assert.equal(delivered.json().eta_seconds, 0);

    await ctx.app.close();
  });

  it('evicts riders silent for >60s and supports batching 2 orders on one route + surge scaling', async () => {
    const ctx = await createTestApp({ riderOfflineTimeoutMs: 60_000, batchingEnabled: true, surgeEnabled: true });
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 2, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
      })
    ).json();
    const [activeRider, staleRider] = actors.riders;
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    // Stale rider last seen 65s ago -> must be evicted offline
    ctx.locationStore.updateLocation(staleRider.id, 12.9716, 77.5946, { timestamp: Date.now() - 65_000 });
    const evicted = ctx.locationStore.evictOfflineRiders();
    assert.ok(evicted.includes(staleRider.id));
    assert.equal(ctx.locationStore.isOnline(staleRider.id), false);

    // Active rider online right at the restaurant with capacity 2
    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${activeRider.id}/location`,
      headers: { authorization: `Bearer ${activeRider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });

    // Helper to create paid READY order in same corridor (north-east)
    const createReadyOrder = async (key: string, dropLat: number, dropLng: number) => {
      const o = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/orders',
          headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': key },
          payload: {
            restaurant_id: rest.id,
            items: [{ name: 'Wrap', quantity: 1, price: 150 }],
            dropoff: { lat: dropLat, lng: dropLng },
          },
        })
      ).json();
      const raw = JSON.stringify({ id: `evt_${key}`, type: 'payment.succeeded', data: { order_id: o.id, amount: 150 } });
      await ctx.app.inject({
        method: 'POST',
        url: '/api/payments/webhook',
        headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(raw) },
        payload: raw,
      });
      await ctx.app.inject({
        method: 'POST',
        url: `/api/orders/${o.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'ACCEPTED' },
      });
      await ctx.app.inject({
        method: 'POST',
        url: `/api/orders/${o.id}/status`,
        headers: { authorization: `Bearer ${rest.token}` },
        payload: { status: 'READY' },
      });
      return o;
    };

    const order1 = await createReadyOrder('batch-1', 12.985, 77.605);
    await ctx.dispatchWorker.tick();

    const off1 = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${activeRider.id}/offers`,
        headers: { authorization: `Bearer ${activeRider.token}` },
      })
    ).json().offers[0];
    assert.equal(off1.order_id, order1.id);

    const acc1 = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${activeRider.id}/offers/${off1.offer_id}/accept`,
      headers: { authorization: `Bearer ${activeRider.token}` },
    });
    assert.equal(acc1.statusCode, 200);

    // Order 2 heading in the same NE direction -> should batch onto activeRider
    const order2 = await createReadyOrder('batch-2', 12.990, 77.610);
    // Create order 3 so demand/supply triggers surge multiplier > 1
    await createReadyOrder('surge-3', 12.992, 77.612);

    const surgeSnap = ctx.surgeService.getZoneSurge({ lat: 12.9716, lng: 77.5946 });
    assert.ok(surgeSnap.multiplier > 1.0, `Expected surge > 1.0, got ${surgeSnap.multiplier}`);

    await ctx.dispatchWorker.tick();
    const off2List = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${activeRider.id}/offers`,
        headers: { authorization: `Bearer ${activeRider.token}` },
      })
    ).json().offers;
    assert.equal(off2List.length, 1);
    assert.equal(off2List[0].is_batched, true);

    const acc2 = await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${activeRider.id}/offers/${off2List[0].offer_id}/accept`,
      headers: { authorization: `Bearer ${activeRider.token}` },
    });
    assert.equal(acc2.statusCode, 200);
    assert.ok(acc2.json().order.batch_id, 'Second order should share a batch_id');

    // Rider is now at capacity (2/2) -> must NOT receive offer for order 3
    await ctx.dispatchWorker.tick();
    const off3List = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${activeRider.id}/offers`,
        headers: { authorization: `Bearer ${activeRider.token}` },
      })
    ).json().offers;
    assert.equal(off3List.length, 0);

    await ctx.app.close();
  });

  it('streams realtime SSE tracking events and updates ETA as rider moves', async () => {
    const ctx = await createTestApp();
    const address = await ctx.app.listen({ port: 0, host: '127.0.0.1' });

    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 }, rider_capacity: 2 },
      })
    ).json();
    const rider = actors.riders[0];
    const rest = actors.restaurants[0];
    const cust = actors.customers[0];

    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.97, lng: 77.59 },
    });

    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${cust.token}`, 'idempotency-key': 'sse-1' },
        payload: {
          restaurant_id: rest.id,
          items: [{ name: 'Pasta', quantity: 1, price: 320 }],
          dropoff: { lat: 12.99, lng: 77.61 },
        },
      })
    ).json();

    const raw = JSON.stringify({ id: 'evt_sse_1', type: 'payment.succeeded', data: { order_id: order.id, amount: 320 } });
    await ctx.app.inject({
      method: 'POST',
      url: '/api/payments/webhook',
      headers: { 'content-type': 'application/json', 'x-signature': signWebhookBody(raw) },
      payload: raw,
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'ACCEPTED' },
    });
    await ctx.app.inject({
      method: 'POST',
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: 'READY' },
    });
    await ctx.dispatchWorker.tick();

    const offer = (
      await ctx.app.inject({
        method: 'GET',
        url: `/api/riders/${rider.id}/offers`,
        headers: { authorization: `Bearer ${rider.token}` },
      })
    ).json().offers[0];
    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`,
      headers: { authorization: `Bearer ${rider.token}` },
    });

    // Connect live SSE stream
    const ac = new AbortController();
    const sseRes = await fetch(`${address}/api/orders/${order.id}/track`, {
      headers: { authorization: `Bearer ${cust.token}` },
      signal: ac.signal,
    });
    assert.equal(sseRes.status, 200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();

    let collected = '';
    const readChunk = async () => {
      const { value } = await reader.read();
      if (value) collected += decoder.decode(value, { stream: true });
    };

    // Initial snapshot arrives immediately
    await readChunk();
    assert.ok(collected.includes('event: snapshot'));

    // Move rider closer to dropoff -> SSE location event arrives with updated ETA
    await ctx.app.inject({
      method: 'POST',
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.985, lng: 77.605, speed_kmh: 30 },
    });

    await readChunk();
    assert.ok(collected.includes('event: location'));
    assert.ok(collected.includes('eta_seconds'));

    ac.abort();
    await ctx.app.close();
  });

  it('returns 503 when GEMINI_API_KEY is missing and grounds support tools on real DB data', async () => {
    const ctx = await createTestApp({ geminiApiKey: undefined });
    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 0, restaurants: 1, customers: 1, near: { lat: 12.97, lng: 77.59 } },
      })
    ).json();
    const order = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/orders',
        headers: { authorization: `Bearer ${actors.customers[0].token}`, 'idempotency-key': 'sup-1' },
        payload: { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Noodles', quantity: 1, price: 180 }] },
      })
    ).json();

    const askRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/support/ask',
      headers: { authorization: `Bearer ${actors.customers[0].token}` },
      payload: { question: 'Where is my order?', order_id: order.id },
    });
    assert.equal(askRes.statusCode, 503);
    assert.equal(askRes.json().error.code, 'AI_PROVIDER_NOT_CONFIGURED');

    // Verify tool executor reads exact real status and records ops delay classification
    const statusTool = executeSupportTool(
      { db: ctx.db, config: ctx.config, locationStore: ctx.locationStore, allowedOrderId: order.id },
      'get_order_status',
      { order_id: order.id }
    );
    assert.equal(statusTool.status, 'PLACED');
    assert.equal(statusTool.payment_status, 'PENDING');

    const classifyTool = executeSupportTool(
      { db: ctx.db, config: ctx.config, locationStore: ctx.locationStore, allowedOrderId: order.id },
      'record_delay_classification',
      { order_id: order.id, reason_code: 'PAYMENT_PENDING', severity: 'LOW', summary: 'Waiting on payment webhook' }
    );
    assert.equal(classifyTool.recorded, true);

    await ctx.app.close();
  });

  it('enforces rate limiting with 429 and Retry-After header', async () => {
    const ctx = await createTestApp({ rateLimitEnabled: true, rateLimitDefaultMax: 3, rateLimitWindowMs: 60_000 });
    for (let i = 0; i < 3; i++) {
      const r = await ctx.app.inject({ method: 'GET', url: '/api/surge' });
      assert.equal(r.statusCode, 200);
    }
    const blocked = await ctx.app.inject({ method: 'GET', url: '/api/surge' });
    assert.equal(blocked.statusCode, 429);
    assert.equal(blocked.json().error.code, 'RATE_LIMIT_EXCEEDED');
    assert.ok(blocked.headers['retry-after']);
    await ctx.app.close();
  });

  it('handles 100 riders and 200 concurrent READY orders with zero double assignment and strict capacity', async () => {
    const ctx = await createTestApp({
      dispatchOfferTimeoutMs: 30_000,
      dispatchRadiusKm: 8.0,
      batchingEnabled: true,
      rateLimitEnabled: false,
    });

    const actors = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/eval/actors',
        payload: { riders: 100, restaurants: 10, customers: 50, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
      })
    ).json();

    // Place 100 riders around the city
    for (let i = 0; i < actors.riders.length; i++) {
      const r = actors.riders[i];
      const lat = 12.9716 + ((i % 10) - 5) * 0.004;
      const lng = 77.5946 + (Math.floor(i / 10) - 5) * 0.004;
      ctx.locationStore.updateLocation(r.id, lat, lng, { speedKmh: 25 });
    }

    // Create 200 paid READY orders across the 10 restaurants
    const orderIds: string[] = [];
    for (let i = 0; i < 200; i++) {
      const cust = actors.customers[i % actors.customers.length];
      const rest = actors.restaurants[i % actors.restaurants.length];
      const orderRes = ctx.orderService.createOrder(
        { sub: cust.id, role: 'customer', email: `c${i}@t.local`, name: `C${i}` },
        `load-${i}`,
        {
          restaurant_id: rest.id,
          items: [{ name: 'Combo', quantity: 1, price: 200 }],
          dropoff: {
            lat: 12.9716 + ((i % 10) - 5) * 0.005 + 0.01,
            lng: 77.5946 + (Math.floor(i / 20) - 5) * 0.005 + 0.01,
          },
        }
      );
      const oid = orderRes.body.id;
      orderIds.push(oid);

      const raw = JSON.stringify({ id: `evt_load_${i}`, type: 'payment.succeeded', data: { order_id: oid, amount: 200 } });
      ctx.paymentService.handleWebhook(JSON.parse(raw), Math.floor(Date.now() / 1000), raw);

      const restUser = ctx.db.get<{ user_id: string }>('SELECT user_id FROM restaurants WHERE id = ?', rest.id)!;
      ctx.orderService.transitionStatus(oid, { sub: restUser.user_id, role: 'restaurant', email: 'r@t.local', name: 'R' }, 'ACCEPTED');
      ctx.orderService.transitionStatus(oid, { sub: restUser.user_id, role: 'restaurant', email: 'r@t.local', name: 'R' }, 'READY');
    }

    // Run dispatch cycles and accept offers concurrently until settled
    let totalAccepted = 0;
    for (let round = 0; round < 10; round++) {
      await ctx.dispatchWorker.tick();
      const pendingOffers = ctx.db.all<{ id: string; rider_id: string; order_id: string }>(
        "SELECT id, rider_id, order_id FROM dispatch_offers WHERE status = 'PENDING'"
      );
      if (pendingOffers.length === 0) break;

      const results = await Promise.allSettled(
        pendingOffers.map((off) =>
          ctx.app.inject({
            method: 'POST',
            url: `/api/riders/${off.rider_id}/offers/${off.id}/accept`,
            headers: { authorization: `Bearer ${actors.riders.find((r: { id: string }) => r.id === off.rider_id).token}` },
          })
        )
      );
      for (const res of results) {
        if (res.status === 'fulfilled' && res.value.statusCode === 200) {
          totalAccepted += 1;
        }
      }
    }

    assert.ok(totalAccepted >= 150, `Expected majority of 200 orders assigned, got ${totalAccepted}`);

    // Verify zero double assignments: each order has at most 1 ACCEPTED offer
    const doubleAssigned = ctx.db.all<{ order_id: string; cnt: number }>(
      "SELECT order_id, COUNT(*) AS cnt FROM dispatch_offers WHERE status = 'ACCEPTED' GROUP BY order_id HAVING cnt > 1"
    );
    assert.equal(doubleAssigned.length, 0, 'Zero double assignments allowed');

    // Verify NO rider exceeds capacity (2)
    const overloaded = ctx.db.all<{ rider_id: string; cnt: number; capacity: number }>(
      `SELECT o.rider_id, COUNT(*) AS cnt, r.capacity
       FROM orders o
       JOIN riders r ON r.id = o.rider_id
       WHERE o.status IN ('READY', 'PICKED_UP')
       GROUP BY o.rider_id
       HAVING cnt > r.capacity`
    );
    assert.equal(overloaded.length, 0, 'Zero riders may exceed capacity');

    await ctx.app.close();
  });
});
