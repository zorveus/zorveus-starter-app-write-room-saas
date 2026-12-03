import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApi } from '../server/api';
import { readConfig } from '../server/config';
import { createBilling } from '../server/zorveus';
import { streamRewrite } from '../src/api';

afterEach(() => vi.unstubAllGlobals());

const config = readConfig({
  ZORVEUS_APP_ID: 'app_fixture', ZORVEUS_SERVICE_KEY: 'service_fixture',
  ZORVEUS_PLUS_INFERENCE_KEY: 'plus_fixture', ZORVEUS_PLUS_ULTRA_INFERENCE_KEY: 'ultra_fixture',
  ZORVEUS_API_BASE_URL: 'http://localhost:8000', ZORVEUS_GATEWAY_URL: 'http://localhost:4000/v1',
});
const encoder = new TextEncoder();
function gateway() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(value) { controller = value; } });
  const fetcher = vi.fn<typeof fetch>(async (_input, init) => {
    init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Aborted', 'AbortError')), { once: true });
    return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
  });
  return {
    fetcher,
    delta(content: string | null, finishReason: string | null = null) {
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ id: 'completion_fixture', choices: [{ index: 0, delta: { content }, finish_reason: finishReason }] })}\n\n`));
    },
    close() { controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close(); },
  };
}
async function application(fetcher: typeof fetch) {
  const api = createApi(config, createBilling(config, fetcher), true);
  const login = await api(new Request('http://localhost/api/session', {
    method: 'POST', headers: { Origin: 'http://localhost' }, body: JSON.stringify({ account: 'b' }),
  }));
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = (signal?: AbortSignal) => api(new Request('http://localhost/api/rewrite', {
    method: 'POST', signal,
    headers: { Origin: 'http://localhost', Cookie: cookie, Accept: 'application/x-ndjson' },
    body: JSON.stringify({ text: 'Draft', name: 'Forged name', displayName: 'Forged name', plan: 'plus', externalUserId: 'forged' }),
  }));
  return { call };
}

describe('streaming through the SDK and app API', () => {
  it('leaves room for thinking and reports budget exhaustion before visible text', async () => {
    const upstream = gateway();
    const billing = createBilling({ ...config, model: 'gemini/gemini-4-neon' }, upstream.fetcher);
    const result = billing.rewrite('customer', 'Draft', 'rewrite_budget', 'plus', { onDelta: vi.fn() });
    const rejection = expect(result).rejects.toMatchObject({ code: 'output_token_limit', status: 502 });
    upstream.delta(null, 'length');
    upstream.close();
    await rejection;
    expect(JSON.parse(String(upstream.fetcher.mock.calls[0][1]?.body))).toMatchObject({
      max_tokens: 4096, reasoning_effort: 'low', stream: true,
    });
  });

  it('keeps reasoning settings out of requests to other model families', async () => {
    const upstream = gateway();
    const result = createBilling({ ...config, model: 'openai/fixture' }, upstream.fetcher)
      .rewrite('customer', 'Draft', 'rewrite_other_model', 'plus', { onDelta: vi.fn() });
    upstream.delta('A rewrite.', 'stop');
    upstream.close();
    await expect(result).resolves.toMatchObject({ text: 'A rewrite.' });
    expect(JSON.parse(String(upstream.fetcher.mock.calls[0][1]?.body))).not.toHaveProperty('reasoning_effort');
  });

  it('delivers text before completion and keeps one request locked to the authenticated plan', async () => {
    const upstream = gateway();
    const { call } = await application(upstream.fetcher);
    const response = await call();
    expect(response.headers.get('content-type')).toContain('application/x-ndjson');
    const reader = response.body!.getReader();
    const start = JSON.parse(new TextDecoder().decode((await reader.read()).value));
    expect(start).toMatchObject({ type: 'start', activityId: expect.stringMatching(/^rewrite_/) });
    upstream.delta('A clearer ');
    const first = JSON.parse(new TextDecoder().decode((await reader.read()).value));
    expect(first).toMatchObject({ type: 'delta', delta: 'A clearer ' });
    expect((await call()).status).toBe(409);
    const init = upstream.fetcher.mock.calls[0][1]!;
    expect(new Headers(init.headers).get('authorization')).toBe('Bearer ultra_fixture');
    expect(JSON.parse(String(init.body))).toMatchObject({ stream: true, metadata: {
      external_user_id: 'write-room-demo-b', usage_metadata: { activity_id: start.activityId },
      product_user: { display_name: 'Sam Rivera' },
    } });
    upstream.delta('draft.');
    upstream.delta(null, 'length');
    upstream.close();
    let rest = '';
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      rest += new TextDecoder().decode(chunk.value);
    }
    const events = rest.trim().split('\n').map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ type: 'done', result: {
      text: 'A clearer draft.', finishReason: 'length', activityId: start.activityId,
    } });
    expect(upstream.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])('reports an unfinished stream without retrying, with text = %s', async hasText => {
    const upstream = gateway();
    const { call } = await application(upstream.fetcher);
    const response = await call();
    if (hasText) upstream.delta('Keep this fragment.');
    upstream.close();
    const data = await response.text();
    const events = data.trim().split('\n').map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ type: 'error', error: {
      code: hasText ? 'stream_interrupted' : 'empty_completion', status: 502,
    } });
    expect(events.some(event => event.type === 'done')).toBe(false);
    expect(upstream.fetcher).toHaveBeenCalledTimes(1);
    expect(data).not.toMatch(/plus_fixture|ultra_fixture|service_fixture/);
  });

  it('aborts upstream when the response is cancelled and releases the generation lock', async () => {
    const upstream = gateway();
    const { call } = await application(upstream.fetcher);
    const response = await call();
    await response.body!.cancel();
    await vi.waitFor(() => expect(upstream.fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true));
    // A later explicit request must reach inference rather than return 409.
    let next!: Response;
    await vi.waitFor(async () => {
      next = await call();
      expect(next.status).toBe(200);
    });
    await next.text();
    expect(upstream.fetcher).toHaveBeenCalledTimes(2);
  });

  it('times out a stalled body after headers arrive without retrying inference', async () => {
    vi.useFakeTimers();
    try {
      const upstream = gateway();
      const result = createBilling(config, upstream.fetcher).rewrite('customer', 'Draft', 'rewrite_timeout', 'plus', { onDelta: vi.fn() });
      const rejection = expect(result).rejects.toMatchObject({ code: 'stream_timeout', status: 504 });
      await vi.advanceTimersByTimeAsync(60_000);
      await rejection;
      expect(upstream.fetcher).toHaveBeenCalledTimes(1);
      expect(upstream.fetcher.mock.calls[0][1]?.signal?.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it('preserves allowance denial codes in stream events without exposing provider details', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: {
      code: 'zorveus_product_user_allowance_insufficient', message: 'private-provider-sentinel',
    } }, { status: 403 }));
    const { call } = await application(fetcher);
    const data = await (await call()).text();
    const events = data.trim().split('\n').map(line => JSON.parse(line));
    expect(events.at(-1)).toMatchObject({ type: 'error', error: {
      code: 'zorveus_product_user_allowance_insufficient', status: 403,
    } });
    expect(data).not.toContain('private-provider-sentinel');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('browser stream decoder', () => {
  it('handles fragmented UTF-8, multiple events per read, and a final event without a newline', async () => {
    const result = { text: 'Café ☕', activityId: 'rewrite_fixture', completionId: 'completion_fixture', finishReason: 'stop' };
    const wire = [
      { type: 'start', activityId: result.activityId },
      { type: 'delta', delta: 'Café ', completionId: result.completionId },
      { type: 'delta', delta: '☕', completionId: result.completionId },
      { type: 'done', result },
    ].map(event => JSON.stringify(event)).join('\n');
    const bytes = encoder.encode(wire);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        for (let index = 0; index < bytes.length; index++) controller.enqueue(bytes.slice(index, index + 1));
        controller.close();
      },
    }), { headers: { 'Content-Type': 'application/x-ndjson' } })));
    const onStart = vi.fn();
    const onUpdate = vi.fn();
    expect(await streamRewrite('Draft', { onStart, onUpdate })).toEqual(result);
    expect(onStart).toHaveBeenCalledWith(result.activityId);
    expect(onUpdate.mock.calls.map(([value]) => value.text)).toEqual(['Café ', 'Café ☕']);
  });

  it('rejects a connection ending without done and keeps its Activity reference', async () => {
    const wire = [
      { type: 'start', activityId: 'rewrite_partial' },
      { type: 'delta', delta: 'Keep me.', completionId: 'completion_partial' },
    ].map(event => JSON.stringify(event)).join('\n');
    const fetcher = vi.fn(async () => new Response(wire, { headers: { 'Content-Type': 'application/x-ndjson' } }));
    vi.stubGlobal('fetch', fetcher);
    const onUpdate = vi.fn();
    await expect(streamRewrite('Draft', { onStart: vi.fn(), onUpdate })).rejects.toMatchObject({
      activityId: 'rewrite_partial', detail: { code: 'stream_interrupted' },
    });
    expect(onUpdate.mock.calls[0][0].text).toBe('Keep me.');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
