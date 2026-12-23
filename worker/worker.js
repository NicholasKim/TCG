// Cloudflare Worker: 시세 페이지(../docs 의 정적 파일)와 가격 조회 API 를 한 주소에서 제공한다.
//
//   GET /                    -> 시세 페이지 (wrangler.toml 의 [assets] 가 docs/ 를 그대로 서빙)
//   GET /api/price?id=91103  -> 스니덩 카드 한 장의 현재 최저 판매가 (원화)
//
// 공개 상품 페이지(/en/trading-cards/{id})만 읽는다. robots.txt 가 금지하는 /en/v1/* 는 쓰지 않는다.
// 숫자 id 만 받아 고정된 주소로만 요청하므로 범용 프록시로 쓸 수 없다.

// 다른 주소의 페이지에서 API 를 부를 수 있게 허용할 곳. 같은 주소에서 열린 페이지는 항상 허용된다.
const ALLOWED_ORIGINS = ['https://nicholaskim.github.io'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const PAGE_URL = 'https://snkrdunk.com/en/trading-cards/';
const FX_URL = 'https://open.er-api.com/v6/latest/';
const USER_AGENT = 'Mozilla/5.0 (compatible; tcg-price-tracker/1.0)';
const PRICE_TTL = 60; // 같은 카드는 60초 동안 스니덩에 다시 요청하지 않는다
const FX_TTL = 6 * 60 * 60;
const SSR_RE = /<script id="__product-detail__SSR_DATA__"[^>]*>([\s\S]*?)<\/script>/;

export default {
  async fetch(request, env, ctx) {
    const origin = request.headers.get('Origin') || '';
    const cors = ALLOWED_ORIGINS.includes(origin) || LOCAL_ORIGIN.test(origin)
      ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' }
      : {};
    const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {
      status,
      headers: { 'Content-Type': 'application/json; charset=utf-8', ...cors, ...extra },
    });

    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (request.method !== 'GET') return json({ error: 'GET 만 지원합니다' }, 405);

    const url = new URL(request.url);
    if (url.pathname !== '/api/price') return json({ error: '없는 주소입니다' }, 404);
    const id = url.searchParams.get('id') || '';
    if (!/^\d{1,10}$/.test(id)) return json({ error: 'id 는 숫자여야 합니다' }, 400);

    try {
      const card = await cached(`price/${id}`, PRICE_TTL, ctx, () => fetchCard(id, ctx));
      return json(card, 200, { 'Cache-Control': `public, max-age=${PRICE_TTL}` });
    } catch (e) {
      return json({ error: String(e.message || e) }, e.status || 502);
    }
  },
};

// Cloudflare 캐시에 JSON 값을 ttl 초 동안 보관한다.
async function cached(key, ttl, ctx, produce) {
  const cache = caches.default;
  const cacheKey = new Request(`https://cache.internal/${key}`);
  const hit = await cache.match(cacheKey);
  if (hit) return hit.json();
  const value = await produce();
  ctx.waitUntil(cache.put(cacheKey, new Response(JSON.stringify(value), {
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `public, max-age=${ttl}` },
  })));
  return value;
}

async function fetchCard(id, ctx) {
  const res = await fetch(PAGE_URL + id, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 404) throw Object.assign(new Error('스니덩에 없는 카드입니다'), { status: 404 });
  if (!res.ok) throw new Error(`스니덩 응답 오류 (${res.status})`);
  const m = SSR_RE.exec(await res.text());
  if (!m) throw new Error('페이지에서 가격 데이터를 찾지 못했습니다');
  const data = JSON.parse(m[1]);
  const prices = data.initialMinPrices || {};
  const overall = prices.minPrice || {};

  const card = {
    id,
    name: (data.initialProduct || {}).name || data.appTitle || id,
    currency: overall.currencyCode || null,
    minPrice: overall.value ?? null,
    listingCount: Number(prices.listingCount || 0),
    conditions: (prices.entries || []).map((e) => ({
      id: e.id, name: e.name, price: (e.minPrice || {}).value ?? null,
    })),
    fetchedAt: new Date().toISOString(),
  };

  // 스니덩은 접속 위치에 따라 통화를 정한다. 원화가 아니면 환율로 환산한다.
  if (card.currency && card.currency !== 'KRW') {
    const source = card.currency;
    const rate = await cached(`fx/${source}`, FX_TTL, ctx, async () => {
      const fx = await fetch(FX_URL + source);
      if (!fx.ok) throw new Error(`환율 조회 오류 (${fx.status})`);
      const value = ((await fx.json()).rates || {}).KRW;
      if (typeof value !== 'number') throw new Error('환율 응답에 KRW 가 없습니다');
      return value;
    });
    const conv = (v) => (v == null ? null : Math.round(v * rate));
    card.minPrice = conv(card.minPrice);
    card.conditions.forEach((c) => { c.price = conv(c.price); });
    Object.assign(card, { currency: 'KRW', sourceCurrency: source, fxRate: rate });
  }
  return card;
}
