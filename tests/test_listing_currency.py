import pytest

from news_panel.listing_currency import listing_currency


@pytest.mark.parametrize("text,ticker,expected", [
    ("케이젠(KGEN), 플레어(FLR) 신규 거래지원 안내 (BTC, USDT 마켓)", "KGEN", "BTC, USDT"),
    ("파이트(FIGHT) 원화 마켓 추가", "FIGHT", "KRW"),
    ("Markets: krw, btc and usdt", "TOK", "KRW, BTC, USDT"),
    ("Trading pairs: BTC, USDT", "TOK", "BTC, USDT"),
    (" krw, btc, usdt ", "TOK", "KRW, BTC, USDT"),
    ("New pairs: ONE/USDC, TWO/USDT, ONE/USDC, ONE/PLN", "ONE", "USDC, PLN"),
    ("Futures will launch 哈基米USDT perpetual", "哈基米", "USDT"),
    ("BTC rebates on deposits. Read https://example.com/TOK/USDT", "TOK", None),
    ("The ON-chain update includes BTC and USDT fees", "ON", None),
    ("Launch NEWTOK/USDT", "TOK", None),
    ("TWO: BTC market. ONE: USD market.", "ONE", "USD"),
    ("TWO/USDT has launched on the USDT market", "ONE", None),
    ("TWO/USDT market", "ONE", None),
])
def test_listing_currency(text, ticker, expected):
    assert listing_currency(text, ticker) == expected


def test_currency_label_for_another_listed_ticker():
    assert listing_currency("TWO launches on the BTC market.", "ONE", ["TWO"]) is None
