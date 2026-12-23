#!/usr/bin/env python3
"""cards.txt 에 적힌 스니덩 카드의 검색용 목록(docs/data/cards.json)을 만든다.

cards.txt 가 바뀔 때만 실행한다. 화면의 현재 가격은 worker/worker.js 가 조회
시점에 받아오고, 여기서 저장하는 가격은 Worker 를 못 쓸 때 보여줄 참고값이다.

공개 상품 페이지(/en/trading-cards/{id})만 읽는다. robots.txt 가 금지하는
/en/v1/* API 는 호출하지 않는다. 표준 라이브러리만 사용한다.

- 가격은 항상 원화(KRW)로 저장한다. 스니덩이 다른 통화로 응답하면 수집 시점
  환율로 환산하고, 원래 통화와 환율을 함께 기록한다.
- 카드 이름의 포켓몬 영어 이름을 한글로 바꾼 nameKo 를 만든다. cards.txt 에
  "URL | 한글 이름" 형식으로 직접 지정하면 그 값을 쓴다.
- 카드마다 판본(edition: jp 일본판 / en 북미판 / kr 한글판)을 붙인다. cards.txt 에
  "URL | 북미판" 처럼 적으면 그 값을 쓰고, 없으면 이름으로 추정하며 기본은 일본판이다.
"""
import json
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CARDS_FILE = ROOT / "cards.txt"
DATA_DIR = ROOT / "docs" / "data"

PAGE_URL = "https://snkrdunk.com/en/trading-cards/{id}"
USER_AGENT = "Mozilla/5.0 (compatible; tcg-price-tracker/1.0)"
DELAY_SECONDS = 3  # 요청 사이 간격
FX_URL = "https://open.er-api.com/v6/latest/{cur}"  # 무료 환율 API (하루 1회 갱신)
TARGET_CURRENCY = "KRW"
POKEMON_KO = json.loads((ROOT / "scripts" / "pokemon_ko.json").read_text(encoding="utf-8"))
POKEMON_RE = re.compile(
    r"(?<![A-Za-z])(%s)(?![A-Za-z])"
    % "|".join(re.escape(n) for n in sorted(POKEMON_KO, key=len, reverse=True)),
    re.I,
)
POKEMON_KO_LOWER = {k.lower(): v for k, v in POKEMON_KO.items()}
EDITION_WORDS = {
    "jp": ("일본판", "일판", "jp", "ja", "japanese"),
    "en": ("북미판", "영문판", "영어판", "en", "us", "english"),
    "kr": ("한글판", "한국판", "한판", "kr", "ko", "korean"),
}
EDITION_BY_WORD = {w: ed for ed, words in EDITION_WORDS.items() for w in words}
EDITION_NAME_RE = {
    "en": re.compile(r"\benglish\b|\[en\]|\ben ver|英語", re.I),
    "kr": re.compile(r"\bkorean?\b|\[kr\]|\bkr ver|韓国", re.I),
}
SSR_RE = re.compile(
    r'<script id="__product-detail__SSR_DATA__"[^>]*>(.*?)</script>', re.S
)


def read_cards():
    """cards.txt 를 읽어 {id: (직접 지정한 한글 이름 또는 None, 판본 또는 None)} 을 돌려준다."""
    cards = {}
    for line in CARDS_FILE.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        ref, *fields = (part.strip() for part in line.split("|"))
        alias = edition = None
        for field in filter(None, fields):
            if field.lower() in EDITION_BY_WORD:
                edition = EDITION_BY_WORD[field.lower()]
            else:
                alias = field
        m = re.search(r"(\d+)/?$", ref)
        if not m:
            print(f"경고: 해석할 수 없는 줄을 건너뜁니다: {line}", file=sys.stderr)
            continue
        cards.setdefault(m.group(1), (alias, edition))
    return cards


def detect_edition(name):
    """이름에 영어판·한국판 표기가 있으면 그 판본, 없으면 일본판으로 본다."""
    for edition, pattern in EDITION_NAME_RE.items():
        if pattern.search(name):
            return edition
    return "jp"


def korean_name(name):
    """이름 속 포켓몬 영어 이름을 한글로 바꾼다. 바뀐 것이 없으면 None."""
    out, n = POKEMON_RE.subn(lambda m: POKEMON_KO_LOWER[m.group(1).lower()], name)
    return out if n else None


_fx_cache = {}


def krw_rate(currency):
    """1 currency 가 몇 원인지 돌려준다. 실패하면 None."""
    if currency not in _fx_cache:
        try:
            req = urllib.request.Request(
                FX_URL.format(cur=currency), headers={"User-Agent": USER_AGENT}
            )
            with urllib.request.urlopen(req, timeout=30) as res:
                _fx_cache[currency] = float(json.load(res)["rates"][TARGET_CURRENCY])
        except (urllib.error.URLError, ValueError, KeyError, TypeError, TimeoutError) as e:
            print(f"경고: {currency} 환율을 가져오지 못했습니다: {e}", file=sys.stderr)
            _fx_cache[currency] = None
    return _fx_cache[currency]


def to_krw(card):
    """원화가 아닌 가격을 원화로 환산한다. 환율을 못 구하면 원래 통화로 둔다."""
    source = card["currency"]
    if source in (None, TARGET_CURRENCY):
        return card
    rate = krw_rate(source)
    if rate is None:
        return card
    conv = lambda v: None if v is None else round(v * rate)
    card["minPrice"] = conv(card["minPrice"])
    for c in card["conditions"]:
        c["price"] = conv(c["price"])
    card.update(currency=TARGET_CURRENCY, symbol="₩", sourceCurrency=source, fxRate=rate)
    return card


def fetch_card(card_id):
    req = urllib.request.Request(
        PAGE_URL.format(id=card_id), headers={"User-Agent": USER_AGENT}
    )
    with urllib.request.urlopen(req, timeout=30) as res:
        html = res.read().decode("utf-8", errors="replace")
    m = SSR_RE.search(html)
    if not m:
        raise ValueError("페이지에서 가격 데이터를 찾지 못했습니다")
    data = json.loads(m.group(1))
    product = data["initialProduct"]
    prices = data["initialMinPrices"]
    overall = prices.get("minPrice") or {}
    return {
        "id": card_id,
        "name": product.get("name") or data.get("appTitle") or card_id,
        "productNumber": product.get("productNumber"),
        "url": PAGE_URL.format(id=card_id),
        "thumbnail": product.get("thumbnailUrl"),
        "currency": overall.get("currencyCode"),
        "symbol": overall.get("currencySymbol"),
        "minPrice": overall.get("value"),
        "listingCount": int(prices.get("listingCount") or 0),
        "conditions": [
            {
                "id": e["id"],
                "name": e["name"],
                "price": (e.get("minPrice") or {}).get("value"),
            }
            for e in prices.get("entries", [])
        ],
    }


def load_json(path, default):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (FileNotFoundError, json.JSONDecodeError):
        return default


def write_json(path, obj):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(obj, ensure_ascii=False, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )


def main():
    aliases = read_cards()
    ids = list(aliases)
    if not ids:
        print("cards.txt 에 카드가 없습니다.", file=sys.stderr)
        return 1

    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    previous = {
        c["id"]: c for c in load_json(DATA_DIR / "cards.json", {}).get("cards", [])
    }
    cards, failed = [], 0
    for i, card_id in enumerate(ids):
        if i:
            time.sleep(DELAY_SECONDS)
        try:
            card = to_krw(fetch_card(card_id))
            alias, edition = aliases[card_id]
            card["nameKo"] = alias or korean_name(card["name"])
            card["edition"] = edition or detect_edition(card["name"])
            # 이름의 마지막 [ ] 안이 세트 코드와 카드 번호다. 예: [S-P 104], [SV4a 349/190]
            numbers = re.findall(r"\[([^\[\]]+)\]", card["name"])
            card["cardNumber"] = numbers[-1].strip() if numbers else None
            card["fetchedAt"] = now
            print(f"수집: {card_id} {card['name']} -> {card['minPrice']} {card['currency']}")
        except (urllib.error.URLError, ValueError, KeyError, TimeoutError) as e:
            failed += 1
            print(f"실패: {card_id}: {e}", file=sys.stderr)
            card = previous.get(card_id)  # 이전 값을 유지 (fetchedAt 이 오래된 값으로 남음)
            if card is None:
                continue
        cards.append(card)

    write_json(DATA_DIR / "cards.json", {"updatedAt": now, "cards": cards})
    print(f"완료: {len(ids) - failed}/{len(ids)}건 수집")
    return 1 if failed == len(ids) else 0


if __name__ == "__main__":
    sys.exit(main())
