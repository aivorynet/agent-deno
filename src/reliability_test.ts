import { captureException, flush, init, shutdown } from './mod.ts';
import { scrub } from './scrub.ts';

function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(what);
}

Deno.test('secrets do not leave the process', () => {
  const out = JSON.stringify(scrub({
    password: 'hunter2hunter2',
    captured: { name: 'api_key', type: 'string', value: 'abcdefgh12345678' },
    nested: [{ url: 'postgres://app:s3cretpw@db/x' }, 'Authorization: Bearer abcdef0123456789'],
    order: 42,
    empty: null,
    big: 10n,
  }));
  for (const secret of ['hunter2hunter2', 'abcdefgh12345678', 's3cretpw', 'abcdef0123456789']) {
    check(!out.includes(secret), `leaks ${secret}`);
  }
  const back = JSON.parse(out);
  check(back.order === 42 && back.empty === null, out);
  const loop: Record<string, unknown> = { a: 1 };
  loop.self = loop;
  JSON.stringify(scrub(loop));
});

// The agent listens for uncaught errors and has timers for the whole life of the process.
Deno.test({ name: 'an error during an outage arrives later', sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const probe = Deno.listen({ port: 0, hostname: '127.0.0.1' });
  const port = (probe.addr as Deno.NetAddr).port;
  probe.close();
  // The backend is down when the error happens. The error must arrive after the backend is back.
  init({ apiKey: 'test-key', backendUrl: `ws://127.0.0.1:${port}/ws/agent` });
  captureException(new Error('while the backend is down password=hunter2hunter2'));
  check(!(await flush(300)), 'nothing can be sent yet');

  // deno-lint-ignore no-explicit-any
  const got: any[] = [];
  const server = Deno.serve({ port, hostname: '127.0.0.1', onListen: () => {} }, (req) => {
    const { socket, response } = Deno.upgradeWebSocket(req);
    socket.onmessage = (e) => {
      const m = JSON.parse(e.data);
      got.push(m);
      if (m.type === 'register') socket.send(JSON.stringify({ type: 'registered', payload: {} }));
    };
    return response;
  });
  check(await flush(15000), 'the queue is not empty');
  await new Promise((r) => setTimeout(r, 200));
  shutdown();
  await server.shutdown();

  const errors = got.filter((m) => m.type === 'exception');
  check(errors.length === 1, `${errors.length} errors`);
  check(errors[0].payload.message.includes('while the backend is down'), errors[0].payload.message);
  check(!JSON.stringify(got).includes('hunter2hunter2'), 'leaks the password');
} });
