"""Korean spot listing schedules. Both publishers announce local times in KST."""
import re
from datetime import datetime, timedelta, timezone

from bs4 import Comment, NavigableString


KST = timezone(timedelta(hours=9))
SYMBOL = r"[A-Z0-9][A-Z0-9]*"
TRADE = r"거래\s*(?:지원\s*)?(?:개시|시작|오픈)(?:\s*(?:시점|시간|일시))?"
SCHEDULE_LINE = re.compile(rf"(?:[-*•]\s*)?(?:(기존|변경된|변경)\s*)?{TRADE}\s*[:：]\s*(.*)")
PENDING = re.compile(r"추후|별도\s*(?:공지|안내)|미정|연기")
SECTION = re.compile(r"\[\s*[^\]]*?\((" + SYMBOL + r")\)\s*거래\s*지원\s*\]")
DATE_OR_TIME = re.compile(
    r"(?<!\d)(?:(?P<year>20\d\d)\s*(?:[-./]|년)\s*)?(?P<month>\d{1,2})\s*"
    r"(?:월\s*|[-./])(?P<day>\d{1,2})(?:\s*일)?(?!\d)"
    r"|(?<!\d)(?:(?P<period>오전|오후)\s*)?(?P<hour>\d{1,2})\s*"
    r"(?::\s*(?P<minutes>\d{2})(?!\d)|시(?!간)(?:\s*(?P<kr_minutes>\d{1,2})\s*분)?)"
)


def _text(root, *, collapse_whitespace=False):
    """Keep Markdown line breaks and DOM block boundaries, joining inline markup."""
    if isinstance(root, NavigableString):
        if isinstance(root, Comment):
            return ""
        return re.sub(r"\s+", " ", root) if collapse_whitespace else str(root)
    if root.name in {"script", "style", "table", "head"}:
        return ""
    if root.name in {"br", "hr"}:
        return "\n"
    body = "".join(_text(child, collapse_whitespace=collapse_whitespace) for child in root.children)
    if root.name in {"s", "del", "strike"} or "line-through" in root.get("style", ""):
        return f"~~{body}~~"
    if root.name in {"p", "div", "li", "h1", "h2", "h3", "h4", "section", "article"}:
        return f"\n{body}\n"
    return body


def _schedule_values(value, published_at, *, channel_title=False):
    try:
        publication = datetime.fromisoformat(published_at)
        if publication.tzinfo is None:
            return []
        date = publication.astimezone(KST).date()
    except (ValueError, TypeError):
        return []
    stamps = []
    last_end = 0
    period = None
    if "익일" in value or "내일" in value:
        date += timedelta(days=1)
    for match in DATE_OR_TIME.finditer(value):
        if match["month"]:
            period = None
            month = int(match["month"])
            year = int(match["year"] or (date.year + (date.month == 12 and month == 1)))
            try:
                date = date.replace(year=year, month=month, day=int(match["day"]))
            except ValueError:
                return []
            continue
        hour = int(match["hour"])
        minute = int(match["minutes"] or match["kr_minutes"] or 0)
        if match["period"]:
            if not 1 <= hour <= 12:
                return []
            period = match["period"]
        if period and 1 <= hour <= 12:
            hour = hour % 12 + (12 if period == "오후" else 0)
        elif channel_title and 1 <= hour <= 12 and not match["hour"].startswith("0"):
            # Some updates omit AM/PM ("opening at 2:30"). Use the time only
            # when exactly one interpretation is still ahead on the post date.
            now = publication.astimezone(KST)
            candidates = [h for h in (hour % 12, hour % 12 + 12)
                          if (h, minute) >= (now.hour, now.minute)]
            if date != now.date() or len(candidates) != 1:
                return [None]
            hour = candidates[0]
        try:
            stamp = datetime(date.year, date.month, date.day, hour, minute, tzinfo=KST)
        except ValueError:
            return []
        stamps.append(stamp.astimezone(timezone.utc).isoformat().replace("+00:00", "Z"))
        last_end = match.end()
    if PENDING.search(value[last_end:]) or (stamps and value[:last_end].count("~~") % 2):
        stamps.append(None)
    return stamps


def _result(history):
    if not history:
        return None
    current = history[-1]
    return {"current": [current] if current else [],
            "previous": list(dict.fromkeys(t for t in history[:-1] if t and t != current))}


def _upbit(soup, ticker, published_at):
    # The market table remains at the bottom of the notice after updates.
    # Use its explicit trading column and collect tickers to scope update headings.
    originals = []
    assets = set()
    for table in soup.select("table"):
        rows = table.select("tr")
        if not rows:
            continue
        headers = [c.get_text(" ", strip=True) for c in rows[0].find_all(["th", "td"])]
        trade = next((i for i, h in enumerate(headers) if re.fullmatch(TRADE, h)), None)
        asset = next((i for i, h in enumerate(headers) if re.fullmatch(r"디지털\s*자산", h)), None)
        if trade is None or asset is None:
            continue
        for row in rows[1:]:
            cells = row.find_all(["td", "th"], recursive=False)
            if len(cells) <= max(trade, asset):
                continue
            name = cells[asset].get_text(" ", strip=True)
            symbols = re.findall(rf"\(({SYMBOL})\)", name) or re.findall(rf"^{SYMBOL}$", name)
            assets.update(symbols)
            if ticker in symbols:
                originals.extend(_schedule_values(_text(cells[trade]), published_at))

    # Upbit prepends revision blocks, each listing the previous time before its replacement.
    changes = []
    applies = assets == {ticker}
    for line in _text(soup).splitlines():
        line = line.strip()
        if line.startswith("---") or "업데이트 일자" in line:
            applies = assets == {ticker}
        label = SCHEDULE_LINE.fullmatch(line)
        if label and label[1] and applies:
            values = _schedule_values(label[2], published_at)
            if label[1] == "기존" or not changes:
                changes.append([])
            changes[-1].extend(values)
        elif "거래지원" in line and "변경" in line:
            named = set(re.findall(rf"(?<![A-Za-z0-9])({SYMBOL})(?![A-Za-z0-9])", line))
            if named:
                applies = ticker in named
    history = originals + [value for change in reversed(changes) for value in change]
    return _result(history)


def _bithumb(soup, ticker, published_at):
    lines = [line.strip() for line in _text(soup, collapse_whitespace=True).splitlines()]
    assets = {match[1] for line in lines if (match := SECTION.search(line))}
    if not assets:
        for heading in soup.select("h2"):
            assets.update(re.findall(rf"\(({SYMBOL})\)", heading.get_text(" ", strip=True)))
    applies = assets == {ticker}
    blocks = []
    for line in lines:
        section = SECTION.search(line)
        if section:
            applies = section[1] == ticker
        elif applies:
            label = SCHEDULE_LINE.fullmatch(line)
            if label:
                values = _schedule_values(label[2], published_at)
                if values:
                    blocks.append(values)
            elif re.search(TRADE + r"(?:이|가)?\s*연기되었", line):
                blocks.append([None])
    # The original asset section follows any updates; inline arrows run oldest first.
    return _result([value for block in reversed(blocks) for value in block])


def parse_korean_trade_times(soup, ticker, exchange, published_at):
    if exchange == "Upbit":
        return _upbit(soup, ticker, published_at)
    if exchange == "Bithumb":
        return _bithumb(soup, ticker, published_at)
    return None


def bithumb_channel_trade_times(soup, notice_url, ticker):
    """Read the exact notice's dated trade-opening updates from Bithumb's channel."""
    entries = []
    for post in soup.select(".tgme_widget_message"):
        body = post.select_one(".tgme_widget_message_text")
        when = post.select_one(".tgme_widget_message_date time[datetime]")
        if not body or not when or not body.find("a", href=notice_url):
            continue
        title = _text(body).split(notice_url, 1)[0].strip()
        # Example suffix: (SANC 거래 오픈 오후 6시, SQD 거래 오픈 오후 7시 예정).
        suffix = re.search(r"\(([^()]*(?:거래\s*(?:개시|오픈))[^()]*)\)\s*$", title)
        if not suffix:
            continue
        assets = set(re.findall(rf"\(({SYMBOL})\)", title[:suffix.start()]))
        for match in re.finditer(rf"(?:({SYMBOL}(?:\s*,\s*{SYMBOL})*)\s+)?{TRADE}\s*"
                                 rf"(.*?)(?=,\s*{SYMBOL}\b|$)", suffix[1]):
            named = {v.strip() for v in match[1].split(",")} if match[1] else set()
            if ticker in named or (not named and assets == {ticker}):
                values = _schedule_values(match[2], when["datetime"], channel_title=True)
                if not values and "변경" in match[2]:
                    values = [None]
                entries.extend(values)
    return _result(entries)


def bithumb_preview_trade_times(soup, notice_url, ticker, published_at):
    """Read Bithumb's own (possibly truncated) description in an exact-link preview."""
    for link in soup.select("a.tgme_widget_message_link_preview[href]"):
        if link["href"] != notice_url:
            continue
        title = link.select_one(".link_preview_title")
        description = link.select_one(".link_preview_description")
        if not title or not description:
            continue
        content = description.get_text(" ", strip=True)
        # Telegram collapses field boundaries into spaces. A full date and the
        # end of the trade field must both be visible in the cached excerpt.
        assets = set(re.findall(rf"\(({SYMBOL})\)", title.get_text(" ", strip=True)))
        applies = assets == {ticker}
        for section in re.split(r"(\[[^\]]+\])", content):
            header = SECTION.fullmatch(section)
            if header:
                applies = header[1] == ticker
                continue
            if not applies:
                continue
            trade = re.search(TRADE + r"\s*[:：]\s*((?:(?![가-힣]\s*[:：]).)+?)(?=기준가\s*[:：]|※|예정\s*$)", section)
            if trade and re.match(r"20\d\d[-./년]", trade[1]):
                values = _schedule_values(trade[1], published_at)
                if values:
                    return _result(values)
    return None
