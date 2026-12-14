import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleMcp, ALL_TOOLS, tokenFrom } from '../src/server.ts';
import { handler } from '../src/handler.ts';
import { normalizePath, authHeader } from '../src/disk.ts';

type Call = { method: string; url: URL; auth: string | null; body?: unknown };

function fakeDisk(routes: Record<string, (c: Call) => Response | Promise<Response>>) {
  const calls: Call[] = [];
  const impl: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const c: Call = { method: init?.method ?? 'GET', url, auth: new Headers(init?.headers).get('authorization'), body: init?.body };
    calls.push(c);
    const h = routes[`${c.method} ${url.host}${url.pathname}`];
    return h ? h(c) : new Response('{"error":"DiskNotFoundError","message":"nope"}', { status: 404 });
  };
  return { impl, calls };
}
const D = 'cloud-api.yandex.net/v1/disk';

function rpc(method: string, params: unknown, auth: string | null = 'Bearer tok'): Request {
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (auth) headers.authorization = auth;
  return new Request('http://x/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
}
const call = (name: string, args: unknown, auth?: string) => rpc('tools/call', { name, arguments: args }, auth);
const text = (r: { result: { content: Array<{ text: string }> } }) => r.result.content[0].text;

test('normalizePath / authHeader', () => {
  assert.equal(normalizePath('/a/b'), 'disk:/a/b');
  assert.equal(normalizePath('a'), 'disk:/a');
  assert.equal(normalizePath('/'), 'disk:/');
  assert.equal(normalizePath('app:/x'), 'app:/x');
  assert.equal(normalizePath('TRASH:/x'), 'trash:/x');
  assert.equal(authHeader('Bearer abc'), 'OAuth abc');
  assert.equal(authHeader('abc'), 'OAuth abc');
});

test('tokenFrom accepts Bearer, OAuth and the BYOK header', () => {
  const mk = (h: Record<string, string>) => new Request('http://x', { headers: h });
  assert.equal(tokenFrom(mk({ authorization: 'Bearer t1' })), 't1');
  assert.equal(tokenFrom(mk({ authorization: 'OAuth t2' })), 't2');
  assert.equal(tokenFrom(mk({ 'x-yandex-oauth-token': 'OAuth t3' })), 't3');
  assert.equal(tokenFrom(mk({})), undefined);
});

test('tools/list: unique names, annotations', async () => {
  const body = await (await handleMcp(rpc('tools/list', {}))).json();
  const tools = body.result.tools as Array<{ name: string; annotations: Record<string, boolean> }>;
  assert.equal(tools.length, ALL_TOOLS.length);
  assert.equal(new Set(tools.map((t) => t.name)).size, tools.length);
  assert.ok(tools.every((t) => t.name.startsWith('disk_')));
  assert.equal(tools.find((t) => t.name === 'disk_delete')!.annotations.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === 'disk_trash_empty')!.annotations.destructiveHint, true);
  assert.equal(tools.find((t) => t.name === 'disk_list')!.annotations.readOnlyHint, true);
});

test('missing token → 401 with explanation; GET → 405', async () => {
  const res = await handleMcp(new Request('http://x/mcp', { method: 'POST', body: '{}' }));
  assert.equal(res.status, 401);
  assert.match((await res.json()).error.message, /Authorization/);
  assert.equal((await handleMcp(new Request('http://x/mcp'))).status, 405);
});

test('disk_list normalizes path, sends OAuth header, slims items', async () => {
  const f = fakeDisk({
    [`GET ${D}/resources`]: () => Response.json({ path: 'disk:/Docs', type: 'dir', _embedded: { total: 1, offset: 0, items: [{ name: 'a.txt', path: 'disk:/Docs/a.txt', type: 'file', size: 5, antivirus_status: 'clean', file: 'https://x' }] } }),
  });
  const r = await (await handleMcp(call('disk_list', { path: '/Docs' }), f.impl)).json();
  assert.equal(f.calls[0].auth, 'OAuth tok');
  assert.equal(f.calls[0].url.searchParams.get('path'), 'disk:/Docs');
  const out = JSON.parse(text(r));
  assert.equal(out.total, 1);
  assert.deepEqual(Object.keys(out.items[0]).sort(), ['name', 'path', 'size', 'type']);
});

test('disk_delete waits for the async operation', async () => {
  let polls = 0;
  const f = fakeDisk({
    [`DELETE ${D}/resources`]: () => Response.json({ href: 'https://cloud-api.yandex.net/v1/disk/operations/op1' }, { status: 202 }),
    [`GET ${D}/operations/op1`]: () => Response.json({ status: ++polls < 2 ? 'in-progress' : 'success' }),
  });
  const r = await (await handleMcp(call('disk_delete', { path: '/Old' }), f.impl)).json();
  assert.deepEqual(JSON.parse(text(r)), { status: 'success' });
  assert.equal(f.calls[0].url.searchParams.get('permanently'), 'false');
});

test('disk_delete of a file returns 204 ok', async () => {
  const f = fakeDisk({ [`DELETE ${D}/resources`]: () => new Response(null, { status: 204 }) });
  const r = await (await handleMcp(call('disk_delete', { path: '/a.txt', permanently: true }), f.impl)).json();
  assert.equal(r.result.isError, undefined);
  assert.equal(f.calls[0].url.searchParams.get('permanently'), 'true');
});

test('disk_write_text: asks for upload link then PUTs the text', async () => {
  let put = '';
  const f = fakeDisk({
    [`GET ${D}/resources/upload`]: () => Response.json({ href: 'https://uploader.yandex.net/u/1', method: 'PUT' }),
    ['PUT uploader.yandex.net/u/1']: (c) => { put = String(c.body); return new Response(null, { status: 201 }); },
  });
  const r = await (await handleMcp(call('disk_write_text', { path: '/n.txt', content: 'привет', overwrite: true }), f.impl)).json();
  assert.equal(put, 'привет');
  assert.equal(JSON.parse(text(r)).bytes, 12);
  assert.equal(f.calls[0].url.searchParams.get('overwrite'), 'true');
  assert.equal(f.calls[1].auth, null);
});

test('disk_read_text downloads via href without auth and truncates', async () => {
  const f = fakeDisk({
    [`GET ${D}/resources/download`]: () => Response.json({ href: 'https://downloader.disk.yandex.ru/f/1' }),
    ['GET downloader.disk.yandex.ru/f/1']: () => new Response('hello'),
  });
  const r = await (await handleMcp(call('disk_read_text', { path: '/n.txt' }), f.impl)).json();
  assert.deepEqual(JSON.parse(text(r)), { text: 'hello', truncated: false, bytes: 5 });
  assert.equal(f.calls[1].auth, null);
});

test('disk_search filters by name and folder', async () => {
  const f = fakeDisk({
    [`GET ${D}/resources/files`]: () => Response.json({ items: [
      { name: 'Отчёт.pdf', path: 'disk:/Work/Отчёт.pdf', type: 'file' },
      { name: 'отчет2.pdf', path: 'disk:/Home/отчет2.pdf', type: 'file' },
      { name: 'cat.jpg', path: 'disk:/Work/cat.jpg', type: 'file' },
    ] }),
  });
  const r = await (await handleMcp(call('disk_search', { query: 'отчёт', folder: '/Work' }), f.impl)).json();
  const out = JSON.parse(text(r));
  assert.deepEqual(out.items.map((i: { name: string }) => i.name), ['Отчёт.pdf']);
  assert.equal(out.scanned, 3);
});

test('disk_publish publishes then reads the public url', async () => {
  const f = fakeDisk({
    [`PUT ${D}/resources/publish`]: () => Response.json({ href: 'x' }),
    [`GET ${D}/resources`]: () => Response.json({ public_url: 'https://disk.yandex.ru/i/abc', public_key: 'k' }),
  });
  const r = await (await handleMcp(call('disk_publish', { path: '/a.txt' }), f.impl)).json();
  assert.equal(JSON.parse(text(r)).public_url, 'https://disk.yandex.ru/i/abc');
});

test('errors become agent-readable text', async () => {
  const mk = (status: number, body: string) => fakeDisk({ [`GET ${D}/resources`]: () => new Response(body, { status }) });
  const run = async (status: number, body: string) => {
    const r = await (await handleMcp(call('disk_get', { path: '/x' }), mk(status, body).impl)).json();
    assert.equal(r.result.isError, true);
    return text(r);
  };
  assert.match(await run(401, '{"error":"UnauthorizedError","message":"Не авторизован."}'), /переподключит/);
  assert.match(await run(403, '{"error":"ForbiddenError"}'), /cloud_api:disk\.read/);
  assert.match(await run(404, '{"error":"DiskNotFoundError","message":"Ресурс не найден."}'), /disk_list/);
  assert.match(await run(429, '{}'), /30–60/);
  assert.match(await run(500, 'oops'), /Повтори/);
});

test('handler adapts a YC event (base64 body)', async () => {
  const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })).toString('base64');
  const res = await handler({
    httpMethod: 'POST', isBase64Encoded: true, body,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer smoke' },
  });
  assert.equal(res.statusCode, 200);
  assert.ok(JSON.parse(res.body).result.tools.length > 0);
});
