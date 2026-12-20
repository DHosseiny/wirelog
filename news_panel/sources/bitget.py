import json
import re

from bs4 import BeautifulSoup

from .base import FeedError, Post


SITE = "https://www.bitget.com"
API = f"{SITE}/v1/cms/public"
FILTERS = [
    ("all", "All"), ("crypto", "Crypto"), ("stocks", "Stocks"),
    ("commodities", "Commodities & Forex"), ("macro", "Macro"),
]
LABELS = {"crypto": 1, "stocks": 2, "commodities": 6, "macro": 7}
FLASH_SIZE = 30
# The publisher's newsflash view highlights this section and uses it for "Show important".
IMPORTANT_FLASH_SECTION = "12508313407365"


def _api(http, path, payload, **options):
    response = http.post(f"{API}/{path}", json=payload, **options)
    body = response.json()
    if not isinstance(body, dict) or str(body.get("code")) not in {"200", "00000"}:
        raise FeedError(f"Bitget rejected {path}")
    data = body.get("data")
    if not isinstance(data, dict):
        raise FeedError(f"Missing Bitget data in {path}")
    return data


def _items(data, key):
    rows = data.get(key)
    if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
        raise FeedError(f"Invalid Bitget {key} records")
    return rows


def _more(data):
    value = data.get("hasNextPage")
    if not isinstance(value, bool):
        raise FeedError("Missing Bitget continuation flag")
    return value


def _id(row):
    value = str(row.get("contentId") or "")
    if not value.isascii() or not value.isdecimal():
        raise FeedError("Invalid Bitget contentId")
    return value


def _time(row):
    value = str(row.get("showTime") or "")
    if not value.isascii() or not value.isdecimal() or not 11 <= len(value) <= 13:
        raise FeedError("Invalid Bitget publication timestamp")
    return int(value)


def _origin_time(link, detail, row):
    if not isinstance(link, str) or not link.strip():
        return None
    for record in (detail, row):
        if record.get("originUrl") and record["originUrl"] != link:
            continue
        value = str(record.get("originPublishTime") or "")
        if re.fullmatch(r"[1-9][0-9]{12}", value):
            return int(value)
    return None


def _post(http, row, important=None, *, flash=False):
    native_id = _id(row)
    timestamp = _time(row)
    raw = row
    data = row
    if "contentText" not in row and "content" not in row:
        data = _api(http, "news/detail", {"languageId": 0, "contentId": native_id})
        if _id(data) != native_id or _time(data) != timestamp:
            raise FeedError(f"Bitget detail disagrees with list for {native_id}")
        if "contentText" not in data and "content" not in data:
            raise FeedError(f"Missing Bitget article body for {native_id}")
        raw = {"list": row, "detail": data}
    if str(data.get("languageId")) != "0":
        raise FeedError(f"Unexpected Bitget language for {native_id}")
    title = (data.get("title") or "").strip()
    abstract = (data.get("abstractContent") or row.get("abstractContent") or "").strip()
    body = (data.get("contentText") or "").strip()
    if not body and data.get("content"):
        body = BeautifulSoup(data["content"], "html.parser").get_text(" ", strip=True)
    if abstract and " ".join(abstract.split()) in " ".join(body.split()):
        abstract = ""
    text = "\n\n".join(dict.fromkeys(part for part in (title, abstract, body) if part))
    if not text:
        raise FeedError(f"Missing Bitget text for {native_id}")
    tickers = []
    for coin in data.get("relatedCoinList") or []:
        if isinstance(coin, dict):
            ticker = coin.get("ticker") or coin.get("name") or coin.get("symbol")
            if ticker:
                tickers.append(ticker)
    if data.get("relatedCoins"):
        tickers.extend(re.split(r"[,;\s]+", data["relatedCoins"].strip()))
    if important is None and (flash or str(data.get("pageType", row.get("pageType"))) == "5"):
        section_id = data.get("sectionId", row.get("sectionId"))
        if section_id is not None and str(section_id).strip():
            important = str(section_id) == IMPORTANT_FLASH_SECTION
    route = "vip" if data.get("vip") in (1, "1") else "detail"
    source_link = data.get("originUrl") or row.get("originUrl") or ""
    return Post(
        channel="bitget", native_id=native_id, timestamp=timestamp, text=text,
        link=f"{SITE}/news/{route}/{native_id}", source_link=source_link,
        source_timestamp=_origin_time(source_link, data, row),
        important=important, publisher=data.get("sourceName") or "",
        tickers=tuple(dict.fromkeys(ticker for ticker in tickers if ticker)), raw=raw,
    )


def fetch_post(native_id, http):
    """Fetch the linked English post, bypassing the list's category filters."""
    if not isinstance(native_id, str) or not re.fullmatch(r"[0-9]{1,32}", native_id):
        raise FeedError("Invalid Bitget post ID")
    data = _api(http, "news/detail", {"languageId": 0, "contentId": native_id},
                allow_redirects=False, timeout=(4, 9))
    if _id(data) != native_id or not re.fullmatch(r"[1-9][0-9]{12}", str(data.get("showTime"))):
        raise FeedError("Bitget returned a different post or an invalid publication time")
    if "contentText" not in data and "content" not in data:
        raise FeedError("Missing Bitget article body")
    return _post(http, data)


def _flash(http, params, cutoff):
    cursor = cutoff + 1
    boundary_ids = set()
    while True:
        data = _api(http, "news/pageListV2", {
            **params, "newsCount": FLASH_SIZE, "minimumShowTime": cursor,
        })
        rows = _items(data, "items")
        more = _more(data)
        if not rows:
            if more:
                raise FeedError("Bitget returned an empty nonterminal newsflash page")
            return
        times = [_time(row) for row in rows]
        if max(times) >= cursor or times != sorted(times, reverse=True):
            raise FeedError("Bitget newsflash cursor or publication order changed")
        oldest = times[-1]
        # Re-read the oldest millisecond to include timestamp ties split across pages.
        posts = [_post(http, row, flash=True) for row in rows if _id(row) not in boundary_ids]
        if more and oldest + 1 == cursor:
            raise FeedError("Bitget newsflash cursor cannot resolve a full timestamp tie")
        if posts:
            yield posts
        if not more:
            return
        cursor = oldest + 1
        boundary_ids = {_id(row) for row in rows if _time(row) == oldest}


def _index_page(http, number):
    path = "/sitemap/news" if number == 1 else f"/sitemap/news/{number}"
    soup = BeautifulSoup(http.get(SITE + path).content, "html.parser")
    marker = "window.__ZEUS_REACT_QUERY_STATE__"
    for tag in soup.find_all("script"):
        script = (tag.string or "").lstrip()
        if script.startswith(marker):
            state = json.JSONDecoder().raw_decode(script.partition("=")[2].lstrip())[0]
            for query in state.get("queries", []):
                if (query.get("queryKey") or [None])[0] == "newsListQuery":
                    data = query.get("state", {}).get("data")
                    if isinstance(data, dict):
                        return data
    raise FeedError(f"Missing Bitget article index on page {number}")


def _numbered(http, kind, params, cutoff, article_ids=None):
    pending = {}
    seen = set()
    previous_fingerprint = None
    last_emitted = None
    previous_creation_frontier = None
    number = 1
    while True:
        if kind == "index":
            data = _index_page(http, number)
        else:
            important = kind == "important"
            path = "seo/webImportantNewsList" if important else "seo/pageList"
            data = _api(http, path, {"pageNum": number, "pageSize": 30, "params": params})
        if data.get("page") != number:
            raise FeedError(f"Bitget {kind} returned the wrong page for {number}")
        rows = _items(data, "newsList" if kind == "important" else "items")
        more = _more(data)
        if not rows and more:
            raise FeedError(f"Empty nonterminal Bitget {kind} page {number}")
        fingerprint = tuple(_id(row) for row in rows)
        if more and (fingerprint == previous_fingerprint or not set(fingerprint).difference(seen)):
            raise FeedError(f"Bitget {kind} pagination stopped advancing")
        previous_fingerprint = fingerprint
        # The Important list's topNews array is global, even for nonexistent labels.
        # Only the unfiltered feed establishes membership for those pins.
        pins = (_items(data, "topNews") if kind == "important" and number == 1
                and "labelType" not in params else [])
        for row in [*rows, *pins]:
            native_id = _id(row)
            timestamp = _time(row)
            if native_id in seen:
                continue
            seen.add(native_id)
            if article_ids is not None and kind == "articles":
                article_ids.add(native_id)
            if timestamp > cutoff:
                continue
            if last_emitted is not None and timestamp > last_emitted:
                if kind == "index" and article_ids is not None and native_id in article_ids:
                    # The ordinary article feed already covers this exact scheduled article.
                    continue
                raise FeedError(f"Bitget {kind} returned a newer post behind the scanned boundary")
            pending[native_id] = row
        if more:
            if kind == "index":
                # The sitemap batches by entry creation; publication ranges can overlap.
                # Hold backdated records until following batches cross their timestamp.
                try:
                    current_frontier = min(int(row["createTime"]) for row in rows)
                except (KeyError, ValueError, TypeError) as error:
                    raise FeedError("Invalid Bitget article index creation time") from error
                # Read one neighboring index page ahead. Scheduled articles can publish later
                # than their index batch's creation time. The ordinary article feed also
                # covers those by publication time.
                frontier = (previous_creation_frontier if previous_creation_frontier is not None
                            else float("inf"))
                previous_creation_frontier = current_frontier
            else:
                frontier = min(_time(row) for row in rows)
        else:
            frontier = -1
        ready = sorted((row for row in pending.values() if _time(row) > frontier),
                       key=lambda row: (-_time(row), _id(row)))
        # Hydrate articles as the merge consumes them; a short job only needs its winners.
        for row in ready:
            del pending[_id(row)]
            last_emitted = _time(row)
            yield [_post(http, row, True if kind == "important" else None)]
        if not more:
            return
        number += 1


def streams(filters, cutoff, http):
    selected = list(dict.fromkeys(filters or ["all"]))
    if any(key not in {"all", *LABELS} for key in selected):
        raise FeedError("Unknown Bitget news label")
    if "all" in selected:
        selected = ["all"]
    for key in selected:
        params = {"languageId": 0}
        if key != "all":
            params["labelType"] = LABELS[key]
        yield f"{key} newsflashes", _flash(http, params, cutoff)
        yield f"{key} important", _numbered(http, "important", params, cutoff)
    if "all" in selected:
        params = {"languageId": 0, "queryType": 0, "sectionId": "0"}
        article_ids = set()
        yield "all articles", _numbered(http, "articles", params, cutoff, article_ids)
        yield "article index", _numbered(http, "index", {}, cutoff, article_ids)
