// netlify/functions/booking.mjs  (v2 — после security-ревью)
// Serverless-функция Netlify: принимает бронь с сайта и пересылает администратору в Telegram.
// Адрес: POST /api/booking (задан в config внизу файла).
//
// Что изменилось относительно v1:
//  1) Cloudflare Turnstile: honeypot и метку времени скрипт обходит за минуту, капчу — нет.
//  2) Сообщение в Telegram: parse_mode HTML + экранирование; всё, что ввёл клиент, стоит
//     внутри <code>/<pre>. Подделать строки «как от сайта» и вставить кликабельную ссылку нельзя.
//  3) Убираем невидимые и «переворачивающие» Unicode-символы (RLO, zero-width) — ими маскируют текст.
//  4) Размер тела проверяется ДО чтения; дата проверяется на существование (31.02 больше не проходит);
//     время в прошлом на сегодня отклоняется.
//  5) При 429 от Telegram (лимит 20 сообщений/мин в группу) — одна повторная попытка.
//  6) protect_content (по желанию): бот не сможет переслать старые заявки даже с украденным токеном.
//
// v2.1 (по итогам внешнего аудита):
//  7) Тело читается потоком с лимитом в БАЙТАХ (readBodyCapped, как в appointment.mjs салона).
//     Раньше без Content-Length (Transfer-Encoding: chunked) проверка заголовка пропускалась
//     и req.text() читал в память всё подряд. Невалидный UTF-8 теперь — 400.
//
// Секреты — ТОЛЬКО в переменных окружения Netlify:
//   TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, TURNSTILE_SECRET_KEY, SITE_URL
//   (необязательно) TELEGRAM_PROTECT_CONTENT=1

// ---------- Настройки ----------
const MIN_FILL_MS = 3_000;            // быстрее 3 с форму заполняет только бот
const MAX_FORM_AGE_MS = 2 * 3600_000; // старше 2 часов — переиспользованный запрос
const MAX_BODY_BYTES = 4_096;         // нормальная заявка весит < 1 КБ
const TZ = 'Asia/Almaty';             // Казахстан, UTC+5
const MAX_DAYS_AHEAD = 60;
const OPEN_TIME = '08:00';            // держите в синхроне с min/max в BookingForm.astro
const CLOSE_TIME = '22:00';
const MAX_COMMENT_LINES = 8;
const TURNSTILE_ACTION = 'booking';   // то же значение, что action в BookingForm.astro
const TURNSTILE_TEST_SECRET = '1x0000000000000000000000000000000AA'; // тестовый ключ Cloudflare, только для localhost

// Запасной лимит в памяти: 5 заявок с одного IP за 10 минут.
// Живёт, пока жив «тёплый» экземпляр функции. Основной лимит — rateLimit в config внизу.
const memoryHits = new Map();
const MEM_LIMIT = 5;
const MEM_WINDOW_MS = 10 * 60_000;

// ---------- Утилиты ----------
const json = (status, data) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Управляющие символы (C0/C1), мягкий перенос, zero-width, маркеры направления текста
// (LRE/RLE/PDF/LRO/RLO, LRI/RLI/FSI/PDI), BOM. Через них текст «переворачивают» и прячут.
const INVISIBLE_ONE_LINE =
  /[\u0000-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;
// То же, но \n (U+000A) оставляем: комментарий может быть в несколько строк.
const INVISIBLE_MULTI_LINE =
  /[\u0000-\u0009\u000B-\u001F\u007F-\u009F\u00AD\u061C\u180E\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

/** Однострочное поле: без невидимых символов, пробелы схлопнуты. */
const clean = (v, max) =>
  typeof v === 'string'
    ? v.replace(INVISIBLE_ONE_LINE, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
    : '';

/** Многострочное поле: не больше MAX_COMMENT_LINES строк, без пустых «простыней». */
const cleanMultiline = (v, max) => {
  if (typeof v !== 'string') return '';
  return v
    .replace(/\r\n?/g, '\n')
    .replace(INVISIBLE_MULTI_LINE, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, i, arr) => line !== '' || (i > 0 && arr[i - 1] !== '')) // не больше одной пустой строки подряд
    .slice(0, MAX_COMMENT_LINES)
    .join('\n')
    .trim()
    .slice(0, max);
};

/** Экранирование для parse_mode=HTML в Telegram: достаточно &, <, > (и " на всякий случай). */
const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Сегодняшняя дата и текущее время в Казахстане: { date: 'YYYY-MM-DD', time: 'HH:MM' } */
function nowKz() {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    }).formatToParts(new Date()).map((p) => [p.type, p.value]),
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, time: `${parts.hour}:${parts.minute}` };
}

/** 'YYYY-MM-DD' → true, только если такая дата существует (2026-02-31 → false). */
function isRealDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/** +7 700 123-45-67 / 87001234567 → +77001234567. null, если номер не казахстанский мобильный. */
function normalizePhone(raw) {
  const digits = String(raw ?? '').replace(/\D/g, '');
  const m = digits.match(/^(?:7|8)(7\d{9})$/);
  return m ? `+7${m[1]}` : null;
}

/**
 * Читаем тело потоком и обрываем, как только превышен лимит в БАЙТАХ.
 * Content-Length может не быть (Transfer-Encoding: chunked) — тогда проверка заголовка ничего не даёт.
 * Возвращает строку, null — если тело больше лимита, undefined — если это не UTF-8.
 */
export async function readBodyCapped(req, maxBytes) {
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      // Лимит превышен: отменяем поток, остаток тела не читаем и в память не кладём.
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  try {
    // fatal: true — битые байты дают ошибку, а не «кракозябры» (U+FFFD) в сообщении Telegram.
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    return undefined;
  }
}

function rateLimitedInMemory(ip) {
  const now = Date.now();
  const hits = (memoryHits.get(ip) ?? []).filter((t) => now - t < MEM_WINDOW_MS);
  hits.push(now);
  memoryHits.set(ip, hits);
  if (memoryHits.size > 5_000) memoryHits.clear(); // не даём Map разрастись
  return hits.length > MEM_LIMIT;
}

/** Хосты, с которых разрешено отправлять форму: адрес самой функции + SITE_URL. */
function allowedHosts(req) {
  const hosts = new Set([new URL(req.url).host]);
  try {
    if (process.env.SITE_URL) hosts.add(new URL(process.env.SITE_URL).host);
  } catch {
    console.error('[booking] SITE_URL задан с ошибкой — проверьте переменную окружения');
  }
  return hosts;
}

/** Запрос пришёл со страницы нашего сайта (защита от отправки формы с чужих страниц). */
function originAllowed(req) {
  const origin = req.headers.get('origin');
  if (!origin) return false;
  try {
    const o = new URL(origin);
    return allowedHosts(req).has(o.host) && (o.protocol === 'https:' || isLocalHost(o.hostname));
  } catch {
    return false;
  }
}

const isLocalHost = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]';

/** Валидация. Возвращает { data } или { error } с понятным пользователю текстом. */
export function validate(body, now = nowKz()) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { error: 'Некорректный запрос.' };

  const name = clean(body.name, 60);
  if (name.length < 2) return { error: 'Укажите имя.' };

  const phone = normalizePhone(body.phone);
  if (!phone) return { error: 'Укажите телефон в формате +7 7XX XXX XX XX.' };

  const date = String(body.date ?? '');
  if (!isRealDate(date)) return { error: 'Укажите дату.' };
  const maxDate = new Date(Date.parse(now.date) + MAX_DAYS_AHEAD * 864e5).toISOString().slice(0, 10);
  if (date < now.date || date > maxDate) {
    return { error: `Бронь возможна с сегодняшнего дня и на ${MAX_DAYS_AHEAD} дней вперёд.` };
  }

  const time = String(body.time ?? '');
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || time < OPEN_TIME || time > CLOSE_TIME) {
    return { error: `Бронь возможна с ${OPEN_TIME} до ${CLOSE_TIME}.` };
  }
  if (date === now.date && time <= now.time) return { error: 'Это время уже прошло. Выберите другое.' };

  // Только целое 1–40 (строкой "2" из формы или числом 2).
  if (!/^\d{1,2}$/.test(String(body.guests ?? ''))) return { error: 'Укажите число гостей.' };
  const guests = Number(body.guests);
  if (guests < 1 || guests > 40) return { error: 'Гостей — от 1 до 40.' };

  const comment = cleanMultiline(body.comment, 500);

  if (body.consent !== true) return { error: 'Нужно согласие на обработку данных.' };

  return { data: { name, phone, date, time, guests, comment } };
}

/**
 * Текст для Telegram (parse_mode=HTML).
 * Наши строки — снаружи, всё, что ввёл клиент, — экранировано и стоит внутри <code>/<pre>:
 *  - теги из полей не работают (экранирование);
 *  - «Комментарий: \nТелефон: +7 777…» не выглядит как строка от сайта — он внутри серого блока;
 *  - ссылки внутри code/pre Telegram не делает кликабельными (проверьте на тестовой группе).
 */
export function buildMessage(data) {
  const [y, m, d] = data.date.split('-');
  const lines = [
    '🍽 <b>Новая бронь с сайта</b>',
    `Дата: <b>${d}.${m}.${y} в ${data.time}</b>`,
    `Гостей: <b>${data.guests}</b>`,
    `Телефон: ${data.phone}`, // уже нормализован: только +7 и 10 цифр
    `Имя: <code>${escapeHtml(data.name)}</code>`,
  ];
  if (data.comment) lines.push('Комментарий клиента:', `<pre>${escapeHtml(data.comment)}</pre>`);
  lines.push('<i>Ссылки и «просьбы перевести деньги» в заявке пишет клиент, а не сайт.</i>');
  return lines.join('\n');
}

/** Проверка токена Cloudflare Turnstile на стороне сервера. */
async function verifyTurnstile(req, token, ip) {
  const secret = process.env.TURNSTILE_SECRET_KEY;
  if (!secret) return { ok: false, misconfigured: true };
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return { ok: false };

  const host = new URL(req.url).hostname;
  const isTest = secret === TURNSTILE_TEST_SECRET;
  if (isTest && !isLocalHost(host)) {
    // Тестовый ключ пропускает всех — на боевом домене это дыра. Ошибка конфигурации.
    console.error('[booking] тестовый TURNSTILE_SECRET_KEY на боевом домене');
    return { ok: false, misconfigured: true };
  }

  const form = new URLSearchParams({ secret, response: token });
  if (ip && ip !== 'unknown') form.set('remoteip', ip);

  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(5_000),
    });
    const r = await res.json();
    if (r.success !== true) return { ok: false };
    if (isTest) return { ok: true }; // тестовый ключ не возвращает action, hostname = example.com
    // Токен должен быть выдан на НАШЕМ домене и для НАШЕЙ формы — иначе его могли «добыть» на чужом сайте.
    const hostOk = [...allowedHosts(req)].some((h) => h.split(':')[0] === r.hostname);
    return { ok: hostOk && r.action === TURNSTILE_ACTION };
  } catch (e) {
    console.error('[booking] Turnstile недоступен:', e?.name);
    return { ok: false, network: true };
  }
}

/** Отправка в Telegram с одной повторной попыткой при 429 (лимит группы — 20 сообщений/мин). */
async function sendTelegram(token, payload) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8_000),
    });
    if (res.ok) return true;
    if (res.status === 429 && attempt === 0) {
      const body = await res.json().catch(() => ({}));
      const wait = Number(body?.parameters?.retry_after);
      if (Number.isFinite(wait) && wait > 0 && wait <= 5) {
        await sleep(wait * 1000);
        continue;
      }
    }
    // В лог — только статус: без токена (он в URL) и без данных клиента.
    console.error('[booking] Telegram ответил статусом', res.status);
    return false;
  }
  return false;
}

// ---------- Обработчик ----------
export default async (req, context) => {
  // Шаг 1. Только POST.
  if (req.method !== 'POST') return json(405, { error: 'Method not allowed' });

  // Шаг 2. Только со страниц нашего сайта и только JSON.
  if (!originAllowed(req)) return json(403, { error: 'Запрос отклонён.' });
  if (!(req.headers.get('content-type') ?? '').startsWith('application/json')) {
    return json(415, { error: 'Некорректный формат.' });
  }

  // Шаг 3. Размер — ДО чтения тела (иначе функция честно читает мегабайты мусора).
  const declared = Number(req.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return json(413, { error: 'Слишком большой запрос.' });
  }

  // Шаг 4. Запасной лимит по IP.
  const ip = context?.ip ?? req.headers.get('x-nf-client-connection-ip') ?? 'unknown';
  if (rateLimitedInMemory(ip)) return json(429, { error: 'Слишком много попыток.' });

  // Шаг 5. Читаем тело потоком и считаем БАЙТЫ (кириллица — 2 байта на символ); сверх лимита — обрываем.
  // Работает и без Content-Length (chunked): шаг 3 тогда ничего не проверяет, а этот — проверяет.
  const raw = await readBodyCapped(req, MAX_BODY_BYTES);
  if (raw === null) return json(413, { error: 'Слишком большой запрос.' });
  if (raw === undefined) return json(400, { error: 'Некорректный запрос.' });
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return json(400, { error: 'Некорректный запрос.' });
  }

  // Шаг 6. Дешёвый антиспам против глупых ботов. На honeypot отвечаем «успехом».
  if (typeof body?.company === 'string' && body.company.trim() !== '') return json(200, { ok: true });
  const ts = Number(body?.ts);
  const age = Date.now() - ts;
  if (!Number.isFinite(ts) || age < MIN_FILL_MS || age > MAX_FORM_AGE_MS) {
    return json(400, { error: 'Обновите страницу и попробуйте ещё раз.' });
  }

  // Шаг 7. Валидация полей (до похода в Cloudflare — не тратим сетевой запрос на мусор).
  const { data, error } = validate(body);
  if (error) return json(422, { error });

  // Шаг 8. Секреты Telegram на месте?
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) {
    console.error('[booking] TELEGRAM_BOT_TOKEN или TELEGRAM_CHAT_ID не заданы');
    return json(500, { error: 'Форма временно недоступна. Позвоните нам, пожалуйста.' });
  }

  // Шаг 9. Капча. Без неё — отказ (fail closed).
  const captcha = await verifyTurnstile(req, body['cf-turnstile-response'], ip);
  if (captcha.misconfigured) {
    console.error('[booking] TURNSTILE_SECRET_KEY не задан или неверен');
    return json(500, { error: 'Форма временно недоступна. Позвоните нам, пожалуйста.' });
  }
  if (captcha.network) return json(503, { error: 'Проверка временно недоступна. Попробуйте через минуту или позвоните нам.' });
  if (!captcha.ok) return json(403, { error: 'Не удалось пройти проверку. Обновите страницу и попробуйте ещё раз.' });

  // Шаг 10. Отправка в Telegram.
  try {
    const ok = await sendTelegram(token, {
      chat_id: chatId,
      text: buildMessage(data),
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      // 1 = сообщения нельзя переслать/сохранить. Плюс: украденный токен не выгрузит историю заявок
      // через forwardMessage. Минус: персонал тоже не сможет переслать заявку коллеге.
      protect_content: process.env.TELEGRAM_PROTECT_CONTENT === '1',
    });
    if (!ok) return json(502, { error: 'Не удалось отправить. Позвоните нам, пожалуйста.' });
  } catch (e) {
    console.error('[booking] Ошибка сети Telegram:', e?.name);
    return json(502, { error: 'Не удалось отправить. Позвоните нам, пожалуйста.' });
  }

  return json(200, { ok: true });
};

// Маршрут и лимит Netlify (код-правила доступны на всех тарифах):
// не больше 5 запросов в минуту с одного IP; сверх — 429 на краю сети, функция даже не запускается.
export const config = {
  path: '/api/booking',
  rateLimit: {
    windowLimit: 5,
    windowSize: 60,
    aggregateBy: ['ip', 'domain'],
  },
};
