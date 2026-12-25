/* Tomato Live — Dispatch & Tracking Studio */
const DEMO_WEBHOOK_SECRET = 'whsec_aiopen_r2_test';
const DEMO_PASSWORD = 'password123';

// Map viewport bounds around Bengaluru center (12.9716, 77.5946)
const MAP_BOUNDS = {
  minLat: 12.948,
  maxLat: 12.996,
  minLng: 77.565,
  maxLng: 77.625,
  width: 800,
  height: 540,
};

const state = {
  token: null,
  user: null,
  restaurants: [],
  orders: [],
  offers: [],
  surgeZones: [],
  riders: [
    { id: 'rider_demo_1', name: 'Ravi (R1)', lat: 12.972, lng: 77.595, is_online: false, capacity: 2, active_orders_count: 0 },
    { id: 'rider_demo_2', name: 'Priya (R2)', lat: 12.974, lng: 77.597, is_online: false, capacity: 2, active_orders_count: 0 },
  ],
  activeSse: null,
  activeTrackOrderId: null,
  autoPingTimer: null,
  lastPaymentEventByOrder: {},
  authMode: 'login',
  lastOfferFetch: 0,
};

// ---------------- Utilities ----------------
const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('toastStack').appendChild(el);
  setTimeout(() => el.remove(), 3600);
}

function logEvent(code, msg, kind = 'ok') {
  const row = document.createElement('div');
  row.className = 'log-row';
  const ts = new Date().toLocaleTimeString('en-GB', { hour12: false });
  row.innerHTML = `<span class="log-time">${ts}</span><span class="log-code ${kind}">${esc(code)}</span><span class="log-msg">${esc(msg)}</span>`;
  const box = $('apiLog');
  box.prepend(row);
  while (box.children.length > 60) box.lastChild.remove();
}

function randomKey() {
  return `ui-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function latLngToXY(lat, lng) {
  const x = ((lng - MAP_BOUNDS.minLng) / (MAP_BOUNDS.maxLng - MAP_BOUNDS.minLng)) * MAP_BOUNDS.width;
  const y = ((MAP_BOUNDS.maxLat - lat) / (MAP_BOUNDS.maxLat - MAP_BOUNDS.minLat)) * MAP_BOUNDS.height;
  return { x: Math.max(18, Math.min(MAP_BOUNDS.width - 18, x)), y: Math.max(18, Math.min(MAP_BOUNDS.height - 18, y)) };
}

function xyToLatLng(x, y) {
  const lng = MAP_BOUNDS.minLng + (x / MAP_BOUNDS.width) * (MAP_BOUNDS.maxLng - MAP_BOUNDS.minLng);
  const lat = MAP_BOUNDS.maxLat - (y / MAP_BOUNDS.height) * (MAP_BOUNDS.maxLat - MAP_BOUNDS.minLat);
  return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
}

function formatEta(seconds) {
  if (seconds === null || seconds === undefined) return '—';
  if (seconds <= 0) return 'Arrived';
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return m > 0 ? `${m}m ${s}s` : `${s}s`;
}

async function api(method, path, { body, rawBody, headers = {}, skipAuth = false } = {}) {
  const h = { ...headers };
  if (!skipAuth && state.token) h.authorization = `Bearer ${state.token}`;
  if (body !== undefined || rawBody !== undefined) h['content-type'] = 'application/json';
  const t0 = performance.now();
  const res = await fetch(path, {
    method,
    headers: h,
    body: rawBody !== undefined ? rawBody : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ms = Math.round(performance.now() - t0);
  const data = await res.json().catch(() => ({}));
  const kind = res.ok ? 'ok' : res.status >= 500 ? 'err' : res.status === 401 || res.status === 403 || res.status === 409 ? 'warn' : 'err';
  if (path !== '/health' && !path.startsWith('/api/surge')) {
    const detail = data?.error?.code ? ` (${data.error.code})` : '';
    logEvent(`${res.status}`, `${method} ${path} · ${ms}ms${detail}`, kind);
  }
  return { ok: res.ok, status: res.status, data, headers: res.headers };
}

// Web Crypto HMAC-SHA256 signer (simulates external mock payment provider)
async function signWebhook(rawBody, secret = DEMO_WEBHOOK_SECRET, timestamp) {
  const t = timestamp ?? Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(`${t}.${rawBody}`));
  const hex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
  return `t=${t},v1=${hex}`;
}

// ---------------- Auth ----------------
async function loginAs(email, password = DEMO_PASSWORD) {
  const prevRole = state.user?.role;
  const res = await api('POST', '/api/auth/login', { body: { email, password }, skipAuth: true });
  if (!res.ok) {
    toast(res.data?.error?.message ?? 'Login failed', 'err');
    return false;
  }
  // Reset transient state when switching accounts
  stopTracking();
  if (state.autoPingTimer) {
    clearInterval(state.autoPingTimer);
    state.autoPingTimer = null;
    $('toggleAutoPingBtn').textContent = 'Start Auto-Ping (5s)';
  }
  $('supportAnswer').hidden = true;
  state.token = res.data.token;
  state.user = res.data.user;
  state.orders = [];
  state.offers = [];
  if (state.user.rider_id && !state.riders.some((r) => r.id === state.user.rider_id)) {
    state.riders.push({
      id: state.user.rider_id,
      name: state.user.name,
      lat: 12.9716,
      lng: 77.5946,
      is_online: false,
      capacity: state.user.capacity ?? 2,
      active_orders_count: 0,
    });
  }
  updateAuthUI();
  if (prevRole !== state.user.role) {
    switchTab((ROLE_META[state.user.role] ?? ROLE_META.customer).defaultTab);
  }
  toast(`Opened ${(ROLE_META[state.user.role] ?? ROLE_META.customer).badge} (${state.user.name})`, 'ok');
  await refreshAll();
  return true;
}

const ROLE_META = {
  customer: {
    badge: 'Customer App',
    subtitle: 'Place orders, pay securely, and track your rider live',
    ordersTabLabel: 'My Orders',
    ordersCardTitle: 'My Orders',
    defaultTab: 'orders',
    mapHint: 'Showing your restaurants, active order route, and assigned rider.',
  },
  restaurant: {
    badge: 'Restaurant Portal',
    subtitle: 'Accept paid orders and mark them ready for dispatch',
    ordersTabLabel: 'Kitchen Orders',
    ordersCardTitle: 'Incoming Kitchen Orders',
    defaultTab: 'orders',
    mapHint: 'Showing your kitchen location and active delivery routes.',
  },
  rider: {
    badge: 'Rider App',
    subtitle: 'Stream live GPS, accept dispatch offers, and complete deliveries',
    ordersTabLabel: 'My Deliveries',
    ordersCardTitle: 'Assigned Deliveries',
    defaultTab: 'dispatch',
    mapHint: 'Click anywhere on the map to ping your live GPS coordinates.',
  },
  admin: {
    badge: 'Admin Ops Console',
    subtitle: 'Full city-wide dispatch, surge, worker, webhook & AI ops access',
    ordersTabLabel: 'All Orders',
    ordersCardTitle: 'All Orders',
    defaultTab: 'orders',
    mapHint: 'City-wide view: all restaurants, riders, routes, and surge zones.',
  },
};

function switchTab(tabName) {
  const btn = document.querySelector(`.tabs:not(.compact-tabs) .tab[data-tab="${tabName}"]`);
  if (!btn || btn.hidden) return;
  document.querySelectorAll('.tabs:not(.compact-tabs) .tab').forEach((t) => t.classList.remove('active'));
  document.querySelectorAll('.tab-pane').forEach((p) => p.classList.remove('active'));
  btn.classList.add('active');
  $(`tab-${tabName}`).classList.add('active');
}

function applyRoleVisibility() {
  const role = state.user?.role ?? null;
  document.querySelectorAll('[data-roles]').forEach((el) => {
    const allowed = el.dataset.roles.split(',').map((s) => s.trim());
    el.hidden = !role || !allowed.includes(role);
  });

  const badge = $('portalBadge');
  badge.className = `portal-badge ${role ? `role-${role}` : ''}`;

  if (!role) {
    badge.textContent = 'Guest';
    $('portalSubtitle').textContent = 'Sign in using Login / Register to open your portal';
    $('tabBtnOrders').textContent = 'Orders';
    $('ordersCardTitle').textContent = 'Orders';
    $('mapHint').textContent = 'Sign in to view role-specific map data.';
    $('cityMap').style.cursor = 'default';
    return;
  }

  const meta = ROLE_META[role] ?? ROLE_META.customer;
  badge.textContent = meta.badge;
  $('portalSubtitle').textContent = meta.subtitle;
  $('tabBtnOrders').textContent = meta.ordersTabLabel;
  $('ordersCardTitle').textContent = meta.ordersCardTitle;
  $('mapHint').textContent = meta.mapHint;
  $('cityMap').style.cursor = role === 'rider' ? 'crosshair' : 'default';

  $('riderPresenceTitle').textContent = role === 'rider' ? 'My GPS Presence' : 'All Riders';
  $('offersCardTitle').textContent = role === 'rider' ? 'My Active Offers (30s)' : 'All Pending Offers';

  // Ensure active tab is allowed for this role
  const currentActiveTab = document.querySelector('.tabs:not(.compact-tabs) .tab.active');
  if (!currentActiveTab || currentActiveTab.hidden) {
    switchTab(meta.defaultTab);
  }
}

function logout() {
  stopTracking();
  if (state.autoPingTimer) {
    clearInterval(state.autoPingTimer);
    state.autoPingTimer = null;
    $('toggleAutoPingBtn').textContent = 'Start Auto-Ping (5s)';
  }
  state.token = null;
  state.user = null;
  state.orders = [];
  state.offers = [];
  $('supportAnswer').hidden = true;
  updateAuthUI();
  renderOrders();
  renderOffers();
  renderRiderCards();
  renderMap();
  toast('Signed out', 'info');
}

function updateAuthUI() {
  if (state.user) {
    const extra = state.user.rider_id ? ` · ${state.user.rider_id}` : state.user.restaurant_id ? ` · ${state.user.restaurant_id}` : '';
    $('authIdentity').textContent = `${state.user.role.toUpperCase()}: ${state.user.email}${extra}`;
    $('toggleAuthModalBtn').textContent = 'Switch Account';
    $('logoutBtn').hidden = false;
  } else {
    $('authIdentity').textContent = 'Not signed in';
    $('toggleAuthModalBtn').textContent = 'Login / Register';
    $('logoutBtn').hidden = true;
  }
  applyRoleVisibility();
}

// ---------------- Data Loading ----------------
async function refreshHealthAndSurge() {
  const health = await api('GET', '/health', { skipAuth: true });
  const pill = $('serverStatus');
  if (health.ok) {
    pill.className = 'status-pill ok';
    pill.innerHTML = '<span class="dot"></span>Live';
    const m = health.data.metrics;
    $('mOnlineRiders').textContent = m.geo.onlineRiders;
    $('mPendingJobs').textContent = m.dispatch.pendingJobs;
    $('mOffersCreated').textContent = m.dispatch.offersCreated;
    $('mSse').textContent = m.tracking.activeConnections;
    const aiBadge = $('aiStatusBadge');
    if (health.data.ai_support_configured) {
      aiBadge.textContent = 'Gemini Ready';
      aiBadge.className = 'badge badge-ok';
    } else {
      aiBadge.textContent = 'GEMINI_API_KEY unset';
      aiBadge.className = 'badge badge-warn';
    }
  } else {
    pill.className = 'status-pill err';
    pill.innerHTML = '<span class="dot"></span>Offline';
  }

  const surge = await api('GET', '/api/surge', { skipAuth: true });
  if (surge.ok) {
    state.surgeZones = surge.data.zones ?? [];
    $('mSurgeZones').textContent = state.surgeZones.filter((z) => z.multiplier > 1).length;
    renderSurgeList();
  }
}

async function refreshRestaurants() {
  const res = await api('GET', '/api/restaurants', { skipAuth: true });
  if (!res.ok) return;
  state.restaurants = res.data.restaurants ?? [];
  const sel = $('orderRestaurant');
  const prev = sel.value;
  sel.innerHTML = state.restaurants
    .map((r) => `<option value="${esc(r.id)}">${esc(r.name)} (${esc(r.id)})</option>`)
    .join('');
  if (prev && state.restaurants.some((r) => r.id === prev)) sel.value = prev;
  else if (state.restaurants.some((r) => r.id === 'rest_demo_spice')) sel.value = 'rest_demo_spice';
}

async function refreshOrders() {
  if (!state.token) return;
  const res = await api('GET', '/api/orders?limit=30');
  if (!res.ok) return;
  state.orders = res.data.orders ?? [];
  renderOrders();
  renderSupportOrderSelect();
}

function getVisibleRiders() {
  const role = state.user?.role;
  if (role === 'admin') return state.riders;
  if (role === 'rider') return state.riders.filter((r) => r.id === state.user.rider_id);
  // Customers and restaurants only see riders assigned to their active orders
  const assignedIds = new Set(
    state.orders.filter((o) => o.rider_id && o.status !== 'DELIVERED' && o.status !== 'CANCELLED').map((o) => o.rider_id)
  );
  return state.riders.filter((r) => assignedIds.has(r.id));
}

async function refreshRiderLocations() {
  if (!state.token) return;
  const targets =
    state.user?.role === 'rider'
      ? state.riders.filter((r) => r.id === state.user.rider_id)
      : state.user?.role === 'admin'
        ? state.riders
        : getVisibleRiders();
  await Promise.all(
    targets.map(async (r) => {
      const res = await api('GET', `/api/riders/${r.id}/location`);
      if (res.ok) {
        r.is_online = Boolean(res.data.is_online);
        r.active_orders_count = res.data.active_orders_count ?? 0;
        r.capacity = res.data.capacity ?? r.capacity;
        if (typeof res.data.lat === 'number' && typeof res.data.lng === 'number') {
          r.lat = res.data.lat;
          r.lng = res.data.lng;
        }
      }
    })
  );
  renderRiderCards();
}

async function refreshOffers() {
  if (!state.token) return;
  let targetRiders = [];
  if (state.user?.role === 'rider' && state.user.rider_id) {
    targetRiders = [state.user.rider_id];
  } else if (state.user?.role === 'admin') {
    targetRiders = state.riders.map((r) => r.id);
  } else {
    state.offers = [];
    renderOffers();
    return;
  }

  const collected = [];
  for (const rid of targetRiders) {
    const res = await api('GET', `/api/riders/${rid}/offers`);
    if (res.ok) {
      for (const off of res.data.offers ?? []) {
        collected.push({ ...off, rider_id: rid });
      }
    }
  }
  state.offers = collected;
  state.lastOfferFetch = Date.now();
  renderOffers();
}

async function refreshDispatchAndDelays() {
  if (!state.token || state.user?.role !== 'admin') {
    $('dispatchStatsBox').innerHTML = '<div class="empty">Switch to Admin to inspect worker queue metrics.</div>';
    $('delaysList').innerHTML = '<div class="empty">Switch to Admin to view ops delay classifications.</div>';
    return;
  }
  const dRes = await api('GET', '/api/dispatch/status');
  if (dRes.ok) {
    const s = dRes.data;
    $('dispatchStatsBox').innerHTML = `
      <div class="stat-box"><span>Worker</span><strong>${s.running ? 'ON' : 'OFF'}</strong></div>
      <div class="stat-box"><span>Pending Jobs</span><strong>${s.pendingJobs}</strong></div>
      <div class="stat-box"><span>Pending Offers</span><strong>${s.pendingOffers}</strong></div>
      <div class="stat-box"><span>Offers Made</span><strong>${s.offersCreated}</strong></div>
      <div class="stat-box"><span>Expired</span><strong>${s.offersExpired}</strong></div>
      <div class="stat-box"><span>Cycles</span><strong>${s.cyclesRun}</strong></div>
    `;
  }
  const dlRes = await api('GET', '/api/support/delays');
  if (dlRes.ok) {
    const list = dlRes.data.classifications ?? [];
    $('delaysList').innerHTML =
      list.length === 0
        ? '<div class="empty">No delay classifications recorded yet.</div>'
        : list
            .map(
              (c) => `<div class="item-card">
                <div class="item-top"><span class="badge ${c.severity === 'HIGH' ? 'badge-err' : c.severity === 'MEDIUM' ? 'badge-warn' : 'badge-info'}">${esc(c.reason_code)}</span><span class="badge badge-muted">${esc(c.severity)}</span></div>
                <div class="item-meta">${esc(c.summary)}</div>
                <div class="item-id">${esc(c.order_id)}</div>
              </div>`
            )
            .join('');
  }
}

async function refreshAll() {
  await refreshHealthAndSurge();
  await refreshRestaurants();
  if (state.token) {
    await Promise.all([refreshOrders(), refreshRiderLocations(), refreshOffers(), refreshDispatchAndDelays()]);
  }
  renderMap();
}

// ---------------- Rendering ----------------
const STATUS_STEP = { PLACED: 1, ACCEPTED: 2, READY: 3, PICKED_UP: 4, DELIVERED: 5, CANCELLED: -1 };

function statusBadgeClass(status) {
  if (status === 'DELIVERED') return 'badge-ok';
  if (status === 'CANCELLED') return 'badge-err';
  if (status === 'PICKED_UP' || status === 'READY') return 'badge-info';
  return 'badge-warn';
}

function renderOrders() {
  const container = $('ordersList');
  if (!state.token) {
    container.innerHTML = '<div class="empty">Sign in via Login / Register to view orders.</div>';
    return;
  }
  if (state.orders.length === 0) {
    container.innerHTML = '<div class="empty">No orders visible for this role yet.</div>';
    return;
  }

  const role = state.user.role;
  container.innerHTML = state.orders
    .map((o) => {
      const step = STATUS_STEP[o.status] ?? 0;
      const bar = [1, 2, 3, 4, 5]
        .map((i) => `<div class="p-step ${o.status === 'CANCELLED' ? 'cancelled' : i < step ? 'done' : i === step ? 'current' : ''}"></div>`)
        .join('');

      const actions = [];
      // Payment actions: customer (mock checkout) or admin
      if ((role === 'customer' || role === 'admin') && o.payment_status !== 'SUCCEEDED' && o.status === 'PLACED') {
        actions.push(`<button class="btn btn-success btn-xs" data-act="pay" data-id="${esc(o.id)}" data-total="${o.total}">Pay Order</button>`);
        if (role === 'admin') {
          actions.push(`<button class="btn btn-danger-ghost btn-xs" data-act="pay-forged" data-id="${esc(o.id)}" data-total="${o.total}">Test Forged</button>`);
        }
      }
      if (role === 'admin' && state.lastPaymentEventByOrder[o.id]) {
        actions.push(`<button class="btn btn-ghost btn-xs" data-act="pay-replay" data-id="${esc(o.id)}">Replay Webhook</button>`);
      }
      // Kitchen actions: restaurant or admin
      if ((role === 'restaurant' || role === 'admin') && o.status === 'PLACED') {
        actions.push(`<button class="btn btn-amber btn-xs" data-act="status" data-id="${esc(o.id)}" data-status="ACCEPTED">Accept Order</button>`);
      }
      if ((role === 'restaurant' || role === 'admin') && o.status === 'ACCEPTED') {
        actions.push(`<button class="btn btn-primary btn-xs" data-act="status" data-id="${esc(o.id)}" data-status="READY">Mark READY</button>`);
      }
      // Delivery actions: assigned rider or admin
      if ((role === 'rider' || role === 'admin') && o.status === 'READY' && o.rider_id) {
        actions.push(`<button class="btn btn-primary btn-xs" data-act="status" data-id="${esc(o.id)}" data-status="PICKED_UP">Pick Up</button>`);
      }
      if ((role === 'rider' || role === 'admin') && o.status === 'PICKED_UP') {
        actions.push(`<button class="btn btn-success btn-xs" data-act="status" data-id="${esc(o.id)}" data-status="DELIVERED">Deliver</button>`);
      }
      // Cancellation rules matching stateMachine.ts
      if (
        (role === 'customer' && o.status === 'PLACED') ||
        ((role === 'restaurant' || role === 'admin') && ['PLACED', 'ACCEPTED', 'READY'].includes(o.status))
      ) {
        actions.push(`<button class="btn btn-danger-ghost btn-xs" data-act="status" data-id="${esc(o.id)}" data-status="CANCELLED">Cancel</button>`);
      }
      // Tracking: customer or admin (live SSE tracking)
      if ((role === 'customer' || role === 'admin') && o.status !== 'DELIVERED' && o.status !== 'CANCELLED') {
        actions.push(`<button class="btn btn-ghost btn-xs" data-act="track" data-id="${esc(o.id)}">Track Live</button>`);
      }
      actions.push(`<button class="btn btn-ghost btn-xs" data-act="timeline" data-id="${esc(o.id)}">Timeline</button>`);

      return `
        <div class="item-card">
          <div class="item-top">
            <div>
              <div class="item-id">${esc(o.id)}</div>
              <div class="item-meta">
                <span>₹${Number(o.total).toFixed(0)}</span>
                <span>Pay: <b>${esc(o.payment_status)}</b></span>
                ${o.surge_multiplier > 1 ? `<span class="badge badge-warn">${o.surge_multiplier}x surge</span>` : ''}
                ${o.batch_id ? `<span class="badge badge-purple">Batched</span>` : ''}
              </div>
            </div>
            <span class="badge ${statusBadgeClass(o.status)}">${esc(o.status)}</span>
          </div>
          <div class="progress-steps">${bar}</div>
          <div class="item-meta">
            <span>Rider: ${esc(o.rider_id ?? 'unassigned')}</span>
            <span>ETA: ${formatEta(o.eta_seconds)}</span>
          </div>
          <div class="item-actions">${actions.join('')}</div>
        </div>
      `;
    })
    .join('');
}

function renderRiderCards() {
  const visible = state.user?.role === 'rider'
    ? state.riders.filter((r) => r.id === state.user.rider_id)
    : state.riders;
  $('riderCards').innerHTML = visible
    .map(
      (r) => `
      <div class="rider-mini">
        <div class="rider-mini-top">
          <span>${esc(r.name)}</span>
          <span class="badge ${r.is_online ? 'badge-ok' : 'badge-muted'}">${r.is_online ? 'ONLINE' : 'OFFLINE'}</span>
        </div>
        <div class="item-meta">
          <span>Load: ${r.active_orders_count}/${r.capacity}</span>
          <span>${r.lat.toFixed(4)}, ${r.lng.toFixed(4)}</span>
        </div>
      </div>`
    )
    .join('');
}

function renderOffers() {
  const el = $('offersList');
  if (!state.token || (state.user.role !== 'rider' && state.user.role !== 'admin')) {
    el.innerHTML = '<div class="empty">Switch to Rider 1, Rider 2, or Admin to view active offers.</div>';
    return;
  }
  if (state.offers.length === 0) {
    el.innerHTML = '<div class="empty">No active offers right now. Mark a paid order READY while a rider is online.</div>';
    return;
  }
  const now = Date.now();
  el.innerHTML = state.offers
    .map((off) => {
      const msLeft = Math.max(0, new Date(off.expires_at).getTime() - now);
      const pct = Math.min(100, Math.round((msLeft / 30_000) * 100));
      return `
        <div class="item-card">
          <div class="item-top">
            <div>
              <div class="item-id">${esc(off.order_id)}</div>
              <div class="item-meta">
                <span>Rider: ${esc(off.rider_id)}</span>
                <span>${off.distance_km} km</span>
                ${off.is_batched ? '<span class="badge badge-purple">BATCHED</span>' : ''}
                <span>${Math.ceil(msLeft / 1000)}s left</span>
              </div>
            </div>
            <span class="badge badge-warn">OFFER</span>
          </div>
          <div class="offer-timer"><div style="width:${pct}%"></div></div>
          <div class="item-actions">
            <button class="btn btn-success btn-xs" data-offer-act="accept" data-rider="${esc(off.rider_id)}" data-offer="${esc(off.offer_id)}">Accept Offer</button>
            <button class="btn btn-danger-ghost btn-xs" data-offer-act="decline" data-rider="${esc(off.rider_id)}" data-offer="${esc(off.offer_id)}">Decline</button>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderSurgeList() {
  const el = $('surgeList');
  if (state.surgeZones.length === 0) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = state.surgeZones
    .map(
      (z) => `<div class="surge-row">
        <span>Zone <code>${esc(z.zone)}</code> · Demand ${z.demandOrders} / Riders ${z.availableRiders}</span>
        <span class="badge ${z.multiplier > 1 ? 'badge-warn' : 'badge-ok'}">${z.multiplier}x (${z.searchRadiusKm} km)</span>
      </div>`
    )
    .join('');
}

function renderSupportOrderSelect() {
  const sel = $('supportOrderId');
  const prev = sel.value;
  sel.innerHTML = state.orders
    .map((o) => `<option value="${esc(o.id)}">${esc(o.id)} (${esc(o.status)})</option>`)
    .join('');
  if (prev && state.orders.some((o) => o.id === prev)) sel.value = prev;
}

function renderMap() {
  const roadsG = $('mapRoads');
  if (!roadsG.hasChildNodes()) {
    // Decorative arterial roads for spatial orientation
    roadsG.innerHTML = `
      <path d="M 40 270 Q 260 240 420 270 T 760 230" fill="none" stroke="rgba(148,163,184,0.16)" stroke-width="4" />
      <path d="M 390 20 L 400 260 L 430 520" fill="none" stroke="rgba(148,163,184,0.14)" stroke-width="3" />
      <path d="M 120 480 Q 320 350 700 80" fill="none" stroke="rgba(148,163,184,0.10)" stroke-width="2" />
    `;
  }

  // Surge zones (admin only to avoid cluttering customer/restaurant/rider views)
  $('mapSurge').innerHTML =
    state.user?.role !== 'admin'
      ? ''
      : state.surgeZones
          .filter((z) => z.multiplier > 1)
          .map((z) => {
            const [r, c] = z.zone.split(':').map(Number);
            const p = latLngToXY((r + 0.5) * 0.01, (c + 0.5) * 0.01);
            return `<circle cx="${p.x}" cy="${p.y}" r="${65 + z.multiplier * 25}" fill="url(#surgeGrad)" />
                    <text x="${p.x}" y="${p.y - 44}" fill="#fdba74" font-size="11" font-weight="700" text-anchor="middle">${z.multiplier}x SURGE</text>`;
          })
          .join('');

  // Restaurants (restaurant role sees only its own kitchen pin)
  const visibleRestaurants =
    state.user?.role === 'restaurant' && state.user.restaurant_id
      ? state.restaurants.filter((r) => r.id === state.user.restaurant_id)
      : state.restaurants;
  $('mapRestaurants').innerHTML = visibleRestaurants
    .map((r) => {
      const p = latLngToXY(r.lat, r.lng);
      return `<g transform="translate(${p.x},${p.y})">
        <rect x="-8" y="-8" width="16" height="16" rx="4" fill="#f59e0b" stroke="#0f172a" stroke-width="2" />
        <text x="0" y="21" fill="#fde68a" font-size="10.5" font-weight="600" text-anchor="middle">${esc(r.name)}</text>
      </g>`;
    })
    .join('');

  // Routes & dropoffs for active orders
  const activeOrders = state.orders.filter((o) => o.status !== 'DELIVERED' && o.status !== 'CANCELLED');
  $('mapRoutes').innerHTML = activeOrders
    .map((o) => {
      const p = latLngToXY(o.pickup.lat, o.pickup.lng);
      const d = latLngToXY(o.dropoff.lat, o.dropoff.lng);
      const highlight = o.id === state.activeTrackOrderId;
      let path = `<line x1="${p.x}" y1="${p.y}" x2="${d.x}" y2="${d.y}" stroke="${highlight ? '#38bdf8' : 'rgba(56,189,248,0.45)'}" stroke-width="${highlight ? 2.8 : 1.6}" stroke-dasharray="6 4" />`;
      if (o.rider_id) {
        const rider = state.riders.find((r) => r.id === o.rider_id);
        if (rider) {
          const rp = latLngToXY(rider.lat, rider.lng);
          path += `<line x1="${rp.x}" y1="${rp.y}" x2="${o.status === 'PICKED_UP' ? d.x : p.x}" y2="${o.status === 'PICKED_UP' ? d.y : p.y}" stroke="#10b981" stroke-width="2.5" />`;
        }
      }
      return path;
    })
    .join('');

  $('mapDropoffs').innerHTML = activeOrders
    .map((o) => {
      const d = latLngToXY(o.dropoff.lat, o.dropoff.lng);
      return `<g transform="translate(${d.x},${d.y})">
        <circle r="6" fill="#38bdf8" stroke="#0f172a" stroke-width="2" />
        <text x="0" y="-10" fill="#bae6fd" font-size="9.5" text-anchor="middle">${esc(o.id.slice(-6))}</text>
      </g>`;
    })
    .join('');

  // Riders (role-filtered: rider sees self, customer/restaurant see assigned riders, admin sees all)
  $('mapRiders').innerHTML = getVisibleRiders()
    .map((r) => {
      const p = latLngToXY(r.lat, r.lng);
      const fill = r.is_online ? '#10b981' : '#64748b';
      const ring = r.is_online ? `<circle r="14" fill="rgba(16,185,129,0.22)" />` : '';
      return `<g transform="translate(${p.x},${p.y})" filter="${r.is_online ? 'url(#glowGreen)' : ''}">
        ${ring}
        <circle r="8" fill="${fill}" stroke="#0f172a" stroke-width="2" />
        <text x="0" y="-14" fill="${r.is_online ? '#6ee7b7' : '#94a3b8'}" font-size="10.5" font-weight="700" text-anchor="middle">${esc(r.name)} (${r.active_orders_count}/${r.capacity})</text>
      </g>`;
    })
    .join('');
}

// ---------------- SSE Live Tracking ----------------
function startTracking(orderId) {
  stopTracking();
  if (!state.token) return;
  state.activeTrackOrderId = orderId;
  $('trackingHud').hidden = false;
  $('hudOrderId').textContent = orderId;
  $('hudLog').innerHTML = '';

  const es = new EventSource(`/api/orders/${encodeURIComponent(orderId)}/track?token=${encodeURIComponent(state.token)}`);
  state.activeSse = es;

  const handlePayload = (type, ev) => {
    const data = JSON.parse(ev.data);
    if (data.status) $('hudStatus').textContent = data.status;
    if (data.eta_seconds !== undefined) $('hudEta').textContent = formatEta(data.eta_seconds);
    $('hudRider').textContent = data.rider_id ?? 'unassigned';
    if (data.rider_id && data.rider_location) {
      const r = state.riders.find((x) => x.id === data.rider_id);
      if (r) {
        r.lat = data.rider_location.lat;
        r.lng = data.rider_location.lng;
        r.is_online = true;
      }
    }
    const line = document.createElement('div');
    line.textContent = `${type}: ${data.status ?? ''} eta=${formatEta(data.eta_seconds)}`;
    $('hudLog').prepend(line);
    logEvent('SSE', `${type} ${orderId.slice(0, 12)}… eta=${formatEta(data.eta_seconds)}`, 'sse');
    renderMap();
    refreshOrders();
  };

  es.addEventListener('snapshot', (e) => handlePayload('snapshot', e));
  es.addEventListener('status', (e) => handlePayload('status', e));
  es.addEventListener('location', (e) => handlePayload('location', e));
  es.onerror = () => logEvent('SSE', 'Stream disconnected/retrying', 'warn');
  toast(`Tracking ${orderId}`, 'ok');
}

function stopTracking() {
  if (state.activeSse) {
    state.activeSse.close();
    state.activeSse = null;
  }
  state.activeTrackOrderId = null;
  $('trackingHud').hidden = true;
  renderMap();
}

// ---------------- Rider GPS Helpers ----------------
async function pingCurrentRider(lat, lng) {
  if (!state.token || state.user?.role !== 'rider' || !state.user.rider_id) {
    toast('Switch to Rider 1 or Rider 2 first', 'err');
    return;
  }
  const r = state.riders.find((x) => x.id === state.user.rider_id);
  const nextLat = lat ?? (r?.lat ?? 12.972);
  const nextLng = lng ?? (r?.lng ?? 77.595);
  const res = await api('POST', `/api/riders/${state.user.rider_id}/location`, {
    body: { lat: nextLat, lng: nextLng, speed_kmh: 24 },
  });
  if (res.ok && r) {
    r.lat = nextLat;
    r.lng = nextLng;
    r.is_online = true;
    renderRiderCards();
    renderMap();
    refreshHealthAndSurge();
  }
}

// ---------------- Event Listeners ----------------
$('logoutBtn').addEventListener('click', logout);

document.querySelectorAll('.tabs:not(.compact-tabs) .tab').forEach((tab) => {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
});

// Create Order
function updateTotalPreview() {
  const qty = Number($('orderItemQty').value) || 0;
  const price = Number($('orderItemPrice').value) || 0;
  $('orderTotalPreview').textContent = `Total: ₹${(qty * price).toFixed(0)}`;
}
$('orderItemQty').addEventListener('input', updateTotalPreview);
$('orderItemPrice').addEventListener('input', updateTotalPreview);
$('orderIdemKey').value = randomKey();
$('newIdemKeyBtn').addEventListener('click', () => { $('orderIdemKey').value = randomKey(); });

$('createOrderForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.token) {
    toast('Sign in first using Login / Register', 'err');
    return;
  }
  const [latStr, lngStr, address] = $('orderDropoffPreset').value.split(',');
  const payload = {
    restaurant_id: $('orderRestaurant').value,
    items: [{ name: $('orderItemName').value.trim(), quantity: Number($('orderItemQty').value), price: Number($('orderItemPrice').value) }],
    dropoff: { lat: Number(latStr), lng: Number(lngStr), address },
  };
  const key = $('orderIdemKey').value.trim();
  const res = await api('POST', '/api/orders', { body: payload, headers: { 'idempotency-key': key } });
  if (res.ok) {
    const replayed = res.headers.get('idempotency-replayed') === 'true';
    toast(replayed ? `Idempotent replay → ${res.data.id}` : `Order placed: ${res.data.id}`, 'ok');
    await refreshOrders();
    renderMap();
  } else {
    toast(res.data?.error?.message ?? 'Failed to create order', 'err');
  }
});

// Order Card Actions
$('ordersList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const { act, id, status, total } = btn.dataset;

  if (act === 'pay' || act === 'pay-forged') {
    const eventId = `evt_ui_${Date.now()}`;
    const rawBody = JSON.stringify({ id: eventId, type: 'payment.succeeded', data: { order_id: id, amount: Number(total) } });
    const sig = await signWebhook(rawBody, act === 'pay-forged' ? 'wrong_secret' : DEMO_WEBHOOK_SECRET);
    const res = await api('POST', '/api/payments/webhook', { rawBody, headers: { 'x-signature': sig }, skipAuth: true });
    if (res.ok) {
      state.lastPaymentEventByOrder[id] = { rawBody, sig };
      toast(`Payment succeeded for ${id.slice(-8)}`, 'ok');
      await refreshOrders();
    } else {
      toast(`${res.status} ${res.data?.error?.code ?? 'Webhook rejected'}`, 'err');
    }
  } else if (act === 'pay-replay') {
    const saved = state.lastPaymentEventByOrder[id];
    const res = await api('POST', '/api/payments/webhook', { rawBody: saved.rawBody, headers: { 'x-signature': saved.sig }, skipAuth: true });
    toast(res.ok ? `Replayed idempotently (duplicate: ${res.data.duplicate})` : 'Replay failed', res.ok ? 'ok' : 'err');
  } else if (act === 'status') {
    const res = await api('POST', `/api/orders/${id}/status`, { body: { status } });
    if (res.ok) {
      toast(`Order → ${status}`, 'ok');
      await Promise.all([refreshOrders(), refreshOffers(), refreshHealthAndSurge()]);
      renderMap();
    } else {
      toast(res.data?.error?.message ?? 'Transition failed', 'err');
    }
  } else if (act === 'track') {
    startTracking(id);
  } else if (act === 'timeline') {
    const res = await api('GET', `/api/orders/${id}/events`);
    if (res.ok) {
      $('timelineTitle').textContent = `Timeline · ${id}`;
      $('timelineBody').innerHTML = res.data.events
        .map(
          (ev) => `<div class="tl-row">
            <strong>${esc(ev.event_type)}</strong> ${ev.to_status ? `<span class="badge badge-muted">${esc(ev.to_status)}</span>` : ''}
            <div class="tl-time">${new Date(ev.created_at).toLocaleString()} · ${esc(ev.actor_role ?? 'system')}</div>
          </div>`
        )
        .join('');
      $('timelineModal').hidden = false;
    } else {
      toast(res.data?.error?.message ?? 'Could not load timeline', 'err');
    }
  }
});

// Offer Card Actions
$('offersList').addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-offer-act]');
  if (!btn) return;
  const { offerAct, rider, offer } = btn.dataset;
  const res = await api('POST', `/api/riders/${rider}/offers/${offer}/${offerAct}`);
  if (res.ok) {
    toast(`Offer ${offerAct}ed!`, 'ok');
    await Promise.all([refreshOffers(), refreshOrders(), refreshRiderLocations(), refreshHealthAndSurge()]);
    renderMap();
  } else {
    toast(res.data?.error?.message ?? `Offer ${offerAct} failed`, 'err');
    await refreshOffers();
  }
});

// Rider controls & map click
$('pingRiderBtn').addEventListener('click', () => pingCurrentRider());
$('nudgeRiderBtn').addEventListener('click', () => {
  if (!state.user?.rider_id) return toast('Switch to a Rider first', 'err');
  const r = state.riders.find((x) => x.id === state.user.rider_id);
  pingCurrentRider(Number((r.lat + (Math.random() - 0.5) * 0.004).toFixed(6)), Number((r.lng + (Math.random() - 0.5) * 0.004).toFixed(6)));
});
$('toggleAutoPingBtn').addEventListener('click', () => {
  if (state.autoPingTimer) {
    clearInterval(state.autoPingTimer);
    state.autoPingTimer = null;
    $('toggleAutoPingBtn').textContent = 'Start Auto-Ping (5s)';
    toast('Auto-ping stopped');
  } else {
    if (state.user?.role !== 'rider') return toast('Switch to a Rider first', 'err');
    pingCurrentRider();
    state.autoPingTimer = setInterval(() => pingCurrentRider(), 5000);
    $('toggleAutoPingBtn').textContent = 'Stop Auto-Ping';
    toast('Auto-pinging every 5s', 'ok');
  }
});

$('cityMap').addEventListener('click', (e) => {
  if (state.user?.role !== 'rider') return;
  const svg = $('cityMap');
  const rect = svg.getBoundingClientRect();
  const x = ((e.clientX - rect.left) / rect.width) * MAP_BOUNDS.width;
  const y = ((e.clientY - rect.top) / rect.height) * MAP_BOUNDS.height;
  const { lat, lng } = xyToLatLng(x, y);
  pingCurrentRider(lat, lng);
  toast(`Pinged GPS: ${lat.toFixed(4)}, ${lng.toFixed(4)}`, 'ok');
});

// Support
document.querySelectorAll('.chip').forEach((c) => {
  c.addEventListener('click', () => { $('supportQuestion').value = c.dataset.q; });
});
$('supportForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!state.token) return toast('Sign in first', 'err');
  const box = $('supportAnswer');
  box.hidden = false;
  box.className = 'support-answer';
  box.textContent = 'Calling Gemini support tools…';
  const res = await api('POST', '/api/support/ask', {
    body: { order_id: $('supportOrderId').value || undefined, question: $('supportQuestion').value.trim() },
  });
  if (res.ok) {
    const tools = (res.data.tool_calls ?? []).map((t) => `${t.name}(${JSON.stringify(t.args)})`).join(' · ');
    const dly = res.data.delay_classification ? `<div><span class="badge badge-warn">OPS: ${esc(res.data.delay_classification.reason_code)}</span></div>` : '';
    box.innerHTML = `${dly}<p style="margin-top:6px">${esc(res.data.answer)}</p><div class="tool-list">Tools: ${esc(tools || 'none')}</div>`;
    refreshDispatchAndDelays();
  } else {
    box.className = 'support-answer error';
    box.textContent = `${res.data?.error?.code ?? 'ERROR'}: ${res.data?.error?.message ?? 'Request failed'}`;
  }
});

// Refresh / Modal buttons
$('refreshOrdersBtn').addEventListener('click', refreshOrders);
$('refreshOffersBtn').addEventListener('click', refreshOffers);
$('refreshDispatchBtn').addEventListener('click', () => { refreshDispatchAndDelays(); refreshHealthAndSurge(); });
$('refreshDelaysBtn').addEventListener('click', refreshDispatchAndDelays);
$('closeTrackingBtn').addEventListener('click', stopTracking);
$('clearLogBtn').addEventListener('click', () => { $('apiLog').innerHTML = ''; });
$('closeTimelineModalBtn').addEventListener('click', () => { $('timelineModal').hidden = true; });

// Custom Auth Modal
function resetAuthForm() {
  $('authModalForm').reset();
  $('authName').value = '';
  $('authEmail').value = '';
  $('authPassword').value = '';
  $('authRole').value = '';
  $('authPassword').type = 'password';
  const pwBtn = $('togglePasswordBtn');
  pwBtn.setAttribute('aria-label', 'Show password');
  pwBtn.setAttribute('aria-pressed', 'false');
  pwBtn.title = 'Show password';
  pwBtn.querySelector('.eye-open').hidden = false;
  pwBtn.querySelector('.eye-off').hidden = true;
  $('authModalError').hidden = true;
}

$('togglePasswordBtn').addEventListener('click', () => {
  const input = $('authPassword');
  const pwBtn = $('togglePasswordBtn');
  const showing = input.type === 'text';
  input.type = showing ? 'password' : 'text';
  pwBtn.setAttribute('aria-label', showing ? 'Show password' : 'Hide password');
  pwBtn.setAttribute('aria-pressed', String(!showing));
  pwBtn.title = showing ? 'Show password' : 'Hide password';
  pwBtn.querySelector('.eye-open').hidden = !showing;
  pwBtn.querySelector('.eye-off').hidden = showing;
});

$('toggleAuthModalBtn').addEventListener('click', () => {
  resetAuthForm();
  $('authModal').hidden = false;
});
$('closeAuthModalBtn').addEventListener('click', () => {
  resetAuthForm();
  $('authModal').hidden = true;
});
document.querySelectorAll('[data-auth-mode]').forEach((tab) => {
  tab.addEventListener('click', () => {
    state.authMode = tab.dataset.authMode;
    document.querySelectorAll('[data-auth-mode]').forEach((t) => t.classList.toggle('active', t === tab));
    document.querySelectorAll('.auth-reg-only').forEach((el) => { el.hidden = state.authMode !== 'register'; });
    $('authModalSubmit').textContent = state.authMode === 'register' ? 'Create Account' : 'Sign In';
    resetAuthForm();
  });
});
$('authModalForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('authModalError').hidden = true;
  const email = $('authEmail').value.trim();
  const password = $('authPassword').value;
  if (state.authMode === 'login') {
    const ok = await loginAs(email, password);
    if (ok) {
      resetAuthForm();
      $('authModal').hidden = true;
    } else {
      $('authModalError').textContent = 'Invalid email or password.';
      $('authModalError').hidden = false;
    }
  } else {
    const role = $('authRole').value;
    if (!role) {
      $('authModalError').textContent = 'Please select a role.';
      $('authModalError').hidden = false;
      return;
    }
    const res = await api('POST', '/api/auth/register', {
      skipAuth: true,
      body: { email, password, name: $('authName').value.trim() || email.split('@')[0], role },
    });
    if (res.ok) {
      state.token = res.data.token;
      state.user = res.data.user;
      updateAuthUI();
      resetAuthForm();
      $('authModal').hidden = true;
      toast(`Registered as ${state.user.role}!`, 'ok');
      await refreshAll();
    } else {
      $('authModalError').textContent = res.data?.error?.message ?? 'Registration failed';
      $('authModalError').hidden = false;
    }
  }
});

// Boot & periodic refresh
async function boot() {
  applyRoleVisibility();
  await refreshAll();
  setInterval(() => {
    if (state.offers.length > 0) renderOffers();
  }, 1000);
  setInterval(async () => {
    await refreshHealthAndSurge();
    if (state.token) {
      await refreshRiderLocations();
      if (state.user?.role === 'rider' || state.user?.role === 'admin') await refreshOffers();
      renderMap();
    }
  }, 3000);
}

boot();
