import crypto from 'node:crypto';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { Errors } from '../../errors';
import { serializeOrder, type OrderDTO, type OrderRecord } from '../../types';
import type { OrderService } from '../orders/service';

export interface ParsedSignatureHeader {
  timestamp: number;
  v1: string;
}

export function parseSignatureHeader(headerValue: string | undefined): ParsedSignatureHeader {
  if (!headerValue || typeof headerValue !== 'string') {
    throw Errors.unauthorized('MISSING_SIGNATURE', 'Missing X-Signature header');
  }

  let timestamp: number | undefined;
  let v1: string | undefined;

  for (const part of headerValue.split(',')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx === -1) continue;
    const key = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (key === 't') {
      const parsed = Number.parseInt(val, 10);
      if (Number.isFinite(parsed) && /^\d+$/.test(val)) {
        timestamp = parsed;
      }
    } else if (key === 'v1') {
      v1 = val.toLowerCase();
    }
  }

  if (timestamp === undefined || !v1 || !/^[0-9a-f]{64}$/.test(v1)) {
    throw Errors.unauthorized(
      'MALFORMED_SIGNATURE',
      'X-Signature must match format t=<unix seconds>,v1=<hex sha256>'
    );
  }

  return { timestamp, v1 };
}

export function verifyWebhookSignature(
  headerValue: string | undefined,
  rawBody: Buffer,
  secret: string,
  toleranceSeconds: number,
  nowUnixSeconds = Math.floor(Date.now() / 1000)
): number {
  const { timestamp, v1 } = parseSignatureHeader(headerValue);

  if (Math.abs(nowUnixSeconds - timestamp) > toleranceSeconds) {
    throw Errors.unauthorized(
      'SIGNATURE_EXPIRED',
      'Webhook signature timestamp is outside the allowed tolerance window'
    );
  }

  const signedPayload = Buffer.concat([Buffer.from(`${timestamp}.`, 'utf8'), rawBody]);
  const expectedHex = crypto
    .createHmac('sha256', secret)
    .update(signedPayload)
    .digest('hex');

  const actualBuf = Buffer.from(v1, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
    throw Errors.unauthorized('INVALID_SIGNATURE', 'Webhook HMAC signature verification failed');
  }

  return timestamp;
}

export interface PaymentWebhookPayload {
  id: string;
  type: string;
  data: {
    order_id: string;
    amount: number;
  };
}

export class PaymentService {
  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly orderService: OrderService,
    private readonly onPaymentUpdated?: (order: OrderDTO, eventType: string) => void
  ) {}

  public handleWebhook(
    payload: PaymentWebhookPayload,
    signatureTimestamp: number,
    rawBodyString: string
  ): { received: true; duplicate: boolean; event_id: string; order_id: string; payment_status: string } {
    let updatedOrder: OrderDTO | null = null;
    let eventName = '';

    const outcome = this.db.transaction(() => {
      const existing = this.db.get<{ event_id: string; order_id: string }>(
        'SELECT event_id, order_id FROM payment_events WHERE event_id = ?',
        payload.id
      );

      if (existing) {
        const order = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', payload.data.order_id);
        return {
          received: true as const,
          duplicate: true,
          event_id: payload.id,
          order_id: payload.data.order_id,
          payment_status: order?.payment_status ?? 'UNKNOWN',
        };
      }

      const order = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', payload.data.order_id);
      if (!order) {
        throw Errors.notFound('ORDER_NOT_FOUND', `Order '${payload.data.order_id}' not found`);
      }

      const now = Date.now();

      if (payload.type === 'payment.succeeded') {
        if (payload.data.amount + 0.01 < order.total) {
          throw Errors.badRequest(
            'PAYMENT_AMOUNT_MISMATCH',
            `Payment amount (${payload.data.amount}) is less than order total (${order.total})`
          );
        }

        this.db.run(
          `INSERT INTO payment_events (event_id, event_type, order_id, amount, signature_timestamp, raw_payload, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          payload.id,
          payload.type,
          order.id,
          payload.data.amount,
          signatureTimestamp,
          rawBodyString,
          now
        );

        if (order.payment_status !== 'SUCCEEDED') {
          this.db.run(
            "UPDATE orders SET payment_status = 'SUCCEEDED', updated_at = ? WHERE id = ?",
            now,
            order.id
          );
          this.orderService.recordEvent(order.id, 'PAYMENT_SUCCEEDED', {
            fromStatus: order.status,
            toStatus: order.status,
            actorId: 'payment_webhook',
            actorRole: 'system',
            metadata: { event_id: payload.id, amount: payload.data.amount },
          });
          eventName = 'PAYMENT_SUCCEEDED';
        }

        const refreshed = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', order.id)!;
        updatedOrder = serializeOrder(refreshed);
        return {
          received: true as const,
          duplicate: false,
          event_id: payload.id,
          order_id: order.id,
          payment_status: refreshed.payment_status,
        };
      }

      if (payload.type === 'payment.failed') {
        this.db.run(
          `INSERT INTO payment_events (event_id, event_type, order_id, amount, signature_timestamp, raw_payload, processed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          payload.id,
          payload.type,
          order.id,
          payload.data.amount,
          signatureTimestamp,
          rawBodyString,
          now
        );

        if (order.payment_status === 'PENDING') {
          this.db.run(
            "UPDATE orders SET payment_status = 'FAILED', updated_at = ? WHERE id = ?",
            now,
            order.id
          );
          this.orderService.recordEvent(order.id, 'PAYMENT_FAILED', {
            fromStatus: order.status,
            toStatus: order.status,
            actorId: 'payment_webhook',
            actorRole: 'system',
            metadata: { event_id: payload.id, amount: payload.data.amount },
          });
          eventName = 'PAYMENT_FAILED';
        }

        const refreshed = this.db.get<OrderRecord>('SELECT * FROM orders WHERE id = ?', order.id)!;
        updatedOrder = serializeOrder(refreshed);
        return {
          received: true as const,
          duplicate: false,
          event_id: payload.id,
          order_id: order.id,
          payment_status: refreshed.payment_status,
        };
      }

      // Acknowledge unknown event types idempotently
      this.db.run(
        `INSERT INTO payment_events (event_id, event_type, order_id, amount, signature_timestamp, raw_payload, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        payload.id,
        payload.type,
        order.id,
        payload.data.amount,
        signatureTimestamp,
        rawBodyString,
        now
      );

      return {
        received: true as const,
        duplicate: false,
        event_id: payload.id,
        order_id: order.id,
        payment_status: order.payment_status,
      };
    });

    if (updatedOrder && eventName && this.onPaymentUpdated) {
      this.onPaymentUpdated(updatedOrder, eventName);
    }

    return outcome;
  }
}
