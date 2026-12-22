import pytest

from news_panel.coin_listing import coin_listing_headline
from news_panel.signals import parse_signal


@pytest.mark.parametrize("text,expected", [
    ("[UPBIT] $IOTX listed on Upbit (KRW, USDT)", "$IOTX listed on Upbit spot (KRW, USDT)"),
    ("[BITHUMB] $MEME, $QNT listed on Bithumb", "$MEME, $QNT listed on Bithumb spot"),
    ("[BITHUMB] $AHT (MC $4.8M), $CVC (MC $11M) will be delisted from Bithumb",
     "$AHT, $CVC delisted from Bithumb spot"),
    ("[UPBIT] $CVC (MC $11M) will be delisted from Upbit (1/18 15:00)", "$CVC delisted from Upbit spot"),
    ("[COINBASE] BLUE CHIP ($BLUECHIP), Ritual ($RITUAL) added to Coinbase roadmap",
     "$BLUECHIP, $RITUAL added to Coinbase roadmap"),
    ("[COINBASE] Tria (TRIA) listed on Coinbase spot\n14:08:25.094", "$TRIA listed on Coinbase spot\n14:08:25.094"),
    ("[COINBASE] Coinbase Roadmap: Freysa (FAI) Added", "$FAI added to Coinbase roadmap"),
    ("[COINBASE] Assets added to the roadmap today: Bio Protocol (BIO) and Euler (EUL)",
     "$BIO, $EUL added to Coinbase roadmap"),
    ("[COINBASE] Coinbase will add support for Space and Time (SXT) on the Ethereum network (ERC-20 Token)",
     "$SXT listed on Coinbase spot"),
    ("[ROBINHOOD] SNX listed on Robinhood", "$SNX added to Robinhood assets"),
    ("[BINANCE] Binance Will List Genius Terminal ($GENIUS) and OpenGradient ($OPG) with Seed Tag Applied",
     "$GENIUS, $OPG listed on Binance spot"),
    ("[BINANCE] Binance Will List 牛来 (牛来) with Seed Tag Applied", "$牛来 listed on Binance spot"),
    ("[BINANCE] Binance Will List RWUSD and Introduce RWUSD Zero Trading Fee Promotion", "$RWUSD listed on Binance spot"),
    ("[BINANCE] Binance Will Delist $GLMR, $GNS, $HEI, $MOVR on 2026-12-22",
     "$GLMR, $GNS, $HEI, $MOVR delisted from Binance spot"),
    ("[BINANCE] Binance Futures Will Launch USDⓈ-Margined $ZEST and $BTW Perpetual Contracts (2026-06-04)",
     "$ZEST, $BTW listed on Binance futures"),
    ("[BINANCE] Binance Futures Will Delist $PTB and $MITO USDⓈ-M Perpetual Contracts (2026-10-23)",
     "$PTB, $MITO delisted from Binance futures"),
    ("[BINANCE] Binance Futures Will Delist USDⓈ-M $AERGO Perpetual Contract (2026-07-24)",
     "$AERGO delisted from Binance futures"),
])
def test_coin_listing_headlines(text, expected):
    row = parse_signal(coin_listing_headline(text), "all")
    assert row and row == parse_signal(expected, "all")


def test_coin_listing_pair_quotes_and_original_positions():
    text = "[BINANCE] Binance Futures Will Launch USDⓈ-Margined $IP and IPUSDC and BTCUSDT Perpetual Contracts"
    row = parse_signal(coin_listing_headline(text), 2)
    assert row["ticker_count"] == 2 and row["ticker_position"] == 2
    assert (row["ticker"], row["currency"]) == ("BTC", "USDT")


@pytest.mark.parametrize("text", [
    "[BINANCE] Binance Futures Will Delist Multiple $USDⓈ-$M Perpetual Contracts",
    "[BINANCE] Binance Will Extend the Monitoring Tag to Include $ACT, $BLUR, $PIVX & $QKC on 2026-06-18",
    "[BINANCE] Binance Futures Will Launch Multiple TradFi USDⓈ-Margined Perpetual Contracts (2026-12-23): $INTC",
    "[BINANCE] Binance Futures Will Launch USDⓈ-Margined $PREDICT Perpetual Contract Pre-Market Trading (2026-10-25)",
    "[UPBIT] $X listed on Bithumb",
    "[UPBIT] $X listed on Upbit (EUR)",
    "[BYBIT] $STRN listed on Bybit Futures",
    "Update\n[COINBASE] Token ($TOK) listed on Coinbase spot",
])
def test_coin_listing_ignores_unsupported_announcements(text):
    assert parse_signal(coin_listing_headline(text)) is None
