import type { ApiError, Rewrite, RewriteEvent } from './types';
export class RequestError extends Error {
  constructor(public detail: ApiError, public activityId?: string) { super(detail.message); }
}
export async function request<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/${path}`, {
      credentials: 'same-origin', cache: 'no-store',
      ...(body !== undefined ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new RequestError({ message: 'The app server is unavailable. For a rewrite, check Activity before trying again.', code: 'network_unavailable', status: 0 });
  }
  const data = await response.json();
  if (!response.ok) throw new RequestError(data.error, data.activityId);
  return data;
}

export async function streamRewrite(
  text: string,
  callbacks: { onStart: (activityId: string) => void; onUpdate: (rewrite: Rewrite) => void },
  signal?: AbortSignal,
): Promise<Rewrite> {
  let activityId: string | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const response = await fetch('/api/rewrite', {
      method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/x-ndjson' },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) {
      const data = await response.json();
      throw new RequestError(data.error, data.activityId);
    }
    // Allow an older app server to finish a request during a rolling update.
    if (response.headers.get('content-type')?.includes('application/json')) {
      const result: Rewrite = await response.json();
      callbacks.onStart(result.activityId);
      return result;
    }
    if (!response.body) throw new Error('Missing stream');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let accumulated = '';
    const consume = (line: string): Rewrite | undefined => {
      if (!line.trim()) return;
      const event: RewriteEvent = JSON.parse(line);
      if (event.type === 'start' && typeof event.activityId === 'string' && !activityId) {
        activityId = event.activityId;
        callbacks.onStart(activityId);
      } else if (event.type === 'delta' && activityId && typeof event.delta === 'string' && typeof event.completionId === 'string') {
        accumulated += event.delta;
        callbacks.onUpdate({ text: accumulated, activityId, completionId: event.completionId, finishReason: null });
      } else if (event.type === 'done' && activityId && event.result?.activityId === activityId &&
        typeof event.result.text === 'string' && event.result.text.trim() &&
        typeof event.result.completionId === 'string' && typeof event.result.finishReason === 'string') {
        return event.result;
      } else if (event.type === 'error' && event.error && typeof event.error.message === 'string') {
        throw new RequestError(event.error, event.activityId ?? activityId);
      } else {
        throw new Error('Invalid stream event');
      }
    };
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const result = consume(line);
        if (result) return result;
      }
      if (done) {
        const result = consume(buffer);
        if (result) return result;
        throw new Error('Stream ended without completion');
      }
    }
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError({
      message: 'The rewrite connection was interrupted. Any text received has been kept and may be incomplete. Check Activity before trying again.',
      code: 'stream_interrupted', status: 0,
    }, activityId);
  } finally {
    if (reader) {
      try { await reader.cancel(); } catch { /* The connection may already be closed. */ }
      reader.releaseLock();
    }
  }
}
