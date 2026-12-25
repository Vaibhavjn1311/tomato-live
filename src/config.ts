import dotenv from 'dotenv';

dotenv.config();

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envFloat(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase());
}

export interface AppConfig {
  nodeEnv: string;
  port: number;
  host: string;
  sqlitePath: string;
  jwtSecret: string;
  jwtExpiresInSeconds: number;
  paymentWebhookSecret: string;
  webhookToleranceSeconds: number;
  enableEvalHooks: boolean;
  geminiApiKey: string | undefined;
  geminiModel: string;
  // Geo & rider presence
  riderOfflineTimeoutMs: number;
  riderLocationSweepMs: number;
  // Dispatch worker
  dispatchRadiusKm: number;
  dispatchMaxRadiusKm: number;
  dispatchOfferTimeoutMs: number;
  dispatchPollIntervalMs: number;
  dispatchRetryBackoffMs: number;
  // Batching bonus
  batchingEnabled: boolean;
  batchMaxPickupDetourKm: number;
  batchMaxDropoffBearingDeg: number;
  batchMaxRouteDetourKm: number;
  batchStopPenaltySeconds: number;
  // Surge bonus
  surgeEnabled: boolean;
  surgeMaxMultiplier: number;
  // ETA model
  riderAvgSpeedKmh: number;
  defaultPrepTimeSeconds: number;
  // Rate limiting bonus
  rateLimitEnabled: boolean;
  rateLimitDefaultMax: number;
  rateLimitLocationMax: number;
  rateLimitSupportMax: number;
  rateLimitWindowMs: number;
}

export function loadConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    nodeEnv: process.env.NODE_ENV ?? 'development',
    port: envInt('PORT', 3000),
    host: process.env.HOST ?? '0.0.0.0',
    sqlitePath: process.env.SQLITE_PATH ?? './data/tomato.db',
    jwtSecret: process.env.JWT_SECRET ?? 'tomato-live-dev-jwt-secret-change-in-prod',
    jwtExpiresInSeconds: envInt('JWT_EXPIRES_IN_SECONDS', 86400 * 7),
    paymentWebhookSecret: process.env.PAYMENT_WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    webhookToleranceSeconds: envInt('WEBHOOK_TOLERANCE_SECONDS', 300),
    enableEvalHooks: envBool('ENABLE_EVAL_HOOKS', false),
    geminiApiKey: process.env.GEMINI_API_KEY || undefined,
    geminiModel: process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
    riderOfflineTimeoutMs: envInt('RIDER_OFFLINE_TIMEOUT_MS', 60_000),
    riderLocationSweepMs: envInt('RIDER_LOCATION_SWEEP_MS', 5_000),
    dispatchRadiusKm: envFloat('DISPATCH_RADIUS_KM', 5.0),
    dispatchMaxRadiusKm: envFloat('DISPATCH_MAX_RADIUS_KM', 12.0),
    dispatchOfferTimeoutMs: envInt('DISPATCH_OFFER_TIMEOUT_MS', 30_000),
    dispatchPollIntervalMs: envInt('DISPATCH_POLL_INTERVAL_MS', 1_000),
    dispatchRetryBackoffMs: envInt('DISPATCH_RETRY_BACKOFF_MS', 2_000),
    batchingEnabled: envBool('BATCHING_ENABLED', true),
    batchMaxPickupDetourKm: envFloat('BATCH_MAX_PICKUP_DETOUR_KM', 2.0),
    batchMaxDropoffBearingDeg: envFloat('BATCH_MAX_DROPOFF_BEARING_DEG', 75),
    batchMaxRouteDetourKm: envFloat('BATCH_MAX_ROUTE_DETOUR_KM', 3.0),
    batchStopPenaltySeconds: envInt('BATCH_STOP_PENALTY_SECONDS', 180),
    surgeEnabled: envBool('SURGE_ENABLED', true),
    surgeMaxMultiplier: envFloat('SURGE_MAX_MULTIPLIER', 2.5),
    riderAvgSpeedKmh: envFloat('RIDER_AVG_SPEED_KMH', 24.0),
    defaultPrepTimeSeconds: envInt('DEFAULT_PREP_TIME_SECONDS', 600),
    rateLimitEnabled: envBool('RATE_LIMIT_ENABLED', true),
    rateLimitDefaultMax: envInt('RATE_LIMIT_DEFAULT_MAX', 600),
    rateLimitLocationMax: envInt('RATE_LIMIT_LOCATION_MAX', 2400),
    rateLimitSupportMax: envInt('RATE_LIMIT_SUPPORT_MAX', 60),
    rateLimitWindowMs: envInt('RATE_LIMIT_WINDOW_MS', 60_000),
    ...overrides,
  };
}
