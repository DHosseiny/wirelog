import pytest
from bs4 import BeautifulSoup

from news_panel.trade_times_us import parse_us_trade_times


def parse(html, ticker="PEARL", published_at="2026-11-12T20:08:41Z", exchange="Coinbase", market="Spot"):
    return parse_us_trade_times(BeautifulSoup(html, "lxml"), ticker, exchange, market, published_at)


@pytest.mark.parametrize("ticker,date,posted,expected", [
    ("PEARL", "13 November 2026", "2026-11-12T20:08:41Z", "2026-11-13T17:00:00Z"),
    ("GEOD", "23 June 2026", "2026-06-22T18:00:00Z", "2026-06-23T16:00:00Z"),
])
def test_coinbase_pair_opening_uses_trading_date_and_pacific_daylight_rules(ticker, date, posted, expected):
    # CoinbaseAssets/2120972067927458269 and CoinbaseMarkets/2069085452951294269.
    html = (f"<p>Spot trading for {ticker} will go live on {date}. "
            f"The opening of our {ticker}-USD trading pair will begin on or after 9AM PT, "
            "if liquidity conditions are met.</p>")
    assert parse(html, ticker, posted) == {"current": [expected], "previous": [],
                                          "qualifiers": {expected: "on_or_after"}}


def test_coinbase_delays_in_newest_first_order_with_shared_original():
    # Coinbase Pro's SHIB, KEEP and CHZ article prepends SHIB-only revisions.
    # The update metadata and deposit dates are distinct from the opening dates.
    html = """<p>Updated on September 8 at 1 PM ET: Transfers for SHIB are enabled.
        Trading will begin on or after 9AM PT on Thursday September 9.<br>
        Updated on June 16: We will temporarily delay the launch of SHIB.<br>
        Transfer CHZ, KEEP and SHIB on June 15. Trading will begin no earlier than
        9AM Pacific Time (PT) Thursday June 17.</p>"""
    posted = "2021-06-15T12:00:00Z"
    assert parse(html, "SHIB", posted) == {
        "current": ["2021-09-09T16:00:00Z"], "previous": ["2021-06-17T16:00:00Z"],
        "qualifiers": {"2021-09-09T16:00:00Z": "on_or_after", "2021-06-17T16:00:00Z": "on_or_after"}}
    assert parse(html, "KEEP", posted) == {"current": ["2021-06-17T16:00:00Z"], "previous": [],
                                           "qualifiers": {"2021-06-17T16:00:00Z": "on_or_after"}}


def test_postponed_until_further_notice_and_multiple_stale_times():
    html = """<p>Updated Friday: Trading for PEARL has been delayed. Transfers start May 24 at 12 PM PT.</p>
        <p>Update on May 21: Trading for PEARL will now begin May 24 at 8 AM PT.</p>
        <p>Original language: Trading for PEARL will begin May 24 at 9 AM PT.</p>"""
    assert parse(html, published_at="2026-05-20T12:00:00Z") == {
        "current": [], "previous": ["2026-05-24T16:00:00Z", "2026-05-24T15:00:00Z"]}


@pytest.mark.parametrize("html,exchange,market", [
    ("Assets added to the roadmap today: Pearl (PEARL).", "Coinbase", None),
    ("Trading for PEARL will open on 13 November 2026 later today.", "Coinbase", "Spot"),
    ("You can generate a deposit address for PEARL where trading is supported. "
     "Transfers begin November 13 at 9AM PT.", "Coinbase", "Spot"),
    ("Trading for PEARL will begin after deposits open on November 13 at 9AM PT.", "Coinbase", "Spot"),
    ("Trading on Coinbase is pending and transfers will begin November 13 at 9 AM PT.", "Coinbase", "Spot"),
    ("Trading for AXIS will open November 13 at 9 AM PT.", "Coinbase", "Spot"),
    ("A roadmap update with a scheduled BTC-USD trading pair. "
     "The opening of our BTC-USD trading pair will begin November 13 at 9 AM PT.", "Coinbase", None),
    ("Trading starts for PEARL on Robinhood Unconfirmed. Detected on Nov 12 at 9 AM PT.", "Robinhood", None),
])
def test_only_a_timed_spot_opening_is_returned(html, exchange, market):
    assert parse(html, exchange=exchange, market=market) is None


def test_relative_day_uses_publication_date_in_announced_zone():
    assert parse("Trading for PEARL will begin tomorrow at 9 AM PT.", published_at="2026-11-13T01:00:00Z") == {
        "current": ["2026-11-13T17:00:00Z"], "previous": []}


def test_deposits_before_trading_and_delay_only_for_other_asset():
    html = """<p>Updated: Deposits for PEARL are enabled but trading for AXIS was postponed
        until November 13 at 11 AM PT.</p>
        <p>Deposits open November 12 at 9 AM PT before trading starts November 13 at 10 AM PT
        and transactions open November 14 at 8 AM PT.</p>"""
    assert parse(html) == {"current": ["2026-11-13T18:00:00Z"], "previous": []}


def test_postponement_shares_explicit_day_and_zone_between_two_clocks():
    html = "Trading for PEARL was postponed from 9 AM to 10 AM PT on November 13."
    assert parse(html) == {"current": ["2026-11-13T18:00:00Z"], "previous": ["2026-11-13T17:00:00Z"]}
