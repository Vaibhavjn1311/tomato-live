import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import type { FastifyInstance } from 'fastify';

export async function registerOpenApi(app: FastifyInstance): Promise<void> {
  await app.register(swagger, {
    openapi: {
      info: {
        title: 'Tomato Live API',
        description:
          'Real-time order dispatch and live tracking backend featuring JWT RBAC, strict state machine, idempotent order creation, HMAC-verified payment webhooks, spatial rider indexing, async dispatch queue with batching & surge awareness, SSE tracking with dynamic ETA, and Gemini tool-calling AI support.',
        version: '1.0.0',
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: 'http',
            scheme: 'bearer',
            bearerFormat: 'JWT',
            description: 'Paste the JWT token returned by /api/auth/register or /api/auth/login (without the "Bearer " prefix).',
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
    uiConfig: {
      docExpansion: 'list',
      deepLinking: true,
    },
  });
}
