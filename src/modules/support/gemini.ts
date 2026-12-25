import { GoogleGenAI, Type, type FunctionDeclaration } from '@google/genai';
import type { AppConfig } from '../../config';
import type { AppDatabase } from '../../db/database';
import { AppError, Errors } from '../../errors';
import type { LocationStore } from '../geo/locationStore';
import { executeSupportTool, type ToolExecutionResult } from './tools';

const SYSTEM_INSTRUCTION = `You are Tomato Live's order support assistant.
STRICT GROUNDING RULES:
1. You MUST call the provided tools to read real order, timeline, rider location, and dispatch data before answering.
2. NEVER invent, guess, or fabricate an order status, ETA, rider location, offer count, or payment state.
3. Answer clearly and concisely based ONLY on values returned by the tools.
4. When diagnosing why an order is late or checking its progress, call record_delay_classification once with the exact grounded reason_code, severity (LOW, MEDIUM, or HIGH), and a one-sentence summary for operations.
5. If a tool returns an error (such as ORDER_NOT_FOUND), report that exact fact honestly.`;

const TOOL_DECLARATIONS: FunctionDeclaration[] = [
  {
    name: 'get_order_status',
    description: 'Fetch live order status, payment status, assigned rider, surge multiplier, ETA, and promised delivery time.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'The order ID (e.g. ord_...).' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_order_timeline',
    description: 'Fetch chronological audit events for an order to inspect timestamps between stages.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'The order ID.' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'get_rider_live_location',
    description: 'Fetch the assigned rider latest GPS coordinates, speed, online/offline status, and seconds since last ping.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        rider_id: { type: Type.STRING, description: 'The rider ID.' },
      },
      required: ['rider_id'],
    },
  },
  {
    name: 'get_dispatch_history',
    description: 'Fetch dispatch queue status, retry errors, and rider offer history (expired, declined, accepted) for an order.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'The order ID.' },
      },
      required: ['order_id'],
    },
  },
  {
    name: 'record_delay_classification',
    description: 'Persist a structured delay reason classification for the ops team.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        order_id: { type: Type.STRING, description: 'The order ID.' },
        reason_code: {
          type: Type.STRING,
          description:
            'One of: ON_TIME, PAYMENT_PENDING, RESTAURANT_PREP_DELAY, NO_RIDERS_AVAILABLE, RIDER_OFFER_TIMEOUT, RIDER_OFFLINE, TRAFFIC_OR_DISTANCE, CANCELLED, UNKNOWN',
        },
        severity: {
          type: Type.STRING,
          description: 'One of: LOW, MEDIUM, HIGH',
        },
        summary: {
          type: Type.STRING,
          description: 'Brief grounded ops summary citing tool facts.',
        },
      },
      required: ['order_id', 'reason_code', 'severity', 'summary'],
    },
  },
];

export interface SupportAskResult {
  answer: string;
  order_id: string | null;
  delay_classification: Record<string, unknown> | null;
  tool_calls: ToolExecutionResult[];
  model: string;
}

export class GeminiSupportService {
  private readonly client: GoogleGenAI | null;

  constructor(
    private readonly db: AppDatabase,
    private readonly config: AppConfig,
    private readonly locationStore: LocationStore
  ) {
    this.client = config.geminiApiKey ? new GoogleGenAI({ apiKey: config.geminiApiKey }) : null;
  }

  public async ask(question: string, orderId?: string): Promise<SupportAskResult> {
    if (!this.client) {
      throw Errors.serviceUnavailable(
        'AI_PROVIDER_NOT_CONFIGURED',
        'GEMINI_API_KEY is not configured on this server. Set GEMINI_API_KEY to enable AI support.'
      );
    }

    const userPrompt = orderId
      ? `Order ID: ${orderId}\nCustomer/Ops Question: ${question}`
      : question;

    const toolCalls: ToolExecutionResult[] = [];
    let delayClassification: Record<string, unknown> | null = null;

    // Conversation loop supporting multi-step Gemini tool calls
    const contents: Array<Record<string, unknown>> = [
      { role: 'user', parts: [{ text: userPrompt }] },
    ];

    const maxRounds = 6;
    for (let round = 0; round < maxRounds; round++) {
      let response;
      try {
        response = await this.client.models.generateContent({
          model: this.config.geminiModel,
          contents: contents as never,
          config: {
            systemInstruction: SYSTEM_INSTRUCTION,
            temperature: 0,
            tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
          },
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new AppError(
          502,
          'AI_PROVIDER_ERROR',
          `Gemini API call failed (${this.config.geminiModel}): ${message}`
        );
      }

      const functionCalls = response.functionCalls ?? [];
      if (functionCalls.length === 0) {
        const answerText = response.text?.trim() ?? 'Unable to generate a grounded response from order data.';
        return {
          answer: answerText,
          order_id: orderId ?? null,
          delay_classification: delayClassification,
          tool_calls: toolCalls,
          model: this.config.geminiModel,
        };
      }

      // Preserve model turn containing function calls
      const candidateContent = response.candidates?.[0]?.content;
      if (candidateContent) {
        contents.push(candidateContent as unknown as Record<string, unknown>);
      }

      const responseParts: Array<Record<string, unknown>> = [];
      for (const call of functionCalls) {
        const name = call.name ?? 'unknown';
        const args = (call.args ?? {}) as Record<string, unknown>;
        const result = executeSupportTool(
          {
            db: this.db,
            config: this.config,
            locationStore: this.locationStore,
            allowedOrderId: orderId,
          },
          name,
          args
        );

        toolCalls.push({ name, args, result });
        if (name === 'record_delay_classification' && result.recorded === true) {
          delayClassification = result;
        }

        responseParts.push({
          functionResponse: {
            name,
            response: result,
          },
        });
      }

      contents.push({ role: 'user', parts: responseParts });
    }

    return {
      answer: 'Reached maximum tool-call steps while inspecting order data.',
      order_id: orderId ?? null,
      delay_classification: delayClassification,
      tool_calls: toolCalls,
      model: this.config.geminiModel,
    };
  }
}
