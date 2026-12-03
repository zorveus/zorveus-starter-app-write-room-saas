import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// All inference uses this local fixture, never the credentials in .env.
const pending = [];
let notify;
let requests = 0;
const upstream = createServer(async (req, res) => {
  for await (const _chunk of req) { /* Drain the request before responding. */ }
  requests++;
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.flushHeaders();
  pending.push(res);
  notify?.();
});
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
const upstreamPort = upstream.address().port;
const reservation = createServer();
await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
const appPort = reservation.address().port;
await new Promise(resolve => reservation.close(resolve));
const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts'], {
  env: { ...process.env, PORT: String(appPort), NODE_ENV: 'development',
    ZORVEUS_APP_ID: 'fixture', ZORVEUS_SERVICE_KEY: 'fixture-service',
    ZORVEUS_PLUS_INFERENCE_KEY: 'fixture-plus', ZORVEUS_PLUS_ULTRA_INFERENCE_KEY: 'fixture-ultra',
    ZORVEUS_API_BASE_URL: `http://127.0.0.1:${upstreamPort}`,
    ZORVEUS_GATEWAY_URL: `http://127.0.0.1:${upstreamPort}/v1`, ZORVEUS_MODEL_ID: 'fixture/model',
  }, stdio: ['ignore', 'pipe', 'pipe'],
});
const limit = (promise, label) => Promise.race([promise, new Promise((_, reject) => {
  const timer = setTimeout(() => reject(new Error(`Timed out: ${label}`)), 10_000);
  timer.unref();
})]);
try {
  await limit(new Promise((resolve, reject) => {
    child.stdout.on('data', chunk => { if (String(chunk).includes('Write room:')) resolve(); });
    child.once('exit', code => reject(new Error(`App exited: ${code}`)));
    child.once('error', reject);
  }), 'app startup');
  const origin = `http://127.0.0.1:${appPort}`;
  const login = await fetch(`${origin}/api/session`, {
    method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ account: 'a' }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = signal => fetch(`${origin}/api/rewrite`, {
    method: 'POST', signal,
    headers: { Origin: origin, Cookie: cookie, Accept: 'application/x-ndjson', 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'Fixture draft' }),
  });
  const nextUpstream = async () => {
    if (!pending.length) await limit(new Promise(resolve => { notify = resolve; }), 'upstream connection');
    notify = undefined;
    return pending.shift();
  };
  const send = (res, content, finish = null) => res.write(`data: ${JSON.stringify({
    id: 'completion_http', choices: [{ index: 0, delta: { content }, finish_reason: finish }],
  })}\n\n`);
  const events = response => {
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    return { reader, async next() {
      while (!buffer.includes('\n')) {
        const chunk = await limit(reader.read(), 'incremental HTTP event');
        assert.equal(chunk.done, false);
        buffer += decoder.decode(chunk.value, { stream: true });
      }
      const split = buffer.indexOf('\n');
      const line = buffer.slice(0, split);
      buffer = buffer.slice(split + 1);
      return JSON.parse(line);
    } };
  };
  const stream = events(await call());
  assert.equal((await stream.next()).type, 'start');
  const provider = await nextUpstream();
  send(provider, 'Early words.');
  assert.equal((await stream.next()).delta, 'Early words.');
  console.log('PASS HTTP streaming: text arrived while the provider response remained open.');
  send(provider, null, 'stop');
  provider.end('data: [DONE]\n\n');
  const completed = await stream.next();
  assert.equal(completed.type, 'done');
  assert.equal(completed.result.text, 'Early words.');
  await stream.reader.cancel();

  const abort = new AbortController();
  const second = events(await call(abort.signal));
  assert.equal((await second.next()).type, 'start');
  const secondProvider = await nextUpstream();
  const closed = once(secondProvider, 'close');
  send(secondProvider, 'Partial text.');
  assert.equal((await second.next()).delta, 'Partial text.');
  abort.abort();
  try { await second.reader.cancel(); } catch { /* Cancellation may already have closed the reader. */ }
  await limit(closed, 'upstream cancellation');
  assert.equal(requests, 2);
  console.log('PASS HTTP cancellation: client disconnect cancelled inference, with no automatic retry.');
} finally {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await once(child, 'exit');
  }
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
}
