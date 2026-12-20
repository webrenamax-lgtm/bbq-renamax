/**
 * BBQ Renamax — сервер замовлень і адмінки (Cloudflare Worker).
 *
 * 1) POST /              замовлення з сайту → перевірка → Telegram власнику. Токен бота живе лише тут.
 * 2) /admin/…            адмінка сайту (admin.html): вхід за паролем, збереження content.json і фото страв прямо в GitHub,
 *                        тож власник змінює ціни, тексти й фото у звичайній формі — без JSON і без GitHub.
 *
 * Змінні воркера (Settings → Variables and Secrets):
 *   BOT_TOKEN        Secret  токен бота від @BotFather
 *   CHAT_ID          Secret  chat_id власника або групи (група: -100…); кілька — через кому
 *   ALLOWED_ORIGINS  Text    https://bbq.renamax.com.ua,https://webrenamax-lgtm.github.io   (через кому)
 *   ADMIN_PASSWORD   Secret  пароль до адмінки (від 10 символів); зміна пароля розлогінює всі пристрої
 *   GITHUB_TOKEN     Secret  fine-grained токен GitHub: лише репозиторій сайту, Contents — Read and write
 *   GITHUB_REPO      Text    необов'язково: власник/репозиторій (типово webrenamax-lgtm/bbq-renamax)
 *
 * Захист замовлень від спаму: перевірка Origin, ліміт запитів з однієї IP, приховане поле-пастка,
 * мінімальний час заповнення, сувора валідація й обрізання полів.
 * Захист адмінки: пароль (порівняння за сталий час), ліміт невдалих входів, підписаний токен сесії на 30 днів,
 * перевірка версії файлу (не перезапише чужі зміни), межі розміру; адресу сервера замовлень з адмінки змінити не можна.
 * Опційно можна підключити Rate Limiting binding з назвою ORDER_LIMITER — тоді ліміт замовлень надійніший.
 */

const MAX_BODY = 16 * 1024;                          // максимальний розмір замовлення, байт
const MIN_FILL_MS = 1500;                            // швидше людина не встигає — це бот
const RATE = { count: 8, windowMs: 10 * 60 * 1000 }; // замовлень з однієї IP за 10 хв
const hits = new Map();

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const allowed = list(env.ALLOWED_ORIGINS);
    const originOk = allowed.length === 0 || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': originOk && origin ? origin : allowed[0] || '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      Vary: 'Origin',
    };

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    const path = new URL(request.url).pathname;
    if (path.startsWith('/admin/')) return admin(request, env, path, cors, originOk);
    if (request.method === 'GET') return text('BBQ Renamax order relay: OK', 200, cors);
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, cors);
    if (!originOk) return json({ ok: false, error: 'origin' }, 403, cors);
    if (!env.BOT_TOKEN || !env.CHAT_ID) return json({ ok: false, error: 'config' }, 500, cors);

    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    if (!(await allow(ip, env))) return json({ ok: false, error: 'rate' }, 429, cors);

    const raw = await request.text();
    if (raw.length > MAX_BODY) return json({ ok: false, error: 'size' }, 413, cors);
    let data;
    try { data = JSON.parse(raw); } catch { return json({ ok: false, error: 'json' }, 400, cors); }
    if (!data || typeof data !== 'object') return json({ ok: false, error: 'json' }, 400, cors);

    // Поле-пастку бачать і заповнюють лише боти: відповідаємо «успіхом», нічого не надсилаючи.
    if (data.company_site) return json({ ok: true, id: orderId() }, 200, cors);
    if (typeof data.elapsed === 'number' && data.elapsed < MIN_FILL_MS) {
      return json({ ok: false, error: 'too_fast' }, 422, cors);
    }

    const order = clean(data);
    if (order.error) return json({ ok: false, error: 'validation', field: order.error }, 422, cors);

    const id = orderId();
    const message = format(order, id);
    const sent = await Promise.all(list(env.CHAT_ID).map((chat) => send(env.BOT_TOKEN, chat, message)));
    if (!sent.some(Boolean)) return json({ ok: false, error: 'telegram' }, 502, cors);
    return json({ ok: true, id }, 200, cors);
  },
};

/* ---------- замовлення: валідація ---------- */

function clean(d) {
  const name = str(d.name, 60);
  const digits = String(d.phone ?? '').replace(/\D/g, '');
  if (name.length < 2) return { error: 'name' };
  if (digits.length < 9 || digits.length > 15) return { error: 'phone' };

  const items = arr(d.items, 40)
    .map((it) => {
      const unit = it?.unit === 'шт' ? 'шт' : 'кг';
      const pieceG = unit === 'шт' ? num(it?.piece_g, 0, 5000) : 0; // штуками з ціною за кг: вага 1 шт, г
      return {
        title: str(it?.title, 80),
        qty: num(it?.qty, 0, 100),
        unit,
        price: num(it?.price, 0, 100000),
        pieceG,
        kgPrice: pieceG ? num(it?.kg_price, 0, 100000) : 0,
      };
    })
    .filter((it) => it.title && it.qty > 0);
  if (!items.length) return { error: 'items' };

  const extras = arr(d.extras, 20)
    .map((it) => ({ title: str(it?.title, 80), qty: Math.round(num(it?.qty, 0, 50)), price: num(it?.price, 0, 100000) }))
    .filter((it) => it.title && it.qty > 0);

  // спосіб отримання: самовивіз або доставка (старі версії сайту поле не надсилають)
  const mode = d.mode === 'delivery' ? 'delivery' : d.mode === 'pickup' ? 'pickup' : '';
  const address = str(d.address, 200);
  if (mode === 'delivery' && address.length < 5) return { error: 'address' };

  return {
    name,
    phone: phone(String(d.phone), digits),
    items,
    extras,
    mode,
    address: mode === 'delivery' ? address : '',
    deliveryPrice: mode === 'delivery' ? num(d.delivery_price, 0, 10000) : 0,
    vacuum: d.vacuum === true, // вакуумна упаковка — оплачується окремо, ціну називає менеджер
    when: str(d.when, 80) || 'не вказано',
    comment: str(d.comment, 500),
  };
}

const str = (v, max) =>
  String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const arr = (v, max) => (Array.isArray(v) ? v.slice(0, max) : []);
const num = (v, min, max) => {
  const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : 0;
};
function phone(raw, d) {
  if (d.length === 10 && d[0] === '0') return '+38' + d;      // 067 123 45 67
  if (d.length === 12 && d.startsWith('380')) return '+' + d;  // 380671234567
  return (raw.trim().startsWith('+') ? '+' : '') + d;           // іноземні номери як є
}

/* ---------- замовлення: повідомлення ---------- */

function format(o, id) {
  const tag = o.mode === 'delivery' ? ' — 🚚 доставка' : o.mode === 'pickup' ? ' — 🚶 самовивіз' : '';
  const L = [`🔥 <b>Нове замовлення #${id}</b>${tag}`, ''];
  let sum = 0;
  let unpriced = false;
  for (const it of o.items) {
    const q = qty(it.qty, it.unit);
    if (it.pieceG > 0 && it.kgPrice > 0) {
      // штуками, ціна за кг: орієнтовна вага й сума, точну — після зважування
      const line = Math.round((it.qty * it.pieceG * it.kgPrice) / 1000);
      sum += line;
      L.push(`• ${esc(it.title)} — ${q} ≈ ${kgs(it.qty * it.pieceG)} × ${money(it.kgPrice)} = <b>≈ ${money(line)} грн</b>`);
    } else if (it.price > 0) {
      const line = Math.round(it.qty * it.price);
      sum += line;
      L.push(`• ${esc(it.title)} — ${q} × ${money(it.price)} = <b>${money(line)} грн</b>`);
    } else {
      unpriced = true;
      L.push(`• ${esc(it.title)} — ${q}`);
    }
  }
  for (const ex of o.extras) {
    if (ex.price > 0) {
      const line = Math.round(ex.qty * ex.price);
      sum += line;
      L.push(`+ ${esc(ex.title)} — ${ex.qty} шт = ${money(line)} грн`);
    } else {
      unpriced = true;
      L.push(`+ ${esc(ex.title)} — ${ex.qty} шт`);
    }
  }
  if (o.vacuum) L.push('📦 <b>У вакуумній упаковці</b> — оплачується окремо');
  L.push('');
  if (o.mode === 'delivery') L.push(`📍 Адреса: ${esc(o.address)}`);
  const rest = (unpriced ? ' + позиції без ціни' : '') + (o.vacuum ? ' + вакуумна упаковка' : '');
  if (o.deliveryPrice > 0 && sum > 0) {
    L.push(`💰 Орієнтовно: <b>${money(sum + o.deliveryPrice)} грн</b> (замовлення ${money(sum)} + доставка ${money(o.deliveryPrice)})${rest}`);
  } else if (o.deliveryPrice > 0) {
    L.push(`💰 Доставка: ${money(o.deliveryPrice)} грн${rest}`);
  } else if (sum > 0) {
    L.push(`💰 Орієнтовно: <b>${money(sum)} грн</b>${rest}`);
  }
  L.push(`⏰ ${o.mode === 'delivery' ? 'Доставити' : 'Забере'}: <b>${esc(o.when)}</b>`);
  L.push(`👤 ${esc(o.name)}`);
  L.push(`📞 ${esc(o.phone)}`);
  if (o.comment) L.push(`💬 ${esc(o.comment)}`);
  return L.join('\n');
}

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const money = (n) => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0');
const qty = (q, u) => String(+q.toFixed(2)).replace('.', ',') + '\u00a0' + u;
const kgs = (g) => String(+(g / 1000).toFixed(2)).replace('.', ',') + '\u00a0кг';

/* ---------- замовлення: Telegram ---------- */

async function send(token, chatId, html) {
  const call = (body) =>
    fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, link_preview_options: { is_disabled: true }, ...body }),
    });
  try {
    const r = await call({ text: html, parse_mode: 'HTML' });
    if (r.ok) return true;
    console.log('telegram error', chatId, r.status, await r.text().catch(() => ''));
    if (r.status === 400) {
      // розмітка не пройшла — шлемо простим текстом, щоб не загубити замовлення
      const plain = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      return (await call({ text: plain })).ok;
    }
    return false;
  } catch (e) {
    console.log('telegram fetch failed', chatId, String(e));
    return false;
  }
}

/* ---------- адмінка: вхід і збереження content.json у GitHub ---------- */

const SESSION_DAYS = 30;
const MAX_CONTENT = 64 * 1024;                          // межа розміру content.json, байт
const MAX_IMAGE = 1536 * 1024;                          // фото страви після стиснення в адмінці, байт
const LOGIN = { count: 5, windowMs: 15 * 60 * 1000 };   // невдалих входів з однієї IP за 15 хв
const fails = new Map();
const LABELS = {
  business: 'Про заклад', announcement: 'Оголошення', contacts: 'Контакти', hours: 'Графік', services: 'Меню',
  extras: 'Додатки', dish_of_day: 'Страва дня', discount: 'Знижка', delivery: 'Доставка', vacuum: 'Вакуум', order: 'Замовлення',
};

async function admin(request, env, path, cors, originOk) {
  if (!originOk) return json({ ok: false, error: 'origin' }, 403, cors);
  if (!env.ADMIN_PASSWORD || !env.GITHUB_TOKEN) return json({ ok: false, error: 'admin_config' }, 501, cors);
  const ip = request.headers.get('CF-Connecting-IP') || 'local';

  if (path === '/admin/login') {
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, cors);
    if (!loginAllowed(ip)) return json({ ok: false, error: 'rate' }, 429, cors);
    const body = await readJson(request, 4096);
    if (!body || typeof body.password !== 'string' || !(await sameText(body.password, env.ADMIN_PASSWORD))) {
      loginFailed(ip);
      return json({ ok: false, error: 'password' }, 401, cors);
    }
    fails.delete(ip);
    return json({ ok: true, token: await makeToken(env) }, 200, cors);
  }

  const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
  if (!(await checkToken(env, token))) return json({ ok: false, error: 'auth' }, 401, cors);

  // фото страви: тіло запиту — сам файл (JPEG/PNG/WebP); ім'я файлу задає сервер
  if (path === '/admin/image') {
    if (request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, cors);
    if (+(request.headers.get('Content-Length') || 0) > MAX_IMAGE) return json({ ok: false, error: 'size' }, 413, cors);
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.length > MAX_IMAGE) return json({ ok: false, error: 'size' }, 413, cors);
    const ext = imageType(bytes);
    if (!ext || bytes.length < 100) return json({ ok: false, error: 'image' }, 422, cors);
    const rnd = [...crypto.getRandomValues(new Uint8Array(5))].map((x) => x.toString(16).padStart(2, '0')).join('');
    const file = `img/menu/${new Date().toISOString().slice(0, 10)}-${rnd}.${ext}`;
    const put = await ghPut(env, file, toB64(bytes), 'Адмінка: фото для меню');
    if (put.error) return json({ ok: false, error: put.error }, 502, cors);
    return json({ ok: true, path: file }, 200, cors);
  }

  if (path !== '/admin/content') return json({ ok: false, error: 'not_found' }, 404, cors);

  if (request.method === 'GET') {
    const cur = await ghRead(env);
    if (cur.error) return json({ ok: false, error: cur.error }, 502, cors);
    return json({ ok: true, content: cur.content, sha: cur.sha }, 200, cors);
  }
  if (request.method !== 'PUT' && request.method !== 'POST') return json({ ok: false, error: 'method' }, 405, cors);

  const body = await readJson(request, MAX_CONTENT + 4096);
  if (!body || !isObj(body.content)) return json({ ok: false, error: 'json' }, 400, cors);
  const cur = await ghRead(env);
  if (cur.error) return json({ ok: false, error: cur.error }, 502, cors);
  // файл змінили після того, як адмінку відкрили (інший пристрій, GitHub) — не перезаписуємо мовчки
  if (body.sha !== cur.sha) return json({ ok: false, error: 'conflict' }, 409, cors);

  const next = body.content;
  // адресу сервера замовлень з адмінки змінити не можна: інакше замовлення клієнтів можна було б перенаправити
  if (isObj(cur.content.order) && 'endpoint' in cur.content.order) {
    next.order = { ...(isObj(next.order) ? next.order : {}), endpoint: cur.content.order.endpoint };
  }
  const bad = checkContent(next);
  if (bad) return json({ ok: false, error: 'validation', field: bad }, 422, cors);

  const changed = Object.keys({ ...cur.content, ...next })
    .filter((k) => JSON.stringify(cur.content[k]) !== JSON.stringify(next[k]));
  if (!changed.length) return json({ ok: true, sha: cur.sha, unchanged: true }, 200, cors);
  const message = 'Адмінка: ' + changed.map((k) => LABELS[k] || k).join(', ');
  const put = await ghWrite(env, JSON.stringify(next, null, 2) + '\n', cur.sha, message);
  if (put.error) return json({ ok: false, error: put.error }, put.error === 'conflict' ? 409 : 502, cors);
  return json({ ok: true, sha: put.sha }, 200, cors);
}

// мінімум, без якого сайт зламається, плюс загальні межі (глибина, довжина рядків, розмір списків)
function checkContent(c) {
  if (!isObj(c)) return 'content';
  if (JSON.stringify(c).length > MAX_CONTENT) return 'size';
  if (!isObj(c.business) || typeof c.business.name !== 'string' || !c.business.name.trim()) return 'business.name';
  if (!isObj(c.contacts) || !String(c.contacts.phone ?? '').replace(/\D/g, '')) return 'contacts.phone';
  if (!Array.isArray(c.services)) return 'services';
  if (!Array.isArray(c.hours)) return 'hours';
  for (const [i, s] of c.services.entries()) {
    if (!isObj(s) || typeof s.title !== 'string' || !s.title.trim()) return `services.${i}.title`;
    // штучна страва з ціною за кг: вага 1 шт у грамах
    if (s.piece_g !== undefined && !(typeof s.piece_g === 'number' && s.piece_g > 0 && s.piece_g <= 5000)) return `services.${i}.piece_g`;
    // фото — лише свій файл з img/ або https-адреса
    if (s.img !== undefined && s.img !== '' && !(typeof s.img === 'string' && s.img.length <= 300 &&
      (/^img\/[\w\-/]+\.(jpe?g|png|webp)$/i.test(s.img) || /^https:\/\/[^\s"'<>]+$/i.test(s.img)))) return `services.${i}.img`;
  }
  const ok = (v, depth) => {
    if (depth > 5) return false;
    if (typeof v === 'string') return v.length <= 2000;
    if (Array.isArray(v)) return v.length <= 300 && v.every((x) => ok(x, depth + 1));
    if (isObj(v)) return Object.keys(v).length <= 60 && Object.values(v).every((x) => ok(x, depth + 1));
    return v === null || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v));
  };
  return ok(c, 0) ? '' : 'limits';
}

function loginAllowed(ip) {
  const now = Date.now();
  const recent = (fails.get(ip) || []).filter((t) => now - t < LOGIN.windowMs);
  fails.set(ip, recent);
  if (fails.size > 2000) fails.clear();
  return recent.length < LOGIN.count;
}
function loginFailed(ip) {
  const recent = fails.get(ip) || [];
  recent.push(Date.now());
  fails.set(ip, recent);
}

const te = new TextEncoder();
// ключ підпису виводиться з пароля: змінили пароль — усі старі сесії недійсні
async function hmacKey(env) {
  const raw = await crypto.subtle.digest('SHA-256', te.encode('bbq-admin-v1:' + env.ADMIN_PASSWORD));
  return crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
async function makeToken(env) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), te.encode('v1.' + exp));
  return `v1.${exp}.${b64url(new Uint8Array(sig))}`;
}
async function checkToken(env, t) {
  const m = /^v1\.(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(t || '');
  if (!m || +m[1] < Date.now() / 1000) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(env), unb64url(m[2]), te.encode('v1.' + m[1]));
  } catch {
    return false;
  }
}
// порівняння пароля за сталий час (через хеші однакової довжини)
async function sameText(a, b) {
  const [x, y] = await Promise.all([a, b].map((s) => crypto.subtle.digest('SHA-256', te.encode(s))));
  const p = new Uint8Array(x);
  const q = new Uint8Array(y);
  let diff = 0;
  for (let i = 0; i < p.length; i++) diff |= p[i] ^ q[i];
  return diff === 0;
}

const GH = 'https://api.github.com';
const ghRepo = (env) => env.GITHUB_REPO || 'webrenamax-lgtm/bbq-renamax';
const ghBranch = (env) => env.GITHUB_BRANCH || 'main';
const ghFile = (env, path = 'content.json') => `${GH}/repos/${ghRepo(env)}/contents/${path}`;
const ghHeaders = (env) => ({
  Authorization: `Bearer ${env.GITHUB_TOKEN}`,
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'bbq-renamax-admin',
});

async function ghRead(env) {
  try {
    const r = await fetch(`${ghFile(env)}?ref=${encodeURIComponent(ghBranch(env))}`, { headers: ghHeaders(env) });
    if ([401, 403, 404].includes(r.status)) {
      console.log('github read denied', r.status, await r.text().catch(() => ''));
      return { error: 'github_auth' };
    }
    if (!r.ok) {
      console.log('github read', r.status, await r.text().catch(() => ''));
      return { error: 'github' };
    }
    const j = await r.json();
    return { content: JSON.parse(fromB64(j.content)), sha: j.sha };
  } catch (e) {
    console.log('github read failed', String(e));
    return { error: 'github' };
  }
}

const ghWrite = (env, body, sha, message) => ghPut(env, 'content.json', toB64(body), message, sha);

// створити або оновити файл у репозиторії (sha — лише для оновлення існуючого)
async function ghPut(env, path, b64, message, sha) {
  try {
    const r = await fetch(ghFile(env, path), {
      method: 'PUT',
      headers: { ...ghHeaders(env), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: b64, branch: ghBranch(env), ...(sha ? { sha } : {}) }),
    });
    if (r.status === 409) return { error: 'conflict' };
    if ([401, 403, 404].includes(r.status)) {
      console.log('github write denied', r.status, await r.text().catch(() => ''));
      return { error: 'github_auth' };
    }
    if (!r.ok) {
      console.log('github write', r.status, await r.text().catch(() => ''));
      return { error: 'github' };
    }
    const j = await r.json();
    return { sha: j.content && j.content.sha };
  } catch (e) {
    console.log('github write failed', String(e));
    return { error: 'github' };
  }
}

// JPEG / PNG / WebP за першими байтами файлу
function imageType(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'png';
  if (String.fromCharCode(...b.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...b.subarray(8, 12)) === 'WEBP') return 'webp';
  return '';
}

// base64 для UTF-8 тексту (кирилиця) або байтів — шматками, щоб не впертися в ліміт аргументів
function toB64(s) {
  const bytes = typeof s === 'string' ? te.encode(s) : s;
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
const fromB64 = (b) => new TextDecoder().decode(Uint8Array.from(atob(String(b).replace(/\s/g, '')), (c) => c.charCodeAt(0)));
const b64url = (u8) => btoa(String.fromCharCode(...u8)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));

async function readJson(request, max) {
  const raw = await request.text();
  if (raw.length > max) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

/* ---------- службове ---------- */

async function allow(ip, env) {
  if (env.ORDER_LIMITER?.limit) {
    try { return (await env.ORDER_LIMITER.limit({ key: ip })).success; } catch { /* нижче — запасний ліміт */ }
  }
  const now = Date.now();
  const recent = (hits.get(ip) || []).filter((t) => now - t < RATE.windowMs);
  const ok = recent.length < RATE.count;
  if (ok) recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 2000) hits.clear();
  return ok;
}

function orderId() {
  const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  return [...crypto.getRandomValues(new Uint8Array(4))].map((x) => abc[x % abc.length]).join('');
}

const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);
const json = (obj, status, headers) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json; charset=utf-8', ...headers } });
const text = (body, status, headers) =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
