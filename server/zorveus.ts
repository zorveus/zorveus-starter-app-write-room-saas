import { Zorveus, ZorveusError, ZorveusServiceClient } from "@zorveus/sdk";
import type { ServerConfig } from "./config.js";
import type { ActivityPage, Allowance, Rewrite, Plan } from "../src/types.js";

export interface RewriteOptions {
  displayName?: string;
  signal?: AbortSignal;
  onDelta?: (delta: string, completionId: string) => void;
}

export interface Billing {
  grantCredits(externalUserId: string, amountUsd: string, orderId: string): Promise<void>;
  allowance(externalUserId: string, plan: Plan): Promise<Allowance>;
  activity(externalUserId: string, cursor?: string): Promise<ActivityPage>;
  rewrite(
    externalUserId: string,
    text: string,
    activityId: string,
    plan: Plan,
    options?: RewriteOptions,
  ): Promise<Rewrite>;
}

export function createBilling(
  config: ServerConfig,
  transport: typeof fetch = fetch,
): Billing {
  const inferenceClient = (apiKey: string, streamSignal?: AbortSignal) =>
    new Zorveus({
      apiKey,
      baseURL: config.apiBaseURL,
      gatewayBaseURL: config.gatewayURL,
      // Keep cancellation attached to the actual fetch body after the SDK
      // finishes its headers-only streaming request.
      fetch: streamSignal ? (input, init) => transport(input, {
        ...init, signal: init?.signal ? AbortSignal.any([streamSignal, init.signal]) : streamSignal,
      }) : transport,
      maxRetries: 0,
      timeout: 60_000,
    });
  const inferenceClients: Record<Plan, Zorveus> = {
    plus: inferenceClient(config.inferenceKeys.plus),
    plus_ultra: inferenceClient(config.inferenceKeys.plus_ultra),
  };
  function directKeyFor(plan: Plan) {
    if (plan !== "plus" && plan !== "plus_ultra")
      throw new TypeError("Unknown server plan.");
    const key = config.inferenceKeys[plan];
    if (!key)
      throw new TypeError("Missing direct inference key for the server plan.");
    return key;
  }

  const service = new ZorveusServiceClient({
    apiKey: config.serviceKey,
    baseURL: config.apiBaseURL,
    fetch: transport,
    maxRetries: 1,
    timeout: 15_000,
  });
  const identity = (externalUserId: string) => ({
    appId: config.appId,
    externalUserId,
  });
  return {

    // Grant credits to a user after a purchase. E.g a Stripe webhook can call this endpoint to grant credits after a successful payment.
    async grantCredits(externalUserId, amountUsd, orderId) {
      await service.productUsers.grantCreditByExternalId({
        ...identity(externalUserId),
        externalReference: `write-room:${orderId}`,
        amount: amountUsd,
        currency: 'USD',
        creditUnitsPerUsd: '100',
        source: 'purchase',
        reason: 'Demo credit purchase',
        metadata: { demo_payment: true, order_id: orderId },
      }, { maxRetries: 0 });
    },
    // Get user allowance
    async allowance(externalUserId, plan) {
      // Deliberate first-read creation. A preflight must use upsertIfMissing: false.
      const user = await service.productUsers.getByExternalId({
        ...identity(externalUserId),
        inferenceKey: directKeyFor(plan),
        upsertIfMissing: true,
      });
      const a = user.allowance;
      return {
        remaining: a?.remaining_credit_units ?? null,
        capAmount: a?.cap_amount ?? null,
        currency: a?.currency ?? null,
        period: a?.period ?? null,
        periodEnd: a?.period_end ?? null,
        creditMode: a?.credit_mode ?? null,
        overrunPolicy: a?.overrun_policy ?? null,
      };
    },

    // Activity history function
    async activity(externalUserId, cursor) {
      const page = await service.productUsers.listActivityByExternalId({
        ...identity(externalUserId),
        cursor,
        limit: 10,
        upsertIfMissing: false,
      });
      return {
        items: page.items.map((item) => ({
          id: item.id,
          type: item.type,
          label: item.label,
          amount: item.amount,
          currency: item.currency,
          status: item.status,
          createdAt: item.created_at,
          model: item.type === "usage" ? item.model : null,
          chargedUnits:
            item.type === "usage" ? (item.charged_credit_units ?? null) : null,
          activityId: item.type === "usage"
            ? (typeof item.usage_metadata?.activity_id === "string" ? item.usage_metadata.activity_id : null)
            : (typeof item.metadata?.order_id === "string" ? item.metadata.order_id : null),
        })),
        nextCursor: page.next_cursor,
        hasMore: page.has_more,
      };
    },

    // AI rewrite function
    async rewrite(externalUserId, text, activityId, plan, options) {
      directKeyFor(plan);
      const params = {
        model: config.model,
        // Thinking tokens share the output budget. Leave room for both the
        // model's reasoning and a rewrite of the full 6,000-character draft.
        max_tokens: 4096,
        ...(config.model.startsWith('gemini/gemini-4-') ? { reasoning_effort: 'low' as const } : {}),
        messages: [
          {
            role: "system" as const,
            content:
              "Rewrite the supplied text for clarity and concision. Preserve its meaning, facts, and voice. Do not invent facts. Return only the rewritten text.",
          },
          { role: "user" as const, content: text },
        ],
        zorveusMetadata: {
          externalUserId,
          displayName: options?.displayName,
          usageMetadata: {
            activity_id: activityId,
            activity_label: "Rewrote text",
          },
        },
      };
      if (options?.onDelta) {
        // The SDK's request timeout ends at response headers for streams.
        // Keep a deadline active until the final completion chunk arrives.
        const deadline = new AbortController();
        const timeout = setTimeout(() => deadline.abort(), 60_000);
        const signal = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
        let output = '';
        let completionId = '';
        let finishReason: string | null = null;
        try {
          const stream = await inferenceClient(config.inferenceKeys[plan], signal).chat.completions.create(
            { ...params, stream: true }, { maxRetries: 0, signal },
          );
          for await (const chunk of stream) {
            signal.throwIfAborted();
            if (!Array.isArray(chunk.choices)) throw new ZorveusError('Invalid stream.', { status: 502, code: 'stream_interrupted' });
            const choice = chunk.choices.find(choice => choice.index === 0);
            if (!choice) continue; // Usage-only chunks have no choices.
            if (chunk.id) completionId = chunk.id;
            if (typeof choice.delta?.content === 'string' && choice.delta.content) {
              output += choice.delta.content;
              options.onDelta(choice.delta.content, completionId);
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
          }
          signal.throwIfAborted();
          if (!output.trim()) throw new ZorveusError('Empty completion.', {
            status: 502, code: finishReason === 'length' ? 'output_token_limit' : 'empty_completion',
          });
          if (!finishReason || !completionId) throw new ZorveusError('Incomplete stream.', { status: 502, code: 'stream_interrupted' });
          return { text: output, activityId, completionId, finishReason };
        } catch (error) {
          if (deadline.signal.aborted) throw new ZorveusError('Stream timed out.', { status: 504, code: 'stream_timeout' });
          throw error;
        } finally {
          clearTimeout(timeout);
        }
      }
      const completion = await inferenceClients[plan].chat.completions.create(
        params, { maxRetries: 0 },
      );
      const choice = completion.choices[0];

      if (!choice?.message.content?.trim()) throw new ZorveusError('Empty completion.', {
        status: 502, code: choice?.finish_reason === 'length' ? 'output_token_limit' : 'empty_completion',
      });
      return {
        text: choice.message.content,
        activityId,
        completionId: completion.id,
        finishReason: choice.finish_reason,
      };
    },
  };
}
