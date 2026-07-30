/**
 * Склад уценки — API на Hono (Cloudflare Workers + D1).
 *
 * Что здесь есть:
 *   /api/sellers              — регистрация продавца из Telegram-бота
 *   /api/listings             — публичный каталог для сайта и Mini App
 *   /api/payments/*           — платное размещение (ЮKassa, СБП) и буст
 *   /feed/avito/:token.xml    — персональный фид для Авито Автозагрузки
 *   /img/:file_id             — прокси фото из Telegram (чтобы сайт их показывал)
 *
 * Сделка и доставка вне платформы: мы продаём только размещение лота.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';

type Env = {
  DB: D1Database;
  PUBLIC_API_URL: string;
  SITE_URL: string;
  PRICE_PUBLISH: string;
  PRICE_BOOST: string;
  PUBLISH_HOURS: string;
  BOOST_HOURS: string;
  BOT_TOKEN?: string;
  YOOKASSA_SHOP_ID?: string;
  YOOKASSA_SECRET_KEY?: string;
  ADMIN_TOKEN?: string;
};

type SellerRow = {
  id: number;
  tg_id: number;
  tg_username: string | null;
  name: string | null;
  city: string | null;
  phone: string | null;
  feed_token: string;
};

type ListingRow = {
  id: number;
  seller_id: number;
  title: string;
  description: string;
  category: string;
  condition: string;
  price: number;
  old_price: number | null;
  quantity: number;
  city: string | null;
  photos: string;
  is_paid: number;
  is_active: number;
  boost_until: string | null;
  published_at: string | null;
  expires_at: string | null;
  views: number;
  contacts: number;
  created_at: string;
  tg_username?: string | null;
  seller_name?: string | null;
  seller_tg_id?: number;
};

const CONDITIONS = ['излишки', 'невыкуп', 'брак', 'уценка', 'пожар'];
const PAYMENT_KINDS = ['publish', 'boost'];

const app = new Hono<{ Bindings: Env }>();

app.use('/api/*', cors({ origin: '*', allowMethods: ['GET', 'POST', 'OPTIONS'] }));
app.use('/img/*', cors({ origin: '*' }));

/* ------------------------------- утилиты -------------------------------- */

const nowSql = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

function hoursFromNow(hours: number): string {
  const t = Date.now() + hours * 3600 * 1000;
  return new Date(t).toISOString().slice(0, 19).replace('T', ' ');
}

function randomToken(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
}

function toInt(value: unknown, fallback: number | null = null): number | null {
  const n = typeof value === 'string' ? parseInt(value, 10) : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function parsePhotos(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((p) => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

function xmlEscape(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** Публичный вид лота: фото превращаются в абсолютные URL. */
function publicListing(row: ListingRow, env: Env) {
  const base = (env.PUBLIC_API_URL || '').replace(/\/+$/, '');
  const photos = parsePhotos(row.photos);
  const boosted = !!row.boost_until && row.boost_until > nowSql();
  const discount =
    row.old_price && row.old_price > row.price
      ? Math.round((1 - row.price / row.old_price) * 100)
      : null;

  return {
    id: row.id,
    title: row.title,
    description: row.description,
    category: row.category,
    condition: row.condition,
    price: row.price,
    old_price: row.old_price,
    discount,
    quantity: row.quantity,
    city: row.city,
    photos: photos.map((fileId) => `${base}/img/${encodeURIComponent(fileId)}`),
    views: row.views,
    boosted,
    published_at: row.published_at,
    expires_at: row.expires_at,
    seller: {
      name: row.seller_name ?? null,
      username: row.tg_username ?? null,
      tg_url: row.tg_username ? `https://t.me/${row.tg_username}` : null,
    },
  };
}

async function getSellerByTgId(env: Env, tgId: number): Promise<SellerRow | null> {
  return await env.DB.prepare('SELECT * FROM sellers WHERE tg_id = ?')
    .bind(tgId)
    .first<SellerRow>();
}

/* ------------------------------- здоровье ------------------------------- */

app.get('/', (c) =>
  c.json({
    service: 'wb-outlet-api',
    site: c.env.SITE_URL,
    docs: 'https://github.com/solaris37rus/cleaner2',
  }),
);

app.get('/api/health', async (c) => {
  const row = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM listings').first<{ n: number }>();
  return c.json({
    ok: true,
    listings: row?.n ?? 0,
    payments_live: Boolean(c.env.YOOKASSA_SHOP_ID && c.env.YOOKASSA_SECRET_KEY),
    photos_live: Boolean(c.env.BOT_TOKEN),
  });
});

app.get('/api/config', (c) =>
  c.json({
    price_publish: toInt(c.env.PRICE_PUBLISH, 249),
    price_boost: toInt(c.env.PRICE_BOOST, 149),
    publish_hours: toInt(c.env.PUBLISH_HOURS, 48),
    site_url: c.env.SITE_URL,
    conditions: CONDITIONS,
  }),
);

/* ------------------------------- продавцы ------------------------------- */

/** Регистрация/обновление продавца. Бот вызывает это на /start. */
app.post('/api/sellers', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const tgId = toInt(body.tg_id);
  if (!tgId) return c.json({ error: 'tg_id обязателен' }, 400);

  const existing = await getSellerByTgId(c.env, tgId);
  if (existing) {
    await c.env.DB.prepare(
      `UPDATE sellers
          SET tg_username = COALESCE(?, tg_username),
              name        = COALESCE(?, name),
              city        = COALESCE(?, city),
              phone       = COALESCE(?, phone),
              updated_at  = datetime('now')
        WHERE id = ?`,
    )
      .bind(body.tg_username ?? null, body.name ?? null, body.city ?? null, body.phone ?? null, existing.id)
      .run();
  } else {
    await c.env.DB.prepare(
      `INSERT INTO sellers (tg_id, tg_username, name, city, phone, feed_token)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(tgId, body.tg_username ?? null, body.name ?? null, body.city ?? null, body.phone ?? null, randomToken())
      .run();
  }

  const seller = await getSellerByTgId(c.env, tgId);
  if (!seller) return c.json({ error: 'не удалось сохранить продавца' }, 500);
  const base = (c.env.PUBLIC_API_URL || '').replace(/\/+$/, '');
  return c.json({
    ...seller,
    avito_feed_url: `${base}/feed/avito/${seller.feed_token}.xml`,
  });
});

app.get('/api/sellers/:tg_id', async (c) => {
  const tgId = toInt(c.req.param('tg_id'));
  if (!tgId) return c.json({ error: 'некорректный tg_id' }, 400);
  const seller = await getSellerByTgId(c.env, tgId);
  if (!seller) return c.json({ error: 'продавец не найден' }, 404);
  const base = (c.env.PUBLIC_API_URL || '').replace(/\/+$/, '');
  return c.json({ ...seller, avito_feed_url: `${base}/feed/avito/${seller.feed_token}.xml` });
});

/** Лоты продавца — все, включая неоплаченные и просроченные. */
app.get('/api/sellers/:tg_id/listings', async (c) => {
  const tgId = toInt(c.req.param('tg_id'));
  if (!tgId) return c.json({ error: 'некорректный tg_id' }, 400);
  const seller = await getSellerByTgId(c.env, tgId);
  if (!seller) return c.json({ error: 'продавец не найден' }, 404);

  const { results } = await c.env.DB.prepare(
    `SELECT l.*, s.tg_username, s.name AS seller_name, s.tg_id AS seller_tg_id
       FROM listings l JOIN sellers s ON s.id = l.seller_id
      WHERE l.seller_id = ?
      ORDER BY l.id DESC LIMIT 50`,
  )
    .bind(seller.id)
    .all<ListingRow>();

  const now = nowSql();
  return c.json({
    items: (results ?? []).map((row) => ({
      ...publicListing(row, c.env),
      is_paid: !!row.is_paid,
      is_active: !!row.is_active,
      expired: !!row.expires_at && row.expires_at <= now,
    })),
  });
});

/* --------------------------------- лоты --------------------------------- */

/** Создание лота (черновик: is_paid=0, is_active=0 — публикуется после оплаты). */
app.post('/api/listings', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const tgId = toInt(body.tg_id);
  const title = String(body.title ?? '').trim();
  const price = toInt(body.price);

  if (!tgId) return c.json({ error: 'tg_id обязателен' }, 400);
  if (title.length < 3) return c.json({ error: 'нужно название лота' }, 400);
  if (price === null || price <= 0) return c.json({ error: 'нужна цена больше нуля' }, 400);

  const seller = await getSellerByTgId(c.env, tgId);
  if (!seller) return c.json({ error: 'сначала зарегистрируйте продавца' }, 404);

  const condition = CONDITIONS.includes(String(body.condition)) ? String(body.condition) : 'излишки';
  const photos = Array.isArray(body.photos) ? body.photos.filter((p: unknown) => typeof p === 'string').slice(0, 8) : [];
  const oldPrice = toInt(body.old_price);

  const res = await c.env.DB.prepare(
    `INSERT INTO listings
       (seller_id, title, description, category, condition, price, old_price,
        quantity, city, photos)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      seller.id,
      title.slice(0, 120),
      String(body.description ?? '').slice(0, 3000),
      String(body.category ?? 'Прочее').slice(0, 60),
      condition,
      price,
      oldPrice && oldPrice > price ? oldPrice : null,
      toInt(body.quantity, 1) ?? 1,
      body.city ? String(body.city).slice(0, 60) : seller.city,
      JSON.stringify(photos),
    )
    .run();

  const id = Number(res.meta.last_row_id);
  return c.json({ id, price_publish: toInt(c.env.PRICE_PUBLISH, 249) }, 201);
});

/** Публичный каталог: только оплаченные, активные и не просроченные лоты. */
app.get('/api/listings', async (c) => {
  const q = (c.req.query('q') ?? '').trim();
  const city = (c.req.query('city') ?? '').trim();
  const category = (c.req.query('category') ?? '').trim();
  const condition = (c.req.query('condition') ?? '').trim();
  const sort = c.req.query('sort') ?? 'new';
  const limit = Math.min(Math.max(toInt(c.req.query('limit'), 24) ?? 24, 1), 60);
  const page = Math.max(toInt(c.req.query('page'), 1) ?? 1, 1);

  const where: string[] = ['l.is_active = 1', 'l.is_paid = 1', "(l.expires_at IS NULL OR l.expires_at > datetime('now'))"];
  const binds: unknown[] = [];

  if (q) {
    where.push('(l.title LIKE ? OR l.description LIKE ?)');
    binds.push(`%${q}%`, `%${q}%`);
  }
  if (city) {
    where.push('l.city = ?');
    binds.push(city);
  }
  if (category) {
    where.push('l.category = ?');
    binds.push(category);
  }
  if (condition) {
    where.push('l.condition = ?');
    binds.push(condition);
  }

  const order =
    sort === 'cheap'
      ? 'l.price ASC'
      : sort === 'expensive'
        ? 'l.price DESC'
        : sort === 'discount'
          ? 'CASE WHEN l.old_price IS NULL THEN 0 ELSE (l.old_price - l.price) * 100 / l.old_price END DESC'
          : 'l.published_at DESC';

  const whereSql = where.join(' AND ');
  const total = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM listings l WHERE ${whereSql}`)
    .bind(...binds)
    .first<{ n: number }>();

  const { results } = await c.env.DB.prepare(
    `SELECT l.*, s.tg_username, s.name AS seller_name, s.tg_id AS seller_tg_id
       FROM listings l JOIN sellers s ON s.id = l.seller_id
      WHERE ${whereSql}
      ORDER BY (CASE WHEN l.boost_until > datetime('now') THEN 1 ELSE 0 END) DESC, ${order}
      LIMIT ? OFFSET ?`,
  )
    .bind(...binds, limit, (page - 1) * limit)
    .all<ListingRow>();

  return c.json({
    total: total?.n ?? 0,
    page,
    limit,
    items: (results ?? []).map((row) => publicListing(row, c.env)),
  });
});

/** Фильтры для сайта: какие города и категории реально есть в каталоге. */
app.get('/api/facets', async (c) => {
  const live = "l.is_active = 1 AND l.is_paid = 1 AND (l.expires_at IS NULL OR l.expires_at > datetime('now'))";
  const cities = await c.env.DB.prepare(
    `SELECT l.city AS value, COUNT(*) AS n FROM listings l
      WHERE ${live} AND l.city IS NOT NULL AND l.city <> ''
      GROUP BY l.city ORDER BY n DESC LIMIT 40`,
  ).all<{ value: string; n: number }>();
  const categories = await c.env.DB.prepare(
    `SELECT l.category AS value, COUNT(*) AS n FROM listings l
      WHERE ${live} GROUP BY l.category ORDER BY n DESC LIMIT 40`,
  ).all<{ value: string; n: number }>();

  return c.json({ cities: cities.results ?? [], categories: categories.results ?? [] });
});

app.get('/api/listings/:id', async (c) => {
  const id = toInt(c.req.param('id'));
  if (!id) return c.json({ error: 'некорректный id' }, 400);

  const row = await c.env.DB.prepare(
    `SELECT l.*, s.tg_username, s.name AS seller_name, s.tg_id AS seller_tg_id
       FROM listings l JOIN sellers s ON s.id = l.seller_id
      WHERE l.id = ?`,
  )
    .bind(id)
    .first<ListingRow>();

  if (!row) return c.json({ error: 'лот не найден' }, 404);
  if (!row.is_active || !row.is_paid) return c.json({ error: 'лот не опубликован' }, 404);

  await c.env.DB.prepare('UPDATE listings SET views = views + 1 WHERE id = ?').bind(id).run();
  return c.json(publicListing({ ...row, views: row.views + 1 }, c.env));
});

/** Отметка «показали контакт» — метрика для питча продавцам. */
app.post('/api/listings/:id/contact', async (c) => {
  const id = toInt(c.req.param('id'));
  if (!id) return c.json({ error: 'некорректный id' }, 400);
  await c.env.DB.prepare('UPDATE listings SET contacts = contacts + 1 WHERE id = ?').bind(id).run();
  return c.json({ ok: true });
});

/** Снять лот с публикации (продавец продал товар). */
app.post('/api/listings/:id/deactivate', async (c) => {
  const id = toInt(c.req.param('id'));
  const body = await c.req.json().catch(() => ({}));
  const tgId = toInt(body.tg_id);
  if (!id || !tgId) return c.json({ error: 'нужны id лота и tg_id' }, 400);

  const seller = await getSellerByTgId(c.env, tgId);
  if (!seller) return c.json({ error: 'продавец не найден' }, 404);

  const res = await c.env.DB.prepare(
    `UPDATE listings SET is_active = 0, updated_at = datetime('now')
      WHERE id = ? AND seller_id = ?`,
  )
    .bind(id, seller.id)
    .run();

  if (!res.meta.changes) return c.json({ error: 'лот не найден у этого продавца' }, 404);
  return c.json({ ok: true });
});

/* -------------------------------- оплата -------------------------------- */

async function createYookassaPayment(
  env: Env,
  amount: number,
  description: string,
  returnUrl: string,
  idempotenceKey: string,
): Promise<{ id: string; confirmation_url: string | null; status: string }> {
  const auth = btoa(`${env.YOOKASSA_SHOP_ID}:${env.YOOKASSA_SECRET_KEY}`);
  const resp = await fetch('https://api.yookassa.ru/v3/payments', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Idempotence-Key': idempotenceKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: { value: amount.toFixed(2), currency: 'RUB' },
      capture: true,
      confirmation: { type: 'redirect', return_url: returnUrl },
      description,
    }),
  });

  const data = (await resp.json()) as {
    id?: string;
    status?: string;
    confirmation?: { confirmation_url?: string };
    description?: string;
  };
  if (!resp.ok || !data.id) {
    throw new Error(`ЮKassa: ${resp.status} ${JSON.stringify(data).slice(0, 300)}`);
  }
  return {
    id: data.id,
    confirmation_url: data.confirmation?.confirmation_url ?? null,
    status: data.status ?? 'pending',
  };
}

/**
 * Запрос оплаты размещения (249₽) или буста (149₽).
 * Без секретов ЮKassa возвращает заглушку — бот и сайт при этом работают.
 */
app.post('/api/payments/request-payment', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const listingId = toInt(body.listing_id);
  const tgId = toInt(body.tg_id);
  const kind = PAYMENT_KINDS.includes(String(body.kind)) ? String(body.kind) : 'publish';
  if (!listingId || !tgId) return c.json({ error: 'нужны listing_id и tg_id' }, 400);

  const seller = await getSellerByTgId(c.env, tgId);
  if (!seller) return c.json({ error: 'продавец не найден' }, 404);

  const listing = await c.env.DB.prepare('SELECT * FROM listings WHERE id = ? AND seller_id = ?')
    .bind(listingId, seller.id)
    .first<ListingRow>();
  if (!listing) return c.json({ error: 'лот не найден у этого продавца' }, 404);

  const amount =
    kind === 'boost' ? (toInt(c.env.PRICE_BOOST, 149) ?? 149) : (toInt(c.env.PRICE_PUBLISH, 249) ?? 249);
  const description =
    kind === 'boost' ? `Буст лота №${listingId} в топ каталога` : `Размещение лота №${listingId} на 48 часов`;

  const res = await c.env.DB.prepare(
    `INSERT INTO payments (listing_id, seller_id, kind, amount, status)
     VALUES (?, ?, ?, ?, 'pending')`,
  )
    .bind(listingId, seller.id, kind, amount)
    .run();
  const paymentId = Number(res.meta.last_row_id);

  const live = Boolean(c.env.YOOKASSA_SHOP_ID && c.env.YOOKASSA_SECRET_KEY);
  if (!live) {
    // Режим разработки: платёж не проводится, ссылка ведёт на сайт-заглушку.
    const stubUrl = `${(c.env.SITE_URL || '').replace(/\/+$/, '')}/?payment=stub&payment_id=${paymentId}`;
    await c.env.DB.prepare("UPDATE payments SET status = 'stub', confirmation_url = ? WHERE id = ?")
      .bind(stubUrl, paymentId)
      .run();
    return c.json({
      payment_id: paymentId,
      amount,
      kind,
      status: 'stub',
      live: false,
      confirmation_url: stubUrl,
      note: 'ЮKassa не подключена: это тестовая ссылка, деньги не списываются.',
    });
  }

  try {
    const yk = await createYookassaPayment(
      c.env,
      amount,
      description,
      `${(c.env.SITE_URL || '').replace(/\/+$/, '')}/?payment=done&listing=${listingId}`,
      `outlet-${paymentId}-${randomToken(6)}`,
    );
    await c.env.DB.prepare(
      'UPDATE payments SET provider_payment_id = ?, confirmation_url = ?, status = ? WHERE id = ?',
    )
      .bind(yk.id, yk.confirmation_url, yk.status, paymentId)
      .run();
    return c.json({
      payment_id: paymentId,
      amount,
      kind,
      status: yk.status,
      live: true,
      confirmation_url: yk.confirmation_url,
    });
  } catch (err) {
    await c.env.DB.prepare("UPDATE payments SET status = 'canceled' WHERE id = ?").bind(paymentId).run();
    return c.json({ error: String(err) }, 502);
  }
});

/** Применить успешный платёж: опубликовать лот на 48ч или поднять в топ. */
async function applyPayment(env: Env, payment: { id: number; listing_id: number; kind: string; status: string }) {
  if (payment.status === 'succeeded') return;
  const hours =
    payment.kind === 'boost' ? (toInt(env.BOOST_HOURS, 48) ?? 48) : (toInt(env.PUBLISH_HOURS, 48) ?? 48);

  if (payment.kind === 'boost') {
    await env.DB.prepare(
      `UPDATE listings SET boost_until = ?, updated_at = datetime('now') WHERE id = ?`,
    )
      .bind(hoursFromNow(hours), payment.listing_id)
      .run();
  } else {
    await env.DB.prepare(
      `UPDATE listings
          SET is_paid = 1, is_active = 1,
              published_at = COALESCE(published_at, datetime('now')),
              expires_at = ?, updated_at = datetime('now')
        WHERE id = ?`,
    )
      .bind(hoursFromNow(hours), payment.listing_id)
      .run();
  }

  await env.DB.prepare("UPDATE payments SET status = 'succeeded', paid_at = datetime('now') WHERE id = ?")
    .bind(payment.id)
    .run();
}

/** Бот опрашивает эту ручку по кнопке «Проверить оплату». */
app.get('/api/payments/:id/status', async (c) => {
  const id = toInt(c.req.param('id'));
  if (!id) return c.json({ error: 'некорректный id' }, 400);

  const payment = await c.env.DB.prepare('SELECT * FROM payments WHERE id = ?')
    .bind(id)
    .first<{
      id: number;
      listing_id: number;
      kind: string;
      status: string;
      amount: number;
      provider_payment_id: string | null;
    }>();
  if (!payment) return c.json({ error: 'платёж не найден' }, 404);

  // Живой режим: спрашиваем ЮKassa напрямую, вебхук может опоздать.
  if (
    payment.provider_payment_id &&
    payment.status !== 'succeeded' &&
    c.env.YOOKASSA_SHOP_ID &&
    c.env.YOOKASSA_SECRET_KEY
  ) {
    const auth = btoa(`${c.env.YOOKASSA_SHOP_ID}:${c.env.YOOKASSA_SECRET_KEY}`);
    const resp = await fetch(`https://api.yookassa.ru/v3/payments/${payment.provider_payment_id}`, {
      headers: { Authorization: `Basic ${auth}` },
    });
    if (resp.ok) {
      const data = (await resp.json()) as { status?: string; paid?: boolean };
      if (data.paid || data.status === 'succeeded') {
        await applyPayment(c.env, payment);
        payment.status = 'succeeded';
      } else if (data.status === 'canceled') {
        await c.env.DB.prepare("UPDATE payments SET status = 'canceled' WHERE id = ?").bind(payment.id).run();
        payment.status = 'canceled';
      }
    }
  }

  const listing = await c.env.DB.prepare('SELECT is_active, is_paid, expires_at FROM listings WHERE id = ?')
    .bind(payment.listing_id)
    .first<{ is_active: number; is_paid: number; expires_at: string | null }>();

  return c.json({
    payment_id: payment.id,
    kind: payment.kind,
    amount: payment.amount,
    status: payment.status,
    paid: payment.status === 'succeeded',
    listing: listing
      ? { id: payment.listing_id, is_active: !!listing.is_active, is_paid: !!listing.is_paid, expires_at: listing.expires_at }
      : null,
  });
});

/** Вебхук ЮKassa: payment.succeeded / payment.canceled. */
app.post('/api/payments/yookassa/webhook', async (c) => {
  const body = await c.req.json().catch(() => null) as
    | { event?: string; object?: { id?: string; status?: string } }
    | null;
  const providerId = body?.object?.id;
  if (!providerId) return c.json({ ok: true });

  const payment = await c.env.DB.prepare('SELECT * FROM payments WHERE provider_payment_id = ?')
    .bind(providerId)
    .first<{ id: number; listing_id: number; kind: string; status: string }>();
  if (!payment) return c.json({ ok: true });

  if (body?.event === 'payment.succeeded' || body?.object?.status === 'succeeded') {
    await applyPayment(c.env, payment);
  } else if (body?.event === 'payment.canceled') {
    await c.env.DB.prepare("UPDATE payments SET status = 'canceled' WHERE id = ?").bind(payment.id).run();
  }
  return c.json({ ok: true });
});

/* ---------------------- служебные ручки (для первых лотов) -------------- */

/**
 * Ручная активация лота без оплаты — для первых 15-20 продавцов.
 * Требует секрет ADMIN_TOKEN в заголовке X-Admin-Token.
 */
app.post('/api/admin/listings/:id/activate', async (c) => {
  if (!c.env.ADMIN_TOKEN || c.req.header('X-Admin-Token') !== c.env.ADMIN_TOKEN) {
    return c.json({ error: 'нет доступа' }, 403);
  }
  const id = toInt(c.req.param('id'));
  if (!id) return c.json({ error: 'некорректный id' }, 400);
  const hours = toInt(c.req.query('hours'), toInt(c.env.PUBLISH_HOURS, 48) ?? 48) ?? 48;

  const res = await c.env.DB.prepare(
    `UPDATE listings
        SET is_paid = 1, is_active = 1,
            published_at = COALESCE(published_at, datetime('now')),
            expires_at = ?, updated_at = datetime('now')
      WHERE id = ?`,
  )
    .bind(hoursFromNow(hours), id)
    .run();

  if (!res.meta.changes) return c.json({ error: 'лот не найден' }, 404);
  return c.json({ ok: true, id, expires_at: hoursFromNow(hours) });
});

/* ------------------------------ фото лотов ------------------------------ */

/**
 * Фото приходят из Telegram в виде file_id. Отдаём их через воркер,
 * чтобы не хранить файлы и не платить за хранилище.
 */
app.get('/img/:file_id', async (c) => {
  const fileId = c.req.param('file_id');
  if (!c.env.BOT_TOKEN) return c.text('BOT_TOKEN не задан в воркере', 503);

  const cache = caches.default;
  const cached = await cache.match(c.req.raw);
  if (cached) return cached;

  const metaResp = await fetch(
    `https://api.telegram.org/bot${c.env.BOT_TOKEN}/getFile?file_id=${encodeURIComponent(fileId)}`,
  );
  const meta = (await metaResp.json()) as { ok?: boolean; result?: { file_path?: string } };
  if (!meta.ok || !meta.result?.file_path) return c.text('фото не найдено', 404);

  const fileResp = await fetch(
    `https://api.telegram.org/file/bot${c.env.BOT_TOKEN}/${meta.result.file_path}`,
  );
  if (!fileResp.ok) return c.text('фото недоступно', 502);

  const resp = new Response(fileResp.body, {
    headers: {
      'Content-Type': fileResp.headers.get('Content-Type') ?? 'image/jpeg',
      'Cache-Control': 'public, max-age=86400',
      'Access-Control-Allow-Origin': '*',
    },
  });
  c.executionCtx.waitUntil(cache.put(c.req.raw, resp.clone()));
  return resp;
});

/* ------------------------------- Авито-фид ------------------------------ */

/**
 * Персональный XML для Авито (Настройки → Автозагрузка объявлений).
 * Продавец вставляет ссылку один раз — новые оплаченные лоты появляются сами.
 */
app.get('/feed/avito/:token', async (c) => {
  const token = c.req.param('token').replace(/\.xml$/i, '');
  const seller = await c.env.DB.prepare('SELECT * FROM sellers WHERE feed_token = ?')
    .bind(token)
    .first<SellerRow>();
  if (!seller) return c.text('фид не найден', 404);

  const { results } = await c.env.DB.prepare(
    `SELECT l.*, s.tg_username, s.name AS seller_name, s.tg_id AS seller_tg_id
       FROM listings l JOIN sellers s ON s.id = l.seller_id
      WHERE l.seller_id = ? AND l.is_active = 1 AND l.is_paid = 1
        AND (l.expires_at IS NULL OR l.expires_at > datetime('now'))
      ORDER BY l.id DESC LIMIT 200`,
  )
    .bind(seller.id)
    .all<ListingRow>();

  const site = (c.env.SITE_URL || '').replace(/\/+$/, '');
  const ads = (results ?? [])
    .map((row) => {
      const item = publicListing(row, c.env);
      const images = item.photos.map((url) => `      <Image url="${xmlEscape(url)}"/>`).join('\n');
      const description = [
        item.description,
        '',
        `Состояние: ${item.condition}. В наличии: ${item.quantity} шт.`,
        `Лот на площадке «Склад уценки»: ${site}/?listing=${item.id}`,
      ].join('\n');

      return `  <Ad>
    <Id>${item.id}</Id>
    <DateBegin>${xmlEscape(item.published_at ?? row.created_at)}</DateBegin>
    <AdStatus>Free</AdStatus>
    <Category>${xmlEscape(item.category)}</Category>
    <Title>${xmlEscape(item.title)}</Title>
    <Description><![CDATA[${description}]]></Description>
    <Price>${item.price}</Price>
    <Address>${xmlEscape(item.city ?? seller.city ?? '')}</Address>
${seller.phone ? `    <ContactPhone>${xmlEscape(seller.phone)}</ContactPhone>\n` : ''}    <Images>
${images}
    </Images>
  </Ad>`;
    })
    .join('\n');

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<Ads formatVersion="3" target="Avito.ru">
${ads}
</Ads>`;

  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=300' },
  });
});

export default app;
