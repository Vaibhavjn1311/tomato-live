import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AppConfig } from '../../config';
import { Errors } from '../../errors';
import { verifyWebhookSignature, type PaymentService } from './webhook';

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

export function registerPaymentRoutes(
  app: FastifyInstance,
  config: AppConfig,
  paymentService: PaymentService
): void {
  app.post(
  '/api/payments/webhook',
  {
    config: { rateLimitBucket: 'location' },
    schema: {
        tags: ['Payments'],
        summary: 'Signed payment webhook (X-Signature: t=<unix>,v1=<hex HMAC-SHA256>)',
        headers: {
          type: 'object',
          properties: {
            'x-signature': { type: 'string', example: 't=1700000000,v1=<hex hmac-sha256>' },
          },
        },
        body: {
          type: 'object',
          required: ['id', 'type', 'data'],
          properties: {
            id: { type: 'string', example: 'evt_pay_001' },
            type: { type: 'string', example: 'payment.succeeded' },
            data: {
              type: 'object',
              required: ['order_id', 'amount'],
              properties: {
                order_id: { type: 'string', example: 'ord_demo_placed' },
                amount: { type: 'number', example: 500 },
              },
            },
          },
        },
      },
    },
    async (req) => {
      const signatureHeader = req.headers['x-signature'];
      const sigStr = Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader;
      const rawBody = req.rawBody ?? Buffer.from(JSON.stringify(req.body ?? {}), 'utf8');

      const signatureTimestamp = verifyWebhookSignature(
        sigStr,
        rawBody,
        config.paymentWebhookSecret,
        config.webhookToleranceSeconds
      );

      const parsed = webhookSchema.safeParse(req.body);
      if (!parsed.success) {
        throw Errors.badRequest('VALIDATION_ERROR', 'Invalid webhook payload', parsed.error.flatten());
      }

      return paymentService.handleWebhook(
        parsed.data,
        signatureTimestamp,
        rawBody.toString('utf8')
      );
    }
  );
}
