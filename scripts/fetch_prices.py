#!/usr/bin/env python3
"""cards.txt 에 적힌 스니덩 카드의 최저 판매가를 수집해 docs/data 에 저장한다.

공개 상품 페이지(/en/trading-cards/{id})만 읽는다. robots.txt 가 금지하는
/en/v1/* API 는 호출하지 않는다. 표준 라이브러리만 사용한다.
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
HISTORY_DIR = DATA_DIR / "history"

PAGE_URL = "https://snkrdunk.com/en/trading-cards/{id}"
USER_AGENT = "Mozilla/5.0 (compatible; tcg-price-tracker/1.0)"
DELAY_SECONDS = 3  # 요청 사이 간격
MAX_HISTORY_POINTS = 9000  # 1시간 주기로 약 1년치
SSR_RE = re.compile(
    r'<script id="__product-detail__SSR_DATA__"[^>]*>(.*?)</script>', re.S
)


def read_card_ids():
    ids = []
    for line in CARDS_FILE.read_text(encoding="utf-8").splitlines():
        line = line.split("#", 1)[0].strip()
        if not line:
            continue
        m = re.search(r"(\d+)/?$", line)
        if not m:
            print(f"경고: 해석할 수 없는 줄을 건너뜁니다: {line}", file=sys.stderr)
            continue
        if m.group(1) not in ids:
            ids.append(m.group(1))
    return ids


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


def append_history(card, now):
    path = HISTORY_DIR / f"{card['id']}.json"
    history = load_json(path, {"id": card["id"], "points": []})
    history["points"].append(
        {
            "t": now,
            "cur": card["currency"],
            "min": card["minPrice"],
            "n": card["listingCount"],
            "p": {c["id"]: c["price"] for c in card["conditions"] if c["price"] is not None},
        }
    )
    history["points"] = history["points"][-MAX_HISTORY_POINTS:]
    write_json(path, history)


def main():
    ids = read_card_ids()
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
            card = fetch_card(card_id)
            card["fetchedAt"] = now
            append_history(card, now)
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
