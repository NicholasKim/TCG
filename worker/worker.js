// Cloudflare Worker: 시세 페이지(../docs 의 정적 파일)와 스니덩 조회 API 를 한 주소에서 제공한다.
//
//   GET /                              -> 시세 페이지 (wrangler.toml 의 [assets] 가 docs/ 를 그대로 서빙)
//   GET /api/search?q=리자몽&edition=jp  -> 스니덩에서 포켓몬 싱글 카드를 검색 (edition: jp | en, 생략 가능)
//   GET /api/price?id=91103            -> 카드 한 장의 등급별 현재 최저 판매가
//   GET /api/history?id=91103&grade=psa_10 -> 일별 거래가 추이와 최근 거래 내역 (grade 생략 시 전체 등급)
//   GET /api/domestic?q=리자몽 ex SAR  -> 국내 쇼핑몰 판매가 (네이버 쇼핑 검색 공식 API)
//
// 스니덩 사이트가 쓰는 검색 주소(/en/v2/search), 공개 상품 페이지(/en/trading-cards/{id}),
// 일본 사이트의 거래 차트·내역(/v1/apparels/{id}/sales-chart, sales-history)만 읽는다.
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
const HISTORY_TTL = 60 * 60;  // 거래 추이는 일 단위 자료라 1시간 동안 다시 요청하지 않는다
const FX_TTL = 6 * 60 * 60;
// 국내 판매가: 네이버 개발자센터의 쇼핑 검색 API. 키는 시크릿 NAVER_CLIENT_ID / NAVER_CLIENT_SECRET 에서 읽는다.
const NAVER_SHOP_URL = 'https://openapi.naver.com/v1/search/shop.json';
const DOMESTIC_TTL = 10 * 60;
const DOMESTIC_COUNT = 30;
// 등급 -> 스니덩 거래 차트의 등급 번호(salesChartOptionId)
const GRADE_OPTION = {
  like_new: 18, minor_scratches: 19, moderate_scratches: 20, significant_damage: 21,
  psa_10: 22, psa_9: 23, psa_8_below: 24,
  bgs_10_black: 25, bgs_10_gold: 26, bgs_9_5: 27, bgs_9_below: 28,
  ars_10_plus: 29, ars_10: 30, ars_9: 31, ars_8_below: 32, other_grading_company: 33,
};
const PER_PAGE = 40;
const SSR_RE = /<script id="__product-detail__SSR_DATA__"[^>]*>([\s\S]*?)<\/script>/;

// 판본: 스니덩은 북미판 이름에 "[EN]" 이나 "[PAF EN 234/091]", "[English Ver.]" 를 붙인다. 표기가 없으면 일본판이다.
// 그 밖의 언어(한국어·중국어·태국어·독일어 등)는 "(Korean Ver.)", "[CN]", "[SVP IT 150]" 처럼 적혀 있고,
// 일본판·북미판만 보여 주므로 'other' 로 분류해 검색 결과에서 뺀다.
const OTHER_LANG = 'KR|CN|SC|TC|ZH|TW|HK|TH|ID|IT|ES|DE|FR|PT';
const EDITION_RE = {
  en: [/english\s*ver/i, /\[(?:[^\]]*\s)?EN(?:\s[^\]]*)?\]/],
  other: [
    /\((?!english|japanese)[a-z ]+\sver\.?\)/i,                       // (Korean Ver.), (Thai Ver.)
    /language set/i,                                                  // (12 language set)
    new RegExp(`\\[(?:[^\\]]*\\s)?(?:${OTHER_LANG})(?:\\s[^\\]]*)?\\]`),  // [CN], [SVP IT 150] (대문자만)
  ],
};
const isEdition = (name, edition) => EDITION_RE[edition].some((re) => re.test(name));
// 판본을 골랐을 때 검색어에 덧붙이는 말. 이 말이 있어야 스니덩이 그 판본 카드를 찾아 준다.
const EDITION_KEYWORD = { en: ' EN' };

// 포켓몬 이름 변환표 (영어 <-> 한글). 긴 이름부터 맞춰 "뮤츠" 가 "뮤" 로 잘리지 않게 한다.
const byLength = (a, b) => b.length - a.length;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const EN_TO_KO = new Map(Object.entries(POKEMON_KO).map(([en, ko]) => [en.toLowerCase(), ko]));
const KO_TO_EN = new Map(Object.entries(POKEMON_KO).map(([en, ko]) => [ko, en]));
const EN_NAME_RE = new RegExp(`(?<![A-Za-z])(${Object.keys(POKEMON_KO).sort(byLength).map(escapeRe).join('|')})(?![A-Za-z])`, 'gi');
const KO_NAME_RE = new RegExp([...KO_TO_EN.keys()].sort(byLength).map(escapeRe).join('|'), 'g');

const AUTH_COOKIE = 'tcg_auth';
const AUTH_DAYS = 30;

// 쿠키에는 비밀번호 대신 그 해시를 넣는다. 비밀번호를 바꾸면 기존 쿠키는 모두 무효가 된다.
async function authToken(password) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`tcg-auth:${password}`));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function loginPage(message, status) {
  const html = `<!doctype html>
<html lang="ko"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>포켓몬 시세 검색</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: system-ui, sans-serif; }
  form { display: grid; gap: 12px; width: min(280px, 80vw); }
  h1 { font-size: 18px; margin: 0; }
  input, button { font: inherit; padding: 10px 12px; border-radius: 8px; border: 1px solid #8888; }
  button { cursor: pointer; font-weight: 700; }
  p { margin: 0; font-size: 13px; color: #d03b3b; min-height: 1em; }
</style></head><body>
<form method="post" action="/login">
  <h1>포켓몬 시세 검색</h1>
  <input type="password" name="password" placeholder="비밀번호" inputmode="numeric" autocomplete="current-password" autofocus required>
  <button type="submit">들어가기</button>
  <p>${message}</p>
</form></body></html>`;
  return new Response(html, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } });
}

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

    const url = new URL(request.url);

    // 비밀번호 잠금. 비밀번호는 코드에 두지 않고 Cloudflare 시크릿(SITE_PASSWORD)에서 읽는다.
    if (!env.SITE_PASSWORD) return loginPage('사이트 비밀번호가 설정되지 않았습니다. (wrangler secret put SITE_PASSWORD)', 503);
    const token = await authToken(env.SITE_PASSWORD);
    if (url.pathname === '/login' && request.method === 'POST') {
      const form = await request.formData().catch(() => null);
      if (!form || form.get('password') !== env.SITE_PASSWORD) return loginPage('비밀번호가 맞지 않습니다.', 401);
      return new Response(null, {
        status: 303,
        headers: {
          Location: '/',
          'Set-Cookie': `${AUTH_COOKIE}=${token}; Path=/; Max-Age=${AUTH_DAYS * 86400}; HttpOnly; Secure; SameSite=Lax`,
        },
      });
    }
    const cookies = request.headers.get('Cookie') || '';
    if (!cookies.split(/;\s*/).includes(`${AUTH_COOKIE}=${token}`)) {
      return url.pathname.startsWith('/api/') ? json({ error: '비밀번호 입력이 필요합니다' }, 401) : loginPage('', 401);
    }

    if (request.method !== 'GET') return json({ error: 'GET 만 지원합니다' }, 405);
    // 잠금을 통과한 요청 중 /api/ 가 아닌 것은 docs/ 의 정적 파일로 넘긴다.
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const param = (name) => (url.searchParams.get(name) || '').trim();
    try {
      if (url.pathname === '/api/price') {
        const id = param('id');
        if (!/^\d{1,10}$/.test(id)) return json({ error: 'id 는 숫자여야 합니다' }, 400);
        const card = await cached(`price/${id}`, PRICE_TTL, ctx, () => fetchCard(id, ctx));
        return json(card, 200, { 'Cache-Control': `private, max-age=${PRICE_TTL}` });
      }
      if (url.pathname === '/api/search') {
        const q = param('q').slice(0, 80);
        const edition = ['jp', 'en'].includes(param('edition')) ? param('edition') : '';
        const page = Math.min(Math.max(parseInt(param('page'), 10) || 1, 1), 50);
        if (!q) return json({ error: '검색어(q)가 필요합니다' }, 400);
        const sort = SORTS[param('sort')] ? param('sort') : '';
        const key = `search/${edition}/${sort}/${page}/${encodeURIComponent(q.toLowerCase())}`;
        const result = await cached(key, SEARCH_TTL, ctx, () => searchAll(q, edition, page, sort, ctx));
        return json(result, 200, { 'Cache-Control': `private, max-age=${SEARCH_TTL}` });
      }
      if (url.pathname === '/api/history') {
        const id = param('id');
        if (!/^\d{1,10}$/.test(id)) return json({ error: 'id 는 숫자여야 합니다' }, 400);
        const grade = GRADE_OPTION[param('grade')] ? param('grade') : '';
        const result = await cached(`history/${id}/${grade}`, HISTORY_TTL, ctx, () => fetchHistory(id, grade, ctx));
        return json(result, 200, { 'Cache-Control': `private, max-age=${HISTORY_TTL}` });
      }
      if (url.pathname === '/api/domestic') {
        const q = param('q').slice(0, 80);
        if (!q) return json({ error: '검색어(q)가 필요합니다' }, 400);
        if (!env.NAVER_CLIENT_ID || !env.NAVER_CLIENT_SECRET) {
          return json({ error: '네이버 검색 키가 아직 설정되지 않았습니다 (NAVER_CLIENT_ID, NAVER_CLIENT_SECRET)' }, 501);
        }
        const result = await cached(`domestic/${encodeURIComponent(q.toLowerCase())}`, DOMESTIC_TTL, ctx, () => fetchDomestic(q, env));
        return json(result, 200, { 'Cache-Control': `private, max-age=${DOMESTIC_TTL}` });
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
    headers: { 'Content-Type': 'application/json', 'Cache-Control': `private, max-age=${ttl}` },
  })));
  return value;
}

async function snkrdunk(path) {
  const res = await fetch(SITE + path, { headers: { 'User-Agent': USER_AGENT } });
  if (res.status === 404) throw Object.assign(new Error('스니덩에 없는 카드입니다'), { status: 404 });
  if (!res.ok) throw new Error(`스니덩 응답 오류 (${res.status})`);
  return res;
}

// 네이버 쇼핑에서 국내 쇼핑몰 판매 상품을 찾는다. 영어 포켓몬 이름은 한글로 바꾸고, 검색어에 "포켓몬" 이 없으면 붙인다.
const unescapeHtml = (s) => s.replace(/<[^>]+>/g, '')
  .replace(/&(amp|lt|gt|quot|#39|apos);/g, (m, e) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'" })[e]);
async function fetchDomestic(q, env) {
  let query = q.replace(EN_NAME_RE, (m) => EN_TO_KO.get(m.toLowerCase()));
  if (!query.includes('포켓몬')) query = `포켓몬카드 ${query}`;
  const res = await fetch(`${NAVER_SHOP_URL}?${new URLSearchParams({ query, display: DOMESTIC_COUNT, sort: 'sim' })}`, {
    headers: { 'X-Naver-Client-Id': env.NAVER_CLIENT_ID, 'X-Naver-Client-Secret': env.NAVER_CLIENT_SECRET },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`네이버 응답 오류 (${res.status})${data.errorMessage ? ' ' + data.errorMessage : ''}`);
  const items = (data.items || []).map((it) => {
    const title = unescapeHtml(it.title || '');
    return {
      title,
      url: it.link,
      image: it.image || null,
      price: Number(it.lprice) || null,
      mall: it.mallName || '',
      edition: /한글|한국/.test(title) ? 'kr' : /일본|일어|일판/.test(title) ? 'jp' : /영문|영어|북미/.test(title) ? 'en' : null,
    };
  });
  return { query, total: data.total || 0, items, fetchedAt: new Date().toISOString() };
}

// 카드 이름에서 한글 이름, 카드 번호, 판본을 뽑는다.
function describe(name) {
  let pokemonKo = null;  // 이름에 처음 나오는 포켓몬의 한글 이름
  const nameKo = name.replace(EN_NAME_RE, (m) => { const ko = EN_TO_KO.get(m.toLowerCase()); pokemonKo = pokemonKo || ko; return ko; });
  // 세트 코드와 카드 번호가 든 [ ] 를 고른다. 판본 표기 [English Ver.] 는 제외한다.
  const brackets = [...name.matchAll(/\[([^\[\]]+)\]/g)].map((m) => m[1].trim())
    .filter((b) => !/\bver\b/i.test(b) && !/^[A-Z]{2}$/.test(b));
  const edition = isEdition(name, 'other') ? 'other' : isEdition(name, 'en') ? 'en' : 'jp';
  return { nameKo: pokemonKo ? nameKo : null, pokemonKo, cardNumber: brackets[0] || null, edition };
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

// 판본을 고르지 않은 첫 페이지는 북미판 검색도 함께 돌려 판본별로 나란히 보여줄 수 있게 한다.
// (스니덩은 검색어에 "EN" 이 있어야 북미판을 잘 찾아 준다.)
async function searchAll(q, edition, page, sort, ctx) {
  if (edition || page > 1) return searchCards(q, edition, page, sort, ctx);
  const [main, en] = await Promise.all([
    searchCards(q, '', 1, sort, ctx),
    searchCards(q, 'en', 1, sort, ctx).catch(() => ({ cards: [] })),
  ]);
  const seen = new Set(main.cards.map((c) => c.id));
  return { ...main, cards: main.cards.concat(en.cards.filter((c) => !seen.has(c.id))) };
}

// 일본 사이트의 날짜 표기("3時間前", "2026/12/07")를 한글로 바꾼다.
const koDate = (text) => String(text || '')
  .replace(/(\d+)分前/, '$1분 전').replace(/(\d+)時間前/, '$1시간 전').replace(/(\d+)日前/, '$1일 전');

// 일별 거래가 추이(전체 기간)와 최근 거래 내역. 원본은 엔화라 현재 환율로 원화 환산한다.
async function fetchHistory(id, grade, ctx) {
  const option = grade ? `&salesChartOptionId=${GRADE_OPTION[grade]}` : '';
  const [chart, sales] = await Promise.all([
    snkrdunk(`/v1/apparels/${id}/sales-chart/used?range=all${option}`).then((r) => r.json()),
    snkrdunk(`/v1/apparels/${id}/sales-history?size_id=0&page=1&per_page=30`).then((r) => r.json()),
  ]);
  const { conv, extra } = await krwConverter('JPY', ctx);
  return {
    id, grade,
    points: (chart.points || []).filter((p) => p[1] != null).map(([t, v]) => [t, conv(v)]),
    trades: (sales.history || []).map((h) => ({ price: conv(h.price), date: koDate(h.date), grade: h.condition || '' })),
    ...extra,
    fetchedAt: new Date().toISOString(),
  };
}

// 스니덩 검색이 지원하는 정렬은 기본(추천순)과 가격순뿐이다.
const SORTS = { price_asc: { sortKey: 'price', sortOrder: 'asc' }, price_desc: { sortKey: 'price', sortOrder: 'desc' } };

async function searchCards(q, edition, page, sort, ctx) {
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
    ...SORTS[sort],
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
    if (card.edition !== 'other' && (!edition || card.edition === edition)) cards.push(card);
  }
  const info = data.pageInfo || {};
  return { query: q, keyword, edition, sort, page, totalPages: info.totalPages || 0, totalItems: info.totalItems || 0, cards, fetchedAt: new Date().toISOString() };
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
