"""Translate @coin_listing's tagged announcements into Wirelog signal headlines."""

import re


# The first capture contains only the named assets. Keep dates, market caps
# and contract labels such as "$USDⓈ-$M" out of the list of tickers.
_HEADLINES = (
    (r"\[UPBIT\] (.+) listed on Upbit( \([A-Z, ]+\))?", r"listed on Upbit spot\2"),
    (r"\[BITHUMB\] (.+) listed on Bithumb", "listed on Bithumb spot"),
    (r"\[UPBIT\] (.+) will be delisted from Upbit(?: \([\d/: ]+\))?", "delisted from Upbit spot"),
    (r"\[BITHUMB\] (.+) will be delisted from Bithumb", "delisted from Bithumb spot"),
    (r"\[ROBINHOOD\] (.+) listed on Robinhood", "added to Robinhood assets"),
    (r"\[ROBINHOOD\] New Listing: (.+)", "added to Robinhood assets"),
    (r"\[COINBASE\] (.+) (added to Coinbase roadmap|listed on Coinbase (?:spot|futures))", r"\2"),
    (r"\[COINBASE\] (.+) (?:will be )?(delisted from Coinbase (?:spot|futures))", r"\2"),
    (r"\[COINBASE\] Coinbase Roadmap: (.+) Added", "added to Coinbase roadmap"),
    (r"\[COINBASE\] Assets added to the roadmap today: (.+)", "added to Coinbase roadmap"),
    (r"\[COINBASE\] Coinbase will add support for (.+?) on the .+ network.*", "listed on Coinbase spot"),
    (r"\[BINANCE\] Binance Will List (.+?)(?: with Seed Tag Applied| and Introduce .+ Promotion)?",
     "listed on Binance spot"),
    (r"\[BINANCE\] Binance Will Delist (.+?) on \d{4}-\d{2}-\d{2}", "delisted from Binance spot"),
    (r"\[BINANCE\] Binance Futures Will Launch USDⓈ-Margined (.+) Perpetual Contracts?(?: \([\d-]+\))?",
     "listed on Binance futures"),
    (r"\[BINANCE\] Binance Futures Will Delist (?:USDⓈ-M(?:argined)? )?(.+?)(?: USDⓈ-M)? "
     r"Perpetual Contracts?(?: \([\d-]+\))?", "delisted from Binance futures"),
)
_SEPARATOR = r"(?:, *(?:and )?| (?:and|&) )"
_NAMED = r"[^(),]+ \((\$?[^\s(),]+)\)"


def _tickers(assets):
    # A name may itself contain "and", e.g. Space and Time (SXT).
    if re.fullmatch(rf"{_NAMED}(?:{_SEPARATOR}{_NAMED})*", assets):
        return re.findall(_NAMED, assets)
    return re.split(_SEPARATOR, assets)


def coin_listing_headline(text):
    """Return a headline for parse_signal, preserving the original body for quote detection."""
    headline, _, body = text.strip().partition("\n")
    headline = " ".join(headline.split())
    for pattern, notice in _HEADLINES:
        match = re.fullmatch(pattern, headline)
        if not match:
            continue
        assets = re.sub(r" \(MC \$[\d.]+[KMBT]?\)", "", match[1])
        symbols = []
        futures = notice.endswith("Binance futures")
        for symbol in _tickers(assets):
            # Older posts omit the dollar sign. Binance also spells out pairs.
            if futures and not symbol.startswith("$"):
                pair = re.fullmatch(r"(.+)(USDT|USDC)", symbol)
                if not pair:
                    return ""
                symbol = pair[1]
            if not re.fullmatch(r"\$?[^\s$,()]+", symbol):
                return ""
            symbols.append("$" + symbol.removeprefix("$"))
        if futures:
            body = assets + "\n" + body
        return f"{', '.join(symbols)} {match.expand(notice)}\n{body}".rstrip()
    return ""
