// Тесты booking.mjs v2 с подменой fetch (без сети). Запуск из корня проекта: node --test tests/booking.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TELEGRAM_BOT_TOKEN = '123:SECRET';
process.env.TELEGRAM_CHAT_ID = '-100';
process.env.SITE_URL = 'https://cafe.example.kz';
process.env.TURNSTILE_SECRET_KEY = 'real-secret';

const mod = await import('../netlify/functions/booking.mjs');
const handler = mod.default;

const calls = [];
let tgStatuses = [];
let siteverify = { success: true, hostname: 'cafe.example.kz', action: 'booking' };
globalThis.fetch = async (url, init) => {
  calls.push({ url: String(url), init });
  if (String(url).includes('siteverify')) return new Response(JSON.stringify(siteverify));
  const st = tgStatuses.shift() ?? 200;
  return new Response(JSON.stringify(st === 429 ? { parameters: { retry_after: 1 } } : { ok: true }), { status: st });
};

const future = new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10);
const good = () => ({
  name: 'Айгерим', phone: '+7 701 234-56-78', date: future, time: '19:00', guests: '4',
  comment: '', consent: true, company: '', ts: Date.now() - 10_000, 'cf-turnstile-response': 'tok',
});
const req = (body, { origin = 'https://cafe.example.kz', host = 'cafe.example.kz', raw } = {}) =>
  new Request(`https://${host}/api/booking`, {
    method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: raw ?? JSON.stringify(body),
  });
let ipN = 0;
const ctx = () => ({ ip: `10.0.0.${++ipN}` });
const lastTg = () => JSON.parse(calls.filter((c) => c.url.includes('api.telegram.org')).at(-1).init.body);

test('нормальная заявка уходит, HTML-режим', async () => {
  const r = await handler(req(good()), ctx());
  assert.equal(r.status, 200);
  const p = lastTg();
  assert.equal(p.parse_mode, 'HTML');
  assert.match(p.text, /Имя: <code>Айгерим<\/code>/);
  assert.match(p.text, /\+77012345678/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
});

test('подделка строк и HTML в комментарии экранируются и остаются внутри <pre>', async () => {
  const b = good();
  b.name = '<b>Админ</b>‮etis​';
  b.comment = 'у окна\n\n\n\nТелефон: +7 777 000 00 00\n<a href="https://evil.kz">оплатить депозит</a>';
  const r = await handler(req(b), ctx());
  assert.equal(r.status, 200);
  const t = lastTg().text;
  assert.ok(!t.includes('<a '), 'тег <a> не должен пройти');
  assert.ok(!t.includes('<b>Админ'), 'тег <b> из имени не должен пройти');
  assert.ok(!/[‮​]/.test(t), 'невидимые символы удалены');
  const pre = t.match(/<pre>([\s\S]*)<\/pre>/)[1];
  assert.ok(pre.includes('Телефон: +7 777'), 'поддельная строка внутри блока клиента');
  assert.ok(!pre.includes('\n\n\n'), 'пустые строки схлопнуты');
  // Наших "Телефон:" строк вне <pre> ровно одна
  assert.equal(t.replace(/<pre>[\s\S]*<\/pre>/, '').match(/Телефон:/g).length, 1);
});

test('31 февраля и прошедшее время отклоняются', () => {
  const now = { date: '2027-02-10', time: '18:30' };
  assert.ok(mod.validate({ ...good(), date: '2027-02-31' }, now).error);
  assert.ok(mod.validate({ ...good(), date: '2027-02-10', time: '18:00' }, now).error);
  assert.ok(mod.validate({ ...good(), date: '2027-02-10', time: '19:00' }, now).data);
});

test('без капчи / с капчей с чужого домена / с чужим action — 403', async () => {
  const b = good(); delete b['cf-turnstile-response'];
  assert.equal((await handler(req(b), ctx())).status, 403);
  siteverify = { success: true, hostname: 'evil.example', action: 'booking' };
  assert.equal((await handler(req(good()), ctx())).status, 403);
  siteverify = { success: true, hostname: 'cafe.example.kz', action: 'login' };
  assert.equal((await handler(req(good()), ctx())).status, 403);
  siteverify = { success: true, hostname: 'cafe.example.kz', action: 'booking' };
});

test('тестовый секрет Turnstile на боевом домене — 500, на localhost — 200', async () => {
  process.env.TURNSTILE_SECRET_KEY = '1x0000000000000000000000000000000AA';
  siteverify = { success: true, hostname: 'example.com' };
  assert.equal((await handler(req(good()), ctx())).status, 500);
  const local = req(good(), { origin: 'http://localhost:8888', host: 'localhost:8888' });
  assert.equal((await handler(local, ctx())).status, 200);
  process.env.TURNSTILE_SECRET_KEY = 'real-secret';
  siteverify = { success: true, hostname: 'cafe.example.kz', action: 'booking' };
});

test('чужой Origin и http-Origin — 403', async () => {
  assert.equal((await handler(req(good(), { origin: 'https://evil.kz' }), ctx())).status, 403);
  assert.equal((await handler(req(good(), { origin: 'http://cafe.example.kz' }), ctx())).status, 403);
});

test('большое тело — 413 (по байтам)', async () => {
  const b = good(); b.comment = 'я'.repeat(2100); // 2100 символов ≈ 4200 байт
  assert.equal((await handler(req(b), ctx())).status, 413);
});

test('Telegram 429 → одна повторная попытка', async () => {
  tgStatuses = [429, 200];
  const before = calls.length;
  const r = await handler(req(good()), ctx());
  assert.equal(r.status, 200);
  assert.equal(calls.slice(before).filter((c) => c.url.includes('telegram')).length, 2);
});

test('токен не попадает в ответ при ошибке Telegram', async () => {
  tgStatuses = [500];
  const r = await handler(req(good()), ctx());
  assert.equal(r.status, 502);
  assert.ok(!(await r.text()).includes('SECRET'));
});

// ---------- Тело без Content-Length (Transfer-Encoding: chunked) ----------
// Request с ReadableStream в теле не получает заголовок Content-Length — так же, как chunked-запрос на Netlify.
const streamReq = (stream) =>
  new Request('https://cafe.example.kz/api/booking', {
    method: 'POST',
    headers: { origin: 'https://cafe.example.kz', 'content-type': 'application/json' },
    body: stream,
    duplex: 'half', // обязательно для потокового тела в Node
  });

test('без Content-Length (chunked) больше 4 КБ — 413, и функция не дочитывает тело до конца', async () => {
  let pulled = 0;
  const chunk = new TextEncoder().encode('{"comment":"' + 'я'.repeat(500)); // ~1 КБ на кусок
  const stream = new ReadableStream({
    // «Бесконечный» поток: 1000 кусков ≈ 1 МБ. Старый код (req.text()) прочитал бы их все.
    pull(c) { pulled++; if (pulled > 1000) c.close(); else c.enqueue(chunk); },
  });
  const r = streamReq(stream);
  assert.equal(r.headers.get('content-length'), null, 'у запроса не должно быть Content-Length');
  const res = await handler(r, ctx());
  assert.equal(res.status, 413);
  assert.ok(pulled < 20, `прочитано кусков: ${pulled}`);
});

test('без Content-Length (chunked) нормальная заявка по кускам — проходит', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify(good()));
  const parts = [bytes.slice(0, 7), bytes.slice(7, 100), bytes.slice(100)];
  // Режем и посреди многобайтной кириллицы: склейка до декодирования не должна её ломать.
  const stream = new ReadableStream({ pull(c) { const p = parts.shift(); if (p) c.enqueue(p); else c.close(); } });
  const res = await handler(streamReq(stream), ctx());
  assert.equal(res.status, 200);
  assert.match(lastTg().text, /Имя: <code>Айгерим<\/code>/);
});

test('битый UTF-8 — 400, в Telegram ничего не уходит', async () => {
  const [head, tail] = JSON.stringify({ ...good(), name: 'ЖЖ' }).split('ЖЖ');
  const enc = new TextEncoder();
  const bytes = new Uint8Array([...enc.encode(head + 'Ай'), 0xff, 0xfe, ...enc.encode('герим' + tail)]);
  const before = calls.filter((c) => c.url.includes('api.telegram.org')).length;
  const res = await handler(req(null, { raw: bytes }), ctx());
  assert.equal(res.status, 400);
  assert.equal(calls.filter((c) => c.url.includes('api.telegram.org')).length, before);
});
