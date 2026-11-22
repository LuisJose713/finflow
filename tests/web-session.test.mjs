import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSessionHandler } from '../server/web-session.mjs';

const origin = 'https://finflow.example';
const user = { id: '7', name: 'Test', email: 'test@example.invalid', role: 'USER' };
const jwt = (seconds = 3600) => 'header.' + Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + seconds })).toString('base64url') + '.signature';
const tokens = () => ({ token: jwt(), refreshToken: 'r'.repeat(43), user });
const response = (body, status = 200) => Response.json(body, { status });
function request(path, { method = 'GET', body, cookie, source = origin, headers = {} } = {}) {
  const values = new Headers(headers);
  if (source) values.set('Origin', source);
  if (cookie) values.set('Cookie', cookie);
  if (body !== undefined) values.set('Content-Type', 'application/json');
  return new Request(origin + '/api/' + path, { method, headers: values, body: body === undefined ? undefined : JSON.stringify(body) });
}

test('login exposes only the profile and stores both credentials as protected host cookies', async () => {
  const issued = tokens();
  const handle = createSessionHandler({ fetchImpl: async (url, options) => {
    assert.equal(url, 'https://finflow-backend-production.up.railway.app/auth/login');
    assert.equal(options.headers.get('Authorization'), null);
    return response(issued);
  } });
  const result = await handle(request('auth/login', { method: 'POST', body: { email: user.email, password: 'test-only' } }));
  assert.deepEqual(await result.json(), { user });
  const cookies = result.headers.getSetCookie();
  assert.equal(cookies.length, 2);
  for (const cookie of cookies) {
    assert.match(cookie, /HttpOnly; Secure; SameSite=Lax/);
    assert.match(cookie, /Path=\//);
    assert.doesNotMatch(cookie, /Domain=/);
  }
  assert.match(result.headers.get('cache-control'), /no-store/);
});

test('Google sign-in and signup establish a session without an existing session or renewal', async () => {
  for (const path of ['auth/google/login', 'auth/google/register']) {
    for (const cookie of [undefined, '__Host-finflow_session=' + jwt(-1) + '; __Host-finflow_refresh=' + 'r'.repeat(43)]) {
      let calls = 0;
      const body = { idToken: 'google-proof', privacyAccepted: true, privacyVersion: 'current', marketingConsent: false };
      const handle = createSessionHandler({ fetchImpl: async (url, options) => {
        calls++;
        assert.equal(url, 'https://finflow-backend-production.up.railway.app/' + path);
        assert.equal(options.method, 'POST');
        assert.equal(options.headers.get('Authorization'), null);
        assert.equal(options.headers.get('Cookie'), null);
        assert.deepEqual(JSON.parse(options.body.toString()), body);
        return response(tokens());
      } });
      const result = await handle(request(path, { method: 'POST', body, cookie }));
      assert.equal(result.status, 200, path);
      assert.equal(calls, 1);
      assert.deepEqual(await result.json(), { user });
      assert.equal(result.headers.getSetCookie().length, 2);
      assert.ok(result.headers.getSetCookie().every(value => value.includes('HttpOnly; Secure; SameSite=Lax')));
      assert.match(result.headers.get('cache-control'), /no-store/);
    }
  }
});

test('Google signup preserves backend validation failures and never issues a session on rejection', async () => {
  for (const [status, body] of [
    [401, { error: 'Credencial de Google inválida' }],
    [409, { code: 'GOOGLE_LINK_REQUIRED', error: 'Vincula tu cuenta desde Seguridad.' }],
    [400, { code: 'PRIVACY_CONSENT_REQUIRED', error: 'Confirma la política vigente.' }],
  ]) {
    let calls = 0;
    const handle = createSessionHandler({ fetchImpl: async () => { calls++; return response(body, status); } });
    const result = await handle(request('auth/google/register', { method: 'POST', body: { idToken: 'google-proof' } }));
    assert.equal(result.status, status);
    assert.equal(calls, 1);
    assert.deepEqual(await result.json(), body);
    assert.equal(result.headers.getSetCookie().length, 0);
  }
});

test('public Google signup still requires the same origin and keeps account linking private', async () => {
  let calls = 0;
  const handle = createSessionHandler({ fetchImpl: async () => { calls++; return response({}); } });
  for (const source of ['https://attacker.example', null]) {
    const result = await handle(request('auth/google/register', { method: 'POST', source, body: { idToken: 'google-proof' } }));
    assert.equal(result.status, 403);
  }
  for (const [path, method] of [['auth/google/status', 'GET'], ['auth/google/link', 'POST'], ['auth/google/link', 'DELETE'], ['auth/google/password', 'POST']]) {
    assert.equal((await handle(request(path, { method }))).status, 401);
  }
  assert.equal(calls, 0);
});

test('writes from another origin or without an Origin are rejected before any upstream call', async () => {
  let calls = 0;
  const handle = createSessionHandler({ fetchImpl: async () => { calls++; return response({}); } });
  for (const source of ['https://attacker.example', null]) {
    const result = await handle(request('transactions', { method: 'POST', source, body: { amount: 1 } }));
    assert.equal(result.status, 403);
  }
  assert.equal(calls, 0);
});

test('an expired access cookie is renewed without exposing either credential to the browser', async () => {
  const issued = tokens();
  const calls = [];
  const handle = createSessionHandler({ fetchImpl: async (url, options) => {
    calls.push(url);
    if (url.endsWith('/auth/refresh')) {
      assert.equal(JSON.parse(options.body).refreshToken, 'r'.repeat(43));
      return response(issued);
    }
    assert.equal(options.headers.get('Authorization'), 'Bearer ' + issued.token);
    assert.equal(options.headers.get('Cookie'), null);
    assert.equal(options.headers.get('X-User-Id'), null);
    return response([{ id: 1, amount: 25000 }]);
  } });
  const result = await handle(request('transactions?month=11', {
    cookie: '__Host-finflow_session=' + jwt(-1) + '; __Host-finflow_refresh=' + 'r'.repeat(43),
    headers: { Authorization: 'Bearer attacker-value', 'X-User-Id': 'another-user' },
  }));
  assert.equal(result.status, 200);
  assert.equal(calls.length, 2);
  assert.match(calls[1], /\/transactions\?month=11$/);
  assert.equal(result.headers.getSetCookie().length, 2);
  assert.equal((await result.json())[0].amount, 25000);
});

test('migration validates the old bearer on the backend before issuing any cookie', async () => {
  let token;
  const handle = createSessionHandler({ fetchImpl: async (url, options) => {
    assert.match(url, /\/auth\/session$/);
    token = options.headers.Authorization;
    return response(tokens());
  } });
  const result = await handle(request('auth/session', { method: 'POST', body: { token: jwt() } }));
  assert.equal(result.status, 200);
  assert.equal(token, 'Bearer ' + jwt());
  assert.deepEqual(await result.json(), { user });
});

test('logout clears both cookies even if backend revocation is temporarily unavailable', async () => {
  const handle = createSessionHandler({ fetchImpl: async () => { throw new Error('offline'); } });
  const result = await handle(request('auth/logout', { method: 'POST', body: {}, cookie: '__Host-finflow_refresh=' + 'r'.repeat(43) }));
  assert.equal(result.status, 204);
  assert.equal(result.headers.getSetCookie().length, 2);
  assert.ok(result.headers.getSetCookie().every(value => value.includes('Max-Age=0')));
});

test('monetary writes are never replayed automatically and late 401s do not clear newer cookies', async () => {
  let calls = 0;
  const handle = createSessionHandler({ fetchImpl: async () => { calls++; return response({ error: 'Unavailable' }, 503); } });
  const result = await handle(request('transactions', { method: 'POST', cookie: '__Host-finflow_session=' + jwt(), body: { amount: 100 } }));
  assert.equal(result.status, 503);
  assert.equal(calls, 1);
  const unauthorized = createSessionHandler({ fetchImpl: async () => response({}, 401) });
  const late = await unauthorized(request('auth/me', { cookie: '__Host-finflow_session=' + jwt() }));
  assert.equal(late.status, 401);
  assert.equal(late.headers.getSetCookie().length, 0);
});

test('exports stream original bytes and retain filename and type', async () => {
  const handle = createSessionHandler({ fetchImpl: async () => new Response(new Uint8Array([1, 2, 3]), { headers: {
    'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'Content-Disposition': 'attachment; filename="FinFlow.xlsx"',
  } }) });
  const result = await handle(request('transactions/export/xlsx', { cookie: '__Host-finflow_session=' + jwt() }));
  assert.deepEqual(new Uint8Array(await result.arrayBuffer()), new Uint8Array([1, 2, 3]));
  assert.match(result.headers.get('content-disposition'), /FinFlow.xlsx/);
});

test('statement preview forwards the browser file and its multipart boundary to the authenticated API', async () => {
  const csv = 'Fecha;Descripción;Débito\n2026-11-20;Mercado;25000\n'.padEnd(2 * 1024 * 1024, '\n');
  const upload = new FormData();
  upload.set('accountId', '12');
  upload.set('file', new Blob([csv], { type: 'text/csv' }), 'extracto.csv');
  const token = jwt();
  const frontend = new Request(origin + '/api/session?__finflow_path=imports%2Fstatements%2Fpreview', {
    method: 'POST', headers: { Origin: origin, Cookie: '__Host-finflow_session=' + token }, body: upload
  });
  const handle = createSessionHandler({ fetchImpl: async (url, options) => {
    assert.equal(url, 'https://finflow-backend-production.up.railway.app/imports/statements/preview');
    assert.equal(options.headers.get('Authorization'), 'Bearer ' + token);
    assert.equal(options.headers.get('Content-Type'), frontend.headers.get('Content-Type'));
    const form = await new Response(options.body, { headers: options.headers }).formData();
    assert.equal(form.get('accountId'), '12');
    assert.equal(form.get('file').name, 'extracto.csv');
    assert.equal(await form.get('file').text(), csv);
    return response({ rows: [{ amount: 25000 }] });
  } });
  const result = await handle(frontend);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { rows: [{ amount: 25000 }] });
});

test('confirmation sends JSON once and statement files stay limited to authenticated preview', async () => {
  let calls = 0;
  const cookie = '__Host-finflow_session=' + jwt();
  const confirmation = { confirmed: true, rows: [{ rowNumber: 2, include: true, amount: 25000 }] };
  const handle = createSessionHandler({ fetchImpl: async (url, options) => {
    calls++;
    assert.match(url, /\/imports\/statements\/confirm$/);
    assert.equal(options.headers.get('Content-Type'), 'application/json');
    assert.deepEqual(JSON.parse(options.body.toString()), confirmation);
    return response({ created: 1 });
  } });
  for (const [path, options, status] of [
    ['imports/statements/preview', { method: 'POST', body: {} }, 401],
    ['imports/statements/preview', { method: 'POST', cookie, source: 'https://other.example', body: {} }, 403],
    ['imports/statements/preview', { method: 'POST', cookie, body: {} }, 415],
    ['imports/statements/confirm', { cookie }, 405],
    ['imports/statements/anything', { method: 'POST', cookie }, 404],
  ]) {
    assert.equal((await handle(request(path, options))).status, status, path);
  }
  const file = new FormData();
  file.set('file', new Blob([new Uint8Array(4 * 1024 * 1024)]), 'extracto.csv');
  for (const [path, status] of [['imports/statements/preview', 413], ['imports/statements/confirm', 413]]) {
    const upload = new Request(origin + '/api/' + path, { method: 'POST', headers: { Origin: origin, Cookie: cookie }, body: file });
    assert.equal((await handle(upload)).status, status);
  }
  const normalFile = new FormData();
  normalFile.set('file', new Blob(['text']), 'extracto.csv');
  const confirmUpload = new Request(origin + '/api/imports/statements/confirm', {
    method: 'POST', headers: { Origin: origin, Cookie: cookie }, body: normalFile
  });
  assert.equal((await handle(confirmUpload)).status, 415);
  assert.equal(calls, 0);
  assert.equal((await handle(request('imports/statements/confirm', { method: 'POST', cookie, body: confirmation }))).status, 200);
  assert.equal(calls, 1);
});

test('missing sessions and disallowed upstream targets fail closed', async () => {
  let calls = 0;
  const handle = createSessionHandler({ fetchImpl: async () => { calls++; return response({}); } });
  assert.equal((await handle(request('auth/me'))).status, 401);
  for (const path of ['https://attacker.example', 'auth/%2e%2e/accounts', 'unknown/path', 'auth/refresh']) {
    assert.ok((await handle(request(path))).status >= 400);
  }
  assert.equal(calls, 0);
});
