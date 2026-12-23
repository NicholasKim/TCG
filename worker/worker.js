// Cloudflare Worker: 시세 페이지(../docs 의 정적 파일)와 스니덩 조회 API 를 한 주소에서 제공한다.
//
//   GET /                              -> 시세 페이지 (wrangler.toml 의 [assets] 가 docs/ 를 그대로 서빙)
//   GET /api/search?q=리자몽&edition=jp  -> 스니덩에서 포켓몬 싱글 카드를 검색 (edition: jp | en | kr, 생략 가능)
//   GET /api/price?id=91103            -> 카드 한 장의 등급별 현재 최저 판매가
//
// 스니덩 사이트가 쓰는 검색 주소(/en/v2/search)와 공개 상품 페이지(/en/trading-cards/{id})만 읽는다.
// robots.txt 가 금지하는 /en/v1/* 는 쓰지 않는다. 고정된 주소로만 요청하므로 범용 프록시로 쓸 수 없다.
// 가격은 항상 원화로 돌려준다. 스니덩이 다른 통화로 응답하면 환율로 환산한다.
import POKEMON_KO from './pokemon_ko.js';

// 다른 주소의 페이지에서 API 를 부를 수 있게 허용할 곳. 같은 주소에서 열린 페이지는 항상 허용된다.
const ALLOWED_ORIGINS = ['https://nicholaskim.github.io'];
const LOCAL_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;

const SITE = 'https://snkrdunk.com';
const FX_URL = 'https://open.er-api.com/v6/latest/';
const USER_AGENT = 'Mozilla/5.0 (compatible; tcg-price-tracker/1.0)';
const PRICE_TTL = 60;    // 같은 카드는 60초 동안 스니덩에 다시 요청하지 않는다
const SEARCH_TTL = 120;  // 같은 검색은 2분 동안 다시 요청하지 않는다
const FX_TTL = 6 * 60 * 60;
const PER_PAGE = 40;
const SSR_RE = /<script id="__product-detail__SSR_DATA__"[^>]*>([\s\S]*?)<\/script>/;

// 판본: 스니덩은 북미판 이름에 "[EN]" 이나 "[PAF EN 234/091]", "[English Ver.]" 를,
// 한글판에 "(Korean Ver.)" 를 붙인다. 표기가 없으면 일본판이다.
const EDITION_RE = {
  en: [/english\s*ver/i, /\[(?:[^\]]*\s)?EN(?:\s[^\]]*)?\]/],
  kr: [/korean\s*ver/i, /\[(?:[^\]]*\s)?KR(?:\s[^\]]*)?\]/],
};
const isEdition = (name, edition) => EDITION_RE[edition].some((re) => re.test(name));
// 판본을 골랐을 때 검색어에 덧붙이는 말. 이 말이 있어야 스니덩이 그 판본 카드를 찾아 준다.
const EDITION_KEYWORD = { en: ' EN', kr: ' Korean Ver.' };

// 포켓몬 이름 변환표 (영어 <-> 한글). 긴 이름부터 맞춰 "뮤츠" 가 "뮤" 로 잘리지 않게 한다.
const byLength = (a, b) => b.length - a.length;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EN_TO_KO = new Map(Object.entries(POKEMON_KO).map(([en, ko]) => [en.toLowerCase(), ko]));
const KO_TO_EN = new Map(Object.entries(POKEMON_KO).map(([en, ko]) => [ko, en]));
const EN_NAME_RE = new RegExp(`(?<![A-Za-z])(${Object.keys(POKEMON_KO).sort(byLength).map(escapeRe).join('|')})(?![A-Za-z])`, 'gi');
const KO_NAME_RE = new RegExp([...KO_TO_EN.keys()].sort(byLength).map(escapeRe).join('|'), 'g');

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
    const param = (name) => (url.searchParams.get(name) || '').trim();
    try {
      if (url.pathname === '/api/price') {
        const id = param('id');
        if (!/^\d{1,10}$/.test(id)) return json({ error: 'id 는 숫자여야 합니다' }, 400);
        const card = await cached(`price/${id}`, PRICE_TTL, ctx, () => fetchCard(id, ctx));
        return json(card, 200, { 'Cache-Control': `public, max-age=${PRICE_TTL}` });
      }
      if (url.pathname === '/api/search') {
        const q = param('q').slice(0, 80);
        const edition = EDITION_RE[param('edition')] || param('edition') === 'jp' ? param('edition') : '';
        const page = Math.min(Math.max(parseInt(param('page'), 10) || 1, 1), 50);
        if (!q) return json({ error: '검색어(q)가 필요합니다' }, 400);
        const key = `search/${edition}/${page}/${encodeURIComponent(q.toLowerCase())}`;
        const result = await cached(key, SEARCH_TTL, ctx, () => searchCards(q, edition, page, ctx));
        return json(result, 200, { 'Cache-Control': `public, max-age=${SEARCH_TTL}` });
      }
      return json({ error: '없는 주소입니다' }, 404);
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

async function snkrdunk(path) {
  const res = await fetch(SITE + path, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 404) throw Object.assign(new Error('스니덩에 없는 카드입니다'), { status: 404 });
  if (!res.ok) throw new Error(`스니덩 응답 오류 (${res.status})`);
  return res;
}

// 카드 이름에서 한글 이름, 카드 번호, 판본을 뽑는다.
function describe(name) {
  let replaced = false;
  const nameKo = name.replace(EN_NAME_RE, (m) => { replaced = true; return EN_TO_KO.get(m.toLowerCase()); });
  // 세트 코드와 카드 번호가 든 [ ] 를 고른다. 판본 표기 [English Ver.] 는 제외한다.
  const brackets = [...name.matchAll(/\[([^\[\]]+)\]/g)].map((m) => m[1].trim())
    .filter((b) => !/\bver\b/i.test(b) && !/^(EN|KR)$/.test(b));
  const edition = isEdition(name, 'en') ? 'en' : isEdition(name, 'kr') ? 'kr' : 'jp';
  return { nameKo: replaced ? nameKo : null, cardNumber: brackets[0] || null, edition };
}

// 주어진 통화의 가격을 원화로 바꾸는 함수(conv)와, 환산했을 때 응답에 덧붙일 정보(extra)를 돌려준다.
async function krwConverter(currency, ctx) {
  if (!currency || currency === 'KRW') return { conv: (v) => v ?? null, extra: {} };
  const rate = await cached(`fx/${currency}`, FX_TTL, ctx, async () => {
    const fx = await fetch(FX_URL + currency);
    if (!fx.ok) throw new Error(`환율 조회 오류 (${fx.status})`);
    const value = ((await fx.json()).rates || {}).KRW;
    if (typeof value !== 'number') throw new Error('환율 응답에 KRW 가 없습니다');
    return value;
  });
  return { conv: (v) => (v == null ? null : Math.round(v * rate)), extra: { sourceCurrency: currency, fxRate: rate } };
}

async function searchCards(q, edition, page, ctx) {
  // 한글 포켓몬 이름은 스니덩이 알아듣는 영어 이름으로 바꾼다. 예: "리자몽 ex" -> "Charizard ex"
  const keyword = q.replace(KO_NAME_RE, (m) => ` ${KO_TO_EN.get(m)} `).replace(/\s+/g, ' ').trim()
    + (EDITION_KEYWORD[edition] || '');
  const params = new URLSearchParams({
    keyword,
    brandIds: 'pokemon',                  // 포켓몬 카드만
    categoryIds: '6/33',                  // 싱글 카드만
    itemConditions: 'brand_new_sealed',   // 개별 매물이 아닌 카드(상품) 단위 결과만
    perPage: String(PER_PAGE),
    page: String(page),
  });
  const data = await (await snkrdunk(`/en/v2/search?${params}`)).json();
  const products = ((data.search || {}).products || []).filter((p) => /^SW---\d+$/.test(p.productCode || ''));
  const { conv, extra } = await krwConverter(((products[0] || {}).price || {}).currencyCode, ctx);

  const seen = new Set();
  const cards = [];
  for (const p of products) {
    const id = p.productCode.slice(5);
    if (seen.has(id)) continue;
    seen.add(id);
    const card = {
      id, name: p.name, ...describe(p.name),
      url: `${SITE}/en/trading-cards/${id}`,
      thumbnail: p.thumbnailUrl || null,
      currency: 'KRW',
      minPrice: conv((p.price || {}).value),
      ...extra,
    };
    if (!edition || card.edition === edition) cards.push(card);
  }
  const info = data.pageInfo || {};
  return { query: q, keyword, edition, page, totalPages: info.totalPages || 0, totalItems: info.totalItems || 0, cards, fetchedAt: new Date().toISOString() };
}

async function fetchCard(id, ctx) {
  const m = SSR_RE.exec(await (await snkrdunk(`/en/trading-cards/${id}`)).text());
  if (!m) throw new Error('페이지에서 가격 데이터를 찾지 못했습니다');
  const data = JSON.parse(m[1]);
  const product = data.initialProduct || {};
  const prices = data.initialMinPrices || {};
  const overall = prices.minPrice || {};
  const name = product.name || data.appTitle || id;
  const { conv, extra } = await krwConverter(overall.currencyCode, ctx);
  const conditions = (prices.entries || []).map((e) => ({ id: e.id, name: e.name, price: conv((e.minPrice || {}).value) }));
  // 전체 최저가는 등급별 최저가 중 가장 싼 값으로 잡는다. 페이지의 대표 가격은 등급별 가격과 어긋날 때가 있다.
  const listed = conditions.map((c) => c.price).filter((v) => v != null);
  return {
    id, name, ...describe(name),
    url: `${SITE}/en/trading-cards/${id}`,
    thumbnail: product.thumbnailUrl || null,
    productNumber: product.productNumber || null,
    currency: 'KRW',
    minPrice: listed.length ? Math.min(...listed) : conv(overall.value),
    listingCount: String(prices.listingCount ?? '0'),  // "7", "99+" 같은 표시용 문자열
    conditions,
    ...extra,
    fetchedAt: new Date().toISOString(),
  };
}
