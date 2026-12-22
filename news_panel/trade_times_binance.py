"""Binance listing times from CMS articles and the exchange's announcement channels."""
import re
from datetime import datetime, timedelta, timezone
from html import unescape
from urllib.parse import urlencode, urlsplit

import requests
from bs4 import BeautifulSoup, ParserRejectedMarkup

_DATE = r"(?:\d{4}-\d{2}-\d{2}|[A-Z][a-z]+ \d{1,2},? \d{4})"
_CLOCK = r"\d{1,2}:\d{2}"
_STAMP = re.compile(rf"({_DATE}),?\s+(?:at\s+)?({_CLOCK})\s*\(?UTC\b(?!\s*[+-])"
                    rf"|({_CLOCK})\s*\(?UTC\)?\s+on\s+({_DATE})", re.I)
_OPEN = re.compile(r"\b(?:open (?:for )?trading|trading (?:will (?:now )?(?:open|begin|start)|start(?: time|ing|s)?|opens)|"
                   r"listing (?:date|time) for spot trading)\b", re.I)
_ALPHA_OPEN = re.compile(r"\btrading (?:of|for)\b.*?\bresume[d]?\b|\balpha debut and trading time\b", re.I)
_FUTURES_OPEN = re.compile(r"\b(?:launch(?:es)?|launch time|trading start time|originally scheduled|postponed)\b", re.I)
_REVISION = re.compile(r"\b(?:postpon\w*|reschedul\w*|updat\w*|amend\w*|adjust\w*|moved|delayed|will now|"
                       r"originally|listing (?:date|time) for spot trading from)\b", re.I)
_EDIT_DATE = re.compile(r"\bupdated?\s*(?:on\s+|[:(]\s*)?(\d{4}-\d{2}-\d{2})"
                        r"(?:\s+(\d{2}:\d{2})\s*\(?UTC\)?)?", re.I)
_PENDING = re.compile(r"\b(?:until further notice|to be (?:confirmed|announced|determined)|TBD|"
                      r"(?:new|updated) (?:launch |start )?time will be (?:shared|announced))\b", re.I)
# Keep inline formatting, but separate terms such as a deposit update and a
# listing update within the same sentence. Binance's older CMS also emits NBSP.
_CLAUSES = re.compile(r"\n\s*\n|\n(?=\d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC\):)|(?<=[.!?;])\s+|"
                      r",\s*(?:and|while|whereas)\s+(?=(?:the )?[^,]{0,40}"
                      r"\b(?:listing (?:date|time)|deposits?|withdrawals?|transfers?|spot trading))|"
                      r"\s+(?:and|while)\s+(?=(?:withdrawals?|deposits?|transfers?|"
                      r"trading (?:will|begins|opens))\b)", re.I)


def _times(line):
    values = []
    for match in _STAMP.finditer(line):
        date, clock = (match[1], match[2]) if match[1] else (match[4], match[3])
        fmt = "%Y-%m-%d" if date[0].isdigit() else "%B %d %Y"
        try:
            dt = datetime.strptime(date.replace(",", "") + " " + clock, fmt + " %H:%M")
        except ValueError:
            continue
        values.append(dt.isoformat() + "Z")
    return list(dict.fromkeys(values))


def _clauses(soup):
    blocks = soup.select("p, li, h1, h2, h3")
    # Leaf blocks avoid processing text twice in lists of paragraphs.
    blocks = [b for b in blocks if not b.select_one("p, li, h1, h2, h3")] or [soup]
    for block in blocks:
        struck = [block] if block.find_parent(["s", "del", "strike"]) else block.select('s, del, strike, [style*="line-through"]')
        old_times = {stamp for tag in struck for stamp in _times(tag.get_text(" ", strip=True))}
        text = unescape(block.get_text(" ", strip=True)).replace("\xa0", " ")
        edit = _EDIT_DATE.search(text)
        edit_date = (edit[1], edit[2] or "") if edit else None
        for line in _CLAUSES.split(_EDIT_DATE.sub("updated", text)):
            yield " ".join(line.split()), old_times, edit_date


def _matches_market(line, market):
    low = line.lower()
    if market == "Futures":
        return "perpetual contract" in low and (
            _FUTURES_OPEN.search(line) or re.match(r"^\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2}", line))
    if market == "Alpha":
        return "alpha" in low and (_OPEN.search(line) or _ALPHA_OPEN.search(line))
    return (market == "Spot" and not re.search(r"\b(?:alpha|futures|margin|perpetual|trading bots)\b", low)
            and _OPEN.search(line))


def parse_binance_trade_times(soup, ticker, exchange, market, published_at):
    if exchange != "Binance" or market not in {"Spot", "Futures", "Alpha"}:
        return None
    symbol = re.compile(rf"(?<!\w){re.escape(ticker)}(?:USDT|USDC|USD)?(?!\w)", re.I)
    announced, edits, struck = [], [], []
    for line, old_times, edit_date in _clauses(soup):
        if not symbol.search(line) or not _matches_market(line, market):
            continue
        if re.search(r"\b(?:deposit(?:s|ing)?|withdrawals?|transfer(?:s|ring)?|transactions?|"
                     r"prepar(?:e|ation)|trading competition)\b", line, re.I):
            continue
        stamps = _times(line)
        struck.extend(t for t in stamps if t in old_times)
        stamps = [t for t in stamps if t not in old_times]
        if _PENDING.search(line) or (len(stamps) == 1 and re.search(r"\boriginally\b.*\bpostponed\b", line, re.I)):
            edits.append((edit_date, stamps, None))
        elif _REVISION.search(line) and stamps:
            # The English CMS describes original/from before revised/to.
            edits.append((edit_date, stamps[:-1], stamps[-1]))
        elif len(stamps) == 1:
            announced.extend(stamps)

    if market == "Futures":
        # Some notices publish the start only in a contract-by-column table.
        for table in soup.select("table"):
            rows = [[cell.get_text(" ", strip=True) for cell in row.find_all(["td", "th"], recursive=False)]
                    for row in table.select("tr")]
            if not rows or not rows[0] or "perpetual contract" not in rows[0][0].lower():
                continue
            indexes = [i for i, contract in enumerate(rows[0][1:], 1) if symbol.fullmatch(contract)]
            for row in rows[1:]:
                if row and row[0].lower() == "launch time":
                    for index in indexes:
                        if index < len(row):
                            announced.extend(_times(row[index]))

    if not (announced or edits or struck):
        return None
    current = list(dict.fromkeys(t for t in announced if t not in struck))
    history = struck.copy()
    if edits:
        # Some notes are prepended, others appended. Use editorial dates or
        # the explicit old -> new relationships, never the trading dates.
        if all(e[0] for e in edits):
            edits.sort(key=lambda e: e[0])
        elif len(edits) > 1 and edits[1][2] in edits[0][1]:
            edits.reverse()
        history.extend(current)
        for _, old, new in edits:
            history.extend(old)
            if new:
                history.append(new)
        latest = edits[-1][2]
        current = [latest] if latest else []
    previous = list(dict.fromkeys(t for t in history if t not in current))
    return {"current": current, "previous": previous}


def binance_index_article(url, ticker, market, published_at, get_json):
    """Some feed messages link to the new-listings catalog instead of the article."""
    parts = urlsplit(url)
    if (parts.hostname not in {"binance.com", "www.binance.com"} or not parts.path.endswith("/support/announcement/list/48")
            or not published_at or market not in {"Futures", "Spot"}):
        return None
    try:
        target = datetime.fromisoformat(published_at.replace("Z", "+00:00")).timestamp() * 1000
    except (ValueError, OverflowError):
        return None
    symbol = re.compile(rf"(?<!\w){re.escape(ticker)}(?:USDT|USDC|USD)?(?!\w)", re.I)
    catalog = "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&catalogId=48"
    # Binary search by publication time. Check page 2 directly for recent notices.
    page, first, last = 1, 1, None
    for _ in range(10):
        result = get_json(f"{catalog}&pageNo={page}&pageSize=50")
        data = result.get("data") if isinstance(result, dict) else None
        categories = data.get("catalogs") if isinstance(data, dict) else None
        if not isinstance(categories, list):
            break
        category = next((c for c in categories if isinstance(c, dict) and c.get("catalogId") == 48), {})
        articles = category.get("articles")
        if not isinstance(articles, list):
            break
        entries = [e for e in articles if isinstance(e, dict) and type(e.get("releaseDate")) is int]
        if not entries:
            break
        hits = []
        for item in entries:
            title, code = item.get("title"), item.get("code")
            if (isinstance(title, str) and isinstance(code, str) and abs(item["releaseDate"] - target) <= 5 * 60_000
                    and symbol.search(title)
                    and ("perpetual contract" in title.lower()) == (market == "Futures")
                    and re.search(r"\bwill launch\b" if market == "Futures" else r"\bwill list\b", title, re.I)
                    and re.fullmatch(r"[a-f0-9]{32}", code)):
                hits.append(item)
        if hits:
            if len(hits) != 1:
                return None
            return f"https://www.binance.com/en/support/announcement/detail/{hits[0]['code']}", hits[0]
        if last is None:
            total = category.get("total")
            if type(total) is not int or total < 1:
                break
            last = (total + 49) // 50
        if target < entries[-1]["releaseDate"]:
            first = page + 1
        elif target > entries[0]["releaseDate"]:
            last = page - 1
        else:
            break
        if first > last:
            break
        page = 2 if page == 1 else (first + last) // 2
    return None


def _alpha_quoted_schedule(post, body, ticker, published, download):
    # The named live confirmation sometimes replies to a separate, unnamed
    # opening schedule. Resolve "today" using the original post's own date.
    if not re.search(rf"\(\s*{re.escape(ticker)}\s*\) is now live on Binance Alpha\b", body.get_text(" ", strip=True), re.I):
        return None
    reply = post.select_one("a.tgme_widget_message_reply[href]")
    link = re.fullmatch(r"https://t\.me/(binance_wallet_announcements/\d+)", reply["href"]) if reply else None
    trade = re.compile(r"\btrade today at (\d{2}):(\d{2})\s*\(UTC\)", re.I)
    if not link or not trade.search(reply.get_text(" ", strip=True)):
        return None
    try:
        page = BeautifulSoup(download(f"https://t.me/s/{link[1]}"), "lxml", from_encoding="utf-8")
        original = page.find(attrs={"data-post": link[1]})
        body = original.select_one(".tgme_widget_message_bubble > .tgme_widget_message_text") if original else None
        stamp = original.select_one(".tgme_widget_message_date time[datetime]") if original else None
        clock = trade.search(body.get_text(" ", strip=True)) if body else None
        if clock and stamp:
            posted = datetime.fromisoformat(stamp["datetime"])
            if posted.tzinfo is not None:
                date = posted.astimezone(timezone.utc).replace(hour=int(clock[1]), minute=int(clock[2]), second=0, microsecond=0)
                if abs(date - published) <= timedelta(days=1):
                    return {"current": [date.isoformat().replace("+00:00", "Z")], "previous": []}
    except (requests.RequestException, ValueError, ParserRejectedMarkup):
        pass
    return None


def binance_trade_time_updates(schedule, ticker, market, published_at, download):
    """Check one official channel page for revisions, or an Alpha token's debut."""
    if market == "Alpha":
        if schedule is not None:
            return schedule
        channel, query = "binance_wallet_announcements", ticker
    elif market in {"Spot", "Futures"} and schedule and schedule["current"]:
        channel, query = "binance_announcements", f"{ticker} postponed"
    else:
        return schedule

    try:
        published = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
        content = download(f"https://t.me/s/{channel}?" + urlencode({"q": query}))
        soup = BeautifulSoup(content, "lxml", from_encoding="utf-8")
    except (requests.RequestException, ValueError, ParserRejectedMarkup):
        return schedule
    for post in soup.select(".tgme_widget_message"):
        if not re.fullmatch(rf"{channel}/\d+", post.get("data-post", ""), re.I):
            continue
        body = post.select_one(".tgme_widget_message_bubble > .tgme_widget_message_text")
        stamp = post.select_one(".tgme_widget_message_date time[datetime]")
        if body is None or stamp is None:
            continue
        try:
            posted = datetime.fromisoformat(stamp["datetime"])
        except ValueError:
            continue
        if posted.tzinfo is None or published.tzinfo is None:
            continue
        if market == "Alpha" and abs(posted - published) > timedelta(days=2):
            continue
        for br in body.select("br"):
            br.replace_with("\n")
        update = parse_binance_trade_times(body, ticker, "Binance", market, posted.isoformat())
        if update is None and market == "Alpha":
            update = _alpha_quoted_schedule(post, body, ticker, published, download)
        if not update:
            continue
        if market == "Alpha":
            # A live feed signal identifies the debut around this date. Reject
            # references to historical listings in subsequent campaigns.
            times = update["current"] or update["previous"]
            if not any(abs(datetime.fromisoformat(t.replace("Z", "+00:00")) - published) <= timedelta(days=2)
                       for t in times):
                continue
            history = schedule["previous"] + schedule["current"] if schedule else []
            schedule = {"current": update["current"],
                        "previous": list(dict.fromkeys(t for t in history + update["previous"] if t not in update["current"]))}
        elif posted >= published - timedelta(minutes=5) and set(update["previous"]).intersection(schedule["current"]):
            current = [t for t in schedule["current"] if t not in update["previous"]] + update["current"]
            previous = [*schedule["previous"], *update["previous"]]
            schedule = {"current": list(dict.fromkeys(current)),
                        "previous": list(dict.fromkeys(t for t in previous if t not in current))}
    return schedule
