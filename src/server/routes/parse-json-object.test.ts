import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { parseJsonObject } from './shared.js';

// Issue #4358: routes crashed with 500 on a JSON `null` body because a bare
// try/catch around c.req.json() accepts it and `body.field` then throws.
function app() {
  const a = new Hono();
  a.post('/echo', async (c) => {
    const body = await parseJsonObject(c);
    if (!body) return c.json({ error: 'body must be a JSON object' }, 400);
    return c.json({ got: body });
  });
  return a;
}

async function post(body: string | undefined) {
  return app().request('/echo', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body }),
  });
}

describe('parseJsonObject', () => {
  it('returns a JSON object body', async () => {
    const res = await post('{"a":1,"b":{"c":true}}');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ got: { a: 1, b: { c: true } } });
  });

  it('returns an empty object body', async () => {
    const res = await post('{}');
    expect(res.status).toBe(200);
  });

  it.each([
    ['JSON null', 'null'],
    ['an array', '[1,2]'],
    ['a string', '"x"'],
    ['a number', '42'],
    ['a boolean', 'true'],
    ['malformed JSON', '{"a":'],
    ['an empty body', ''],
    ['no body', undefined],
  ])('returns null for %s, so the route answers 400', async (_what, body) => {
    const res = await post(body);
    expect(res.status).toBe(400);
  });

  it('keeps a "__proto__" key as plain data without touching Object.prototype', async () => {
    const res = await post('{"__proto__":{"polluted":true}}');
    expect(res.status).toBe(200);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
