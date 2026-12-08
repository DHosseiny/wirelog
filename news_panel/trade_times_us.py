"""Scheduled spot openings in Coinbase and Robinhood announcement text."""
import re
from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from bs4 import NavigableString


_MONTHS = "jan feb mar apr may jun jul aug sep oct nov dec".split()
_MONTH = r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)"
_DAY = r"\d{1,2}(?:st|nd|rd|th)?"
_DATE = re.compile(rf"\b(?:({_MONTH})\.?\s+({_DAY})|({_DAY})\s+({_MONTH})\.?)(?:,?\s+(\d{{4}}))?\b", re.I)
_ZONE = r"Pacific Time|Eastern Time|PDT|PST|EDT|EST|PT|ET|UTC|GMT"
_CLOCK = re.compile(rf"\b(\d{{1,2}})(?::([0-5]\d))?\s*(AM|PM)?\s*({_ZONE})\b", re.I)
_BARE_CLOCK = re.compile(r"\b(?:\d{1,2}(?::[0-5]\d)?\s*(?:AM|PM)|\d{1,2}:[0-5]\d)\b", re.I)
_LOWER_BOUND = re.compile(r"\b(?:(?:on|at) or after|no earlier than|not before|at the earliest|or later)\b", re.I)
_OPENING = re.compile(
    r"\b(?:spot trading|trading|(?:the )?opening of (?:our |the )?[\w$ /,&-]{1,100}trading pairs?)"
    r"(?: (?:for|on|in) [\w$ ()/,&-]{1,100}?)? "
    r"(?:(?:is (?:expected|scheduled) to|will(?: now)?|was (?:originally )?scheduled to) )?"
    r"(?:begin|open|start|launch|go live)s?\b", re.I)
_DELAY = re.compile(
    r"\b(?:delay(?:ing)? (?:the )?launch of|(?:spot trading|trading|launch)"
    r"(?: (?:for|of) [\w$ ()-]{1,65}?)? (?:has been|is|was|will be) (?:delayed|postponed|rescheduled))\b", re.I)
_TRANSFER = re.compile(r"\b(?:deposits?|withdrawals?|transfers?|transactions?|maintenance|auction)\b", re.I)
_SYMBOL = re.compile(r"\b[A-Z][A-Z0-9]*\b")
_NON_ASSETS = {"AM", "PM", "PT", "PST", "PDT", "ET", "EST", "EDT", "GMT", "UTC", "US", "UPDATE", "UPDATED"}


def _belongs_to(text, ticker):
    text = re.sub(r"(?<=\w)[-/](?:USD[CT]?|EUR|BTC|GBP)\b", "", text)
    symbols = set(_SYMBOL.findall(text)) - _NON_ASSETS
    return not symbols or bool(re.search(rf"(?<!\w){re.escape(ticker)}(?!\w)", text))


def _day(text, reference):
    match = _DATE.search(text)
    if match:
        month = _MONTHS.index((match[1] or match[4])[:3].lower()) + 1
        day = int(re.match(r"\d+", match[2] or match[3])[0])
        years = [int(match[5])] if match[5] else range(reference.year - 1, reference.year + 2)
        dates = []
        for year in years:
            try:
                dates.append(date(year, month, day))
            except ValueError:
                pass
        return min(dates, key=lambda dt: abs(dt - reference), default=None)
    relative = re.search(r"\b(today|tomorrow)\b", text, re.I)
    if relative:
        return reference + timedelta(days=relative[1].lower() == "tomorrow")
    return None


def _stamp(text, date_context, posted, qualifiers, shared_zone=None):
    clock = _CLOCK.search(text)
    if not clock and shared_zone:
        bare = _BARE_CLOCK.search(text)
        if bare:
            clock = _CLOCK.fullmatch(f"{bare[0]} {shared_zone}")
    if not clock:
        return None
    hour, minute = int(clock[1]), int(clock[2] or 0)
    if clock[3]:
        if not 1 <= hour <= 12:
            return None
        hour = hour % 12 + 12 * (clock[3].upper() == "PM")
    elif not clock[2] or hour > 23:
        return None
    zone = clock[4].upper()
    if zone in {"PT", "PACIFIC TIME", "ET", "EASTERN TIME"}:
        tz = ZoneInfo("America/Los_Angeles" if zone in {"PT", "PACIFIC TIME"} else "America/New_York")
    else:
        offsets = {"PST": -8, "PDT": -7, "EST": -5, "EDT": -4, "UTC": 0, "GMT": 0}
        tz = timezone(timedelta(hours=offsets[zone]))
    reference = posted.astimezone(tz).date()
    day = _day(text, reference) or _day(date_context, reference)
    if day:
        local = datetime(day.year, day.month, day.day, hour, minute, tzinfo=tz)
        value = local.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
        if _LOWER_BOUND.search(text):
            qualifiers[value] = "on_or_after"
        return value
    return None


def _paragraphs(soup):
    for node in soup.select("p, li") or [soup]:
        if not node.find("br"):
            yield node.get_text(" ", strip=True)
            continue
        # A blog subheading can repeat several revision paragraphs, split by
        # line breaks. Inline bold and asset links are part of each paragraph.
        parts = []
        for item in node.descendants:
            if item.name == "br":
                yield " ".join(parts)
                parts.clear()
            elif isinstance(item, NavigableString):
                parts.append(str(item))
        yield " ".join(parts)


def parse_us_trade_times(soup, ticker, exchange, market, published_at):
    if exchange not in {"Coinbase", "Robinhood"} or (exchange == "Coinbase" and market != "Spot"):
        return None
    posted = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
    updates, originals = [], []
    qualifiers = {}
    date_context = ""
    for paragraph in _paragraphs(soup):
        block = " ".join(paragraph.split())
        if not _belongs_to(block, ticker):
            date_context = ""
            continue
        is_update = bool(re.match(r"Updated?\b", block, re.I))
        if is_update:
            date_context = ""
        for sentence in re.split(r"[.;!?](?:\s+|$)", block):
            opening = _OPENING.search(sentence)
            delay = _DELAY.search(sentence)
            if not (opening or delay):
                continue
            event = opening or delay
            # A bare prior mention (e.g. "trading on Coinbase") can precede
            # "transfers will begin". Only the verb's trading subject counts.
            lead = re.split(r"\b(?:and|but|while|before|after)\b|[,;:]", sentence[:event.start()], flags=re.I)[-1]
            subject = f"{lead} {event[0]}"
            after = sentence[event.end():]
            if event[0].lower().endswith("launch of") or re.match(r"\s+for\b", after, re.I):
                subject += re.split(r"\b(?:on|from|at|until|due|before|after)\b|[,;:]", after, flags=re.I)[0]
            if _TRANSFER.search(event[0]) or not _belongs_to(subject, ticker):
                date_context = ""
                continue
            # The date may be in the first "will go live" sentence, with
            # the zoned clock in the following pair-opening sentence.
            detail = _TRANSFER.split(after, maxsplit=1)[0]
            if "from " in detail.lower():
                parts = re.split(r"\s+(?:to|until)\s+", detail, maxsplit=1, flags=re.I)
                if len(parts) == 2:
                    old, new = parts
                    shared_clock = _CLOCK.search(detail)
                    zone = shared_clock[4] if shared_clock else None
                    old_stamp = _stamp(old, f"{new} {date_context}", posted, qualifiers, zone)
                    if old_stamp:
                        originals.append(old_stamp)
                    updates.append(_stamp(new, f"{old} {date_context}", posted, qualifiers, zone))
                    continue
            value = _stamp(detail, date_context, posted, qualifiers)
            if value:
                (updates if is_update or delay else originals).append(value)
            elif delay:
                updates.append(None)
            if _DATE.search(detail) or re.search(r"\b(?:today|tomorrow)\b", detail, re.I):
                date_context = detail
    history = list(dict.fromkeys(updates + originals))
    if history:
        result = {"current": [history[0]] if history[0] else [],
                  "previous": [value for value in reversed(history[1:]) if value]}
        if qualifiers:
            result["qualifiers"] = qualifiers
        return result
    return None
