import re


# Restrict free-text market labels and concatenated contract names to known
# quotes. A written trading pair also identifies less common quote symbols.
_QUOTE = r"(?:KRW|BTC|USDT|USDC|USD|ETH|BNB|FDUSD|EUR|GBP|TRY|BRL|JPY|AUD|원화)"
_QUOTE_LIST = rf"{_QUOTE}(?:(?:\s*[,·]\s*(?:and\s+)?|\s+and\s+){_QUOTE})*"
_LABEL = re.compile(
    rf"(?:\b(?:markets?|pairs?|quote(?: (?:asset|currenc(?:y|ies)))?|currenc(?:y|ies))|마켓)\s*[:：]\s*"
    rf"(?P<label>{_QUOTE_LIST})(?![A-Z0-9])"
    rf"|(?<![A-Z0-9])(?P<market>{_QUOTE_LIST})\s*(?:\bmarkets?\b|마켓)",
    re.IGNORECASE,
)
_OTHER_PAIR = re.compile(rf"(?<!\w)\w+[ \t]*[/_-][ \t]*(?i:{_QUOTE})\b")


def listing_currency(text, ticker, other_tickers=()):
    """Return the quote symbols stated for the displayed asset, in source order."""
    if not text:
        return None
    text = re.sub(r"https?://\S+", "", text, flags=re.IGNORECASE)
    if re.fullmatch(_QUOTE_LIST, text.strip(), re.IGNORECASE):
        codes = re.findall(_QUOTE, text, re.IGNORECASE)
        return _format_quotes(code for code in codes if code.casefold() != ticker.casefold())
    asset = re.escape(ticker)
    pair = re.compile(
        rf"(?<!\w)(?i:{asset})(?:[ \t]*/[ \t]*(?P<pair>(?i:{_QUOTE})|[A-Z][A-Z0-9]{{1,9}})"
        rf"|(?:[ \t]*[-_][ \t]*)?(?P<symbol>(?i:{_QUOTE})))\b"
    )
    quotes = [match["pair"] or match["symbol"] for match in pair.finditer(text)]
    if not quotes:
        # A multi-asset notice may give different markets to each asset.
        for clause in re.split(r"[.。;\n]", text):
            label = _LABEL.search(clause)
            if not label or _OTHER_PAIR.search(clause):
                continue
            prefix = clause[:label.start()]
            context = prefix + " " + clause[label.end():]
            assigned = re.search(r"(?<!\w)([A-Z][A-Z0-9]*)\s*:\s*$", prefix)
            if assigned and assigned[1].casefold() != ticker.casefold():
                continue
            symbols = set(re.findall(r"\w+", context.casefold()))
            if ticker.casefold() not in symbols and any(coin.casefold() in symbols for coin in other_tickers):
                continue
            quotes = re.findall(_QUOTE, label["label"] or label["market"], flags=re.IGNORECASE)
            break
    return _format_quotes(quotes)


def _format_quotes(quotes):
    return ", ".join(dict.fromkeys("KRW" if q == "원화" else q.upper() for q in quotes)) or None
