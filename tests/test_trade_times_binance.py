import pytest
import requests
from bs4 import BeautifulSoup

from news_panel.trade_times_binance import binance_index_article, binance_trade_time_updates, parse_binance_trade_times


def parse(html, ticker, market):
    return parse_binance_trade_times(BeautifulSoup(html, "lxml"), ticker, "Binance", market, "2026-10-29T11:48:54Z")


def test_spot_ignores_transfer_and_algo_times():
    html = """<p>Binance will list Monad (MON) and open trading for the following spot trading pairs at
    <b>2026-12-02 10:00 (UTC)</b>.</p><p>Users can start depositing MON in preparation for trading.</p>
    <p>Withdrawals will open at 2026-12-03 10:00 (UTC).</p><p>Spot Algo Orders for MON will be enabled at
    2026-12-02 11:00 (UTC).</p>"""
    assert parse(html, "MON", "Spot") == {"current": ["2026-12-02T10:00:00Z"], "previous": []}
    assert parse(html, "ON", "Spot") is None
    assert parse(html, "MON", "Alpha") is None


def test_update_history_in_reverse_order_with_deposit_updates_in_same_sentence():
    # Binance's FORM rebrand article lists two revisions newest first.
    html = """<p>Binance will open trading for the FORM/USDT trading pair at 2025-03-19 08:00 (UTC).</p>
    <p>This announcement was updated on 2025-03-19 to further adjust the FORM deposit opening time from
    2025-03-19 12:00 (UTC) to 2025-03-19 07:00 (UTC), and the FORM listing time for Spot Trading from
    2025-03-19 13:00 (UTC) to 2025-03-19 08:00 (UTC).</p>
    <p>This announcement was updated to adjust the FORM deposit opening date from 2025-03-21 12:00 (UTC)
    to 2025-03-19 12:00 (UTC), and the FORM listing date for Spot Trading from 2025-03-21 13:00 (UTC)
    to 2025-03-19 13:00 (UTC).</p>"""
    schedule = parse(html, "FORM", "Spot")
    assert schedule["current"] == ["2025-03-19T08:00:00Z"]
    assert schedule["previous"] == ["2025-03-21T13:00:00Z", "2025-03-19T13:00:00Z"]


def test_newest_first_notes_with_single_replacements_and_earlier_reopening():
    html = """<p>Binance will list ONE and open trading at 2026-10-25 16:00 (UTC).</p>
    <p>Updated on 2026-10-25 08:15 (UTC): ONE trading will now begin at 2026-10-25 12:00 (UTC).</p>
    <p>Updated on 2026-10-24: the ONE trading start time is postponed until further notice.</p>
    <p>Updated on 2026-10-23: the ONE trading start time is postponed to 2026-10-25 18:00 (UTC).</p>"""
    assert parse(html, "ONE", "Spot") == {"current": ["2026-10-25T12:00:00Z"],
                                          "previous": ["2026-10-25T16:00:00Z", "2026-10-25T18:00:00Z"]}
    assert parse("<p>The transaction window for ONE in preparation for its trading start "
                 "opens at 2026-10-25 07:00 (UTC).</p>", "ONE", "Spot") is None


def test_multi_contract_bullet_and_table_filter_first_ticker():
    html = """<li>2026-09-06 06:45 (UTC): PONSUSDT Perpetual Contract</li>
    <li>2026-09-06 07:15 (UTC): 哈基米USDT Perpetual Contract</li>"""
    table = """<table><tr><th>USDⓈ-M Perpetual Contract</th><th>PONSUSDT</th><th>哈基米USDT</th></tr>
    <tr><td>Launch Time</td><td>2026-09-06 06:45 (UTC)</td><td>2026-09-06 07:15 (UTC)</td></tr>
    </table>"""
    for markup in (table, html, html + table):
        assert parse(markup, "哈基米", "Futures") == {"current": ["2026-09-06T07:15:00Z"], "previous": []}
        assert parse(markup, "ONS", "Futures") is None


def test_struck_trading_time_excludes_struck_transfer_time():
    html = """<p>Binance will list ONE and open trading for the following spot trading pairs at
    <del>2026-10-30 10:00 (UTC)</del> <b>2026-10-30 11:00 (UTC)</b>.</p>
    <p>Withdrawals open for ONE at <del>2026-10-31 10:00 (UTC)</del> 2026-10-31 11:00 (UTC).</p>"""
    assert parse(html, "ONE", "Spot") == {"current": ["2026-10-30T11:00:00Z"], "previous": ["2026-10-30T10:00:00Z"]}


@pytest.mark.parametrize("market,hour", [("Alpha", "2025-11-13T12:00:00Z"), ("Futures", "2025-11-14T08:00:00Z")])
def test_combined_alpha_and_futures_article(market, hour):
    html = """<p>Planck (PLANCK) will open for trading on Binance Alpha starting 2025-11-13 12:00 (UTC).
    In addition, Binance Futures will launch PLANCKUSDT Perpetual Contract at 2025-11-14 08:00 (UTC).</p>
    <p>Use Alpha Points to claim PLANCK on the Binance Alpha Events Page between 2025-11-13 12:00 (UTC)
    and 2025-11-14 12:00 (UTC).</p>"""
    assert parse(html, "PLANCK", market) == {"current": [hour], "previous": []}


def post(channel, body, date="2026-10-30T09:30:25+00:00"):
    return (f'<div class="tgme_widget_message" data-post="{channel}/100"><div class="tgme_widget_message_bubble">'
            f'<div class="tgme_widget_message_text">{body}</div><a class="tgme_widget_message_date">'
            f'<time datetime="{date}"></time></a></div></div>')


def test_official_postponement_matches_exact_original_time():
    html = post("binance_announcements", "The trading start time for Predict (PREDICT), originally set at "
                "2026-10-30 10:00 (UTC), will be postponed until further notice.")
    def download(url):
        return html.encode()
    old = {"current": ["2026-10-30T10:00:00Z"], "previous": []}
    published = "2026-10-29T11:48:54Z"
    assert binance_trade_time_updates(old, "PREDICT", "Spot", published, download) == {"current": [], "previous": old["current"]}
    different = {"current": ["2026-10-30T15:00:00Z"], "previous": []}
    assert binance_trade_time_updates(different, "PREDICT", "Spot", published, download) == different


def test_alpha_official_debut_has_separate_airdrop_and_suspension():
    html = post("binance_wallet_announcements", "Binance Alpha is the first platform to feature Axis Robotics (AXIS), "
                "with Alpha debut and trading starting on October 21, 2026, at 11:00 (UTC). Users can claim an airdrop "
                "until October 22, 2026, at 12:00 (UTC).", "2026-10-21T06:32:23+00:00")
    def download(url):
        return html.encode()
    assert binance_trade_time_updates(None, "AXIS", "Alpha", "2026-10-21T11:00:01Z", download) == {
        "current": ["2026-10-21T11:00:00Z"], "previous": []}
    assert binance_trade_time_updates(None, "AXIS", "Alpha", "2025-10-21T11:00:01Z", download) is None
    clear = """Starting from 2026-11-20 at 02:00 UTC, Binance Alpha will temporarily suspend trading for CPOOL.
    Deposits and withdrawals for CLEAR tokens are open. Binance Alpha 2.0 trading for Clearpool (CLEAR)
    resumed on 2026-11-20 at 09:00 UTC."""
    assert parse(clear, "CLEAR", "Alpha") == {"current": ["2026-11-20T09:00:00Z"], "previous": []}


def test_unavailable_revision_source_retains_schedule():
    def timeout(url):
        raise requests.Timeout()
    schedule = {"current": ["2026-10-30T10:00:00Z"], "previous": []}
    assert binance_trade_time_updates(schedule, "PREDICT", "Spot", "2026-10-29T11:48:54Z", timeout) == schedule


def test_catalog_link_requires_matching_publication_ticker_and_market():
    def catalog(url):
        assert "catalogId=48" in url
        is_recent = "pageNo=1&" in url
        entries = ([{"releaseDate": 1788440000000}] if is_recent else [
            {"releaseDate": 1788078914398, "title": f"Binance Will List {symbol} with Seed Tag Applied",
             "code": "a" * 32} for symbol in ["OTHER", "牛来"]])
        if not is_recent:
            entries.append({"releaseDate": 1788078914398, "title": "Binance Futures Will Launch 牛来USDT Perpetual Contract",
                            "code": "b" * 32})
        return {"data": {"catalogs": [{"catalogId": 48, "total": 70, "articles": entries}]}}

    url = "https://www.binance.com/en/support/announcement/list/48"
    article, notice = binance_index_article(url, "牛来", "Futures", "2026-08-30T08:35:15Z", catalog)
    assert article.endswith("b" * 32)
    assert notice["releaseDate"] == 1788078914398
    assert binance_index_article(url, "牛", "Futures", "2026-08-30T08:35:15Z", catalog) is None


def test_alpha_named_confirmation_resolves_date_from_quoted_schedule():
    name = "binance_wallet_announcements"
    quoted = "Get ready to claim the Binance Alpha airdrop and trade today at 14:30 (UTC)."
    link = f'<a class="tgme_widget_message_reply" href="https://t.me/{name}/99">{quoted}</a>'
    named = post(name, "Doppler Finance (XDP) is now live on Binance Alpha!", "2026-09-28T14:30:42+00:00")
    named = named.replace('<div class="tgme_widget_message_bubble">', '<div class="tgme_widget_message_bubble">' + link)
    original = post(name, quoted, "2026-09-28T10:00:00+00:00").replace(f"{name}/100", f"{name}/99")
    def download(url):
        return (original if url.endswith("/99") else named).encode()

    assert binance_trade_time_updates(None, "XDP", "Alpha", "2026-09-28T14:30:06Z", download) == {
        "current": ["2026-09-28T14:30:00Z"], "previous": []}
    assert binance_trade_time_updates(None, "OTHER", "Alpha", "2026-09-28T14:30:06Z", download) is None


@pytest.mark.parametrize("data", [[], {"catalogs": {}}, {"catalogs": [None]}, {"catalogs": [
    {"catalogId": 48, "articles": [None, {"releaseDate": "123"}]}]}, {"catalogs": [
    {"catalogId": 48, "total": {}, "articles": [{"releaseDate": 1788078914398, "title": [], "code": 123}]}]}])
def test_invalid_catalog_yields_no_article(data):
    result = binance_index_article("https://www.binance.com/en/support/announcement/list/48", "ABC", "Futures",
                                   "2026-08-30T08:35:15Z", lambda url: {"data": data})
    assert result is None
