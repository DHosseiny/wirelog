const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = readFileSync(join(__dirname, "../news_panel/static/app.js"), "utf8");
const config = {date_range: true, google: {}, sources: [],
  signal_exchanges: ["Binance", "Bithumb", "Coinbase", "Robinhood", "Upbit"]};
const row = {id: 42, text: "$甲, $B listed on Upbit spot・\n<details>", timestamp: "2026-12-02T21:15:07Z",
  detected_at: "2026-12-02T21:15:06.123456Z",
  ticker: "甲", exchange: "Upbit", action: "Listing", market: "Spot", currency: "KRW, BTC, USDT",
  announcement_url: "https://upbit.com/service_center/notice?id=1234",
  newlistings_url: "https://newlistings.pro/listings/upbit/one-F7Qr29"};

async function openPanel(isHosted, storage, request, mountChart) {
  const handlers = {}, main = {}, fields = new Map(), copied = [];
  const location = {hash: "#signals"};
  const document = {
    querySelector: () => main, querySelectorAll: () => [],
    addEventListener(type, fn) { handlers[type] = fn; },
    getElementById(id) {
      if (!fields.has(id)) fields.set(id, {id, dataset: {}, classList: {toggle() {}}, parentElement: {}});
      return fields.get(id);
    },
    body: {classList: {toggle() {}}},
  };
  const window = {addEventListener() {}, getSelection: () => ({isCollapsed: true})};
  window.wirelogSignalChart = {mount: mountChart};
  if (isHosted) window.wirelogHosted = {initialize: async () => config, cancelCandles() {}, request};
  const context = vm.createContext({document, window, location, URL, URLSearchParams, AbortController, clearTimeout, setTimeout: () => 0,
    navigator: {clipboard: {writeText: async value => { copied.push(value); }}},
    sessionStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, val) => storage.set(key, val)},
    fetch: async path => Response.json(path === "/api/config" ? config :
      path === "/static/odaily-filters.json" ? null : await request(path)),
  });
  vm.runInContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  return {main, document, location, copied, navigate: () => vm.runInContext("navigate()", context),
    click: target => handlers.click({target, detail: 1, preventDefault() {}}),
    change: (id, value) => handlers.change({target: Object.assign(document.getElementById(id), {value})}),
    submit: () => handlers.submit({target: {id: "signals-form"}, preventDefault() {}})};
}

test("cached signals without valid announcement URLs still show Telegram and copy controls", async () => {
  const saved = {requested: 2, rows: [
    {...row, detected_at: undefined, currency: undefined, announcement_url: undefined},
    {...row, id: 43, detected_at: null, currency: null, announcement_url: "javascript:void(0)"},
  ]};
  const storage = new Map([["wirelog.listingSignals", JSON.stringify(saved)]]);
  const panel = await openPanel(false, storage);
  const table = panel.document.getElementById("signals-results").innerHTML;
  assert.equal([...table.matchAll(/>—<\/span><\/td><\/tr>/g)].length, 2);
  const detectionCells = [...table.matchAll(/<tr>(.*?)<\/tr>/gs)]
    .map(match => [...match[1].matchAll(/<td>(.*?)<\/td>/gs)]).filter(cells => cells.length);
  assert.equal(detectionCells.length, 2);
  for (const cells of detectionCells) assert.match(cells[1][1], />—<\/span>$/);
  assert.doesNotMatch(table, /aria-label="Open announcement"|javascript:/);
  assert.match(table, /href="https:\/\/t\.me\/NewListingsFeed\/42"/);
  assert.match(table, /href="https:\/\/t\.me\/NewListingsFeed\/43"/);
  assert.equal([...table.matchAll(/<button\b[^>]*\bdata-copy-message\b/g)].length, 2);
});

for (const isHosted of [false, true]) {
  test(`${isHosted ? "hosted" : "local"} chart arrows expand their own signal and release it on collapse, filtering and navigation`, async () => {
    const binance = {...row, id: 41, ticker: "B", exchange: "Binance"};
    const calls = [];
    const panel = await openPanel(isHosted, new Map(), async () => ({rows: [row, binance]}),
      (container, signalRow, signal) => calls.push({container, id: signalRow.id, signal}));
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "2";
    await panel.submit();
    assert.equal(calls.length, 0);

    function chartControl(index) {
      const markup = field("signals-results").innerHTML;
      const id = `signal-chart-${index}`;
      assert.ok(markup.includes(`data-signal-chart="${index}" aria-controls="${id}" aria-expanded="false"`));
      assert.ok(markup.includes(`id="${id}" hidden><td colspan="8">`));
      const container = {cleared: false, replaceChildren() { this.cleared = true; }};
      const detail = Object.assign(field(id), {hidden: true, querySelector: () => container});
      const attributes = {"aria-controls": id};
      const button = {dataset: {signalChart: String(index)}, getAttribute: name => attributes[name],
        setAttribute: (name, value) => { attributes[name] = value; }};
      const icon = {closest: selector => selector === "button" ? button : null};
      return {container, detail, attributes, click: () => panel.click(icon)};
    }

    const control = chartControl(1);
    await control.click();
    assert.equal(calls[0].id, binance.id);
    assert.equal(calls[0].container, control.container);
    assert.equal(control.detail.hidden, false);
    assert.equal(control.attributes["aria-expanded"], "true");
    await panel.submit();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].signal.aborted, false, "refreshing the same signals keeps the selected chart range");
    await control.click();
    assert.equal(control.detail.hidden, true);
    assert.equal(control.attributes["aria-expanded"], "false");
    assert.ok(calls[0].signal.aborted && control.container.cleared);
    await control.click();
    panel.change("signal-exchange", "Upbit");
    assert.equal(calls[1].signal.aborted, true);
    await chartControl(0).click();
    assert.equal(calls[2].id, row.id);
    panel.location.hash = "#google";
    await panel.navigate();
    assert.equal(calls[2].signal.aborted, true);
  });

  test(`${isHosted ? "hosted" : "local"} NewListings buttons require a listing page and support older results`, async () => {
    const rows = [
      {...row, newlistings_url: undefined},
      {...row, newlistings_url: "https://example.com/listings/upbit/one-F7Qr29"},
      {...row, newlistings_url: "https://newlistings.pro/"},
      {...row, newlistings_url: undefined, announcement_url: row.newlistings_url},
    ];
    const panel = await openPanel(isHosted, new Map(), async () => ({rows}));
    panel.document.getElementById("signal-count").value = String(rows.length);
    await panel.submit();
    const table = panel.document.getElementById("signals-results").innerHTML;
    const messageCells = [...table.matchAll(/<tr><td>(.*?)<\/td>/gs)].map(match => match[1]);
    assert.equal(messageCells.length, rows.length);
    const listingLink = /<a\b[^>]*\baria-label="Open listing on NewListings"[^>]*>/;
    for (const cell of messageCells.slice(0, -1)) assert.doesNotMatch(cell, listingLink);
    const legacy = messageCells.at(-1).match(listingLink);
    assert.ok(legacy);
    assert.ok(legacy[0].includes(`href="${row.newlistings_url}"`));
  });

  test(`${isHosted ? "hosted" : "local"} exchange selection scopes lookups and filters loaded signals`, async () => {
    const requests = [];
    const binance = {...row, id: 41, text: "$B listed on Binance spot", exchange: "Binance"};
    const rows = [row, binance, {...row, id: 40}];
    const storage = new Map();
    const request = async path => {
      requests.push(path);
      const exchange = new URL(path, "https://wirelog.test").searchParams.get("exchange");
      return {rows: exchange ? rows.filter(signal => signal.exchange === exchange) : rows};
    };
    let panel = await openPanel(isHosted, storage, request);
    const field = id => panel.document.getElementById(id);
    const visibleIds = () => [...field("signals-results").innerHTML.matchAll(/href="https:\/\/t\.me\/NewListingsFeed\/(\d+)"/g)]
      .map(match => Number(match[1]));
    assert.match(panel.main.innerHTML, /<select\b[^>]*id="signal-exchange"/);
    function checkExchangeChoices(selected) {
      const select = field("signal-exchange");
      assert.equal(select.disabled, false);
      assert.equal(select.value, selected);
      const options = [...select.innerHTML.matchAll(/<option\b[^>]*>(.*?)<\/option>/g)].map(match => match[1]);
      assert.deepEqual(options, ["All exchanges", ...config.signal_exchanges]);
    }
    checkExchangeChoices("");
    field("signal-count").value = "3";
    panel.change("signal-exchange", "Upbit");
    assert.deepEqual(requests, []);
    await panel.submit();
    assert.deepEqual(requests, ["/api/signals?count=3&exchange=Upbit"]);
    checkExchangeChoices("Upbit");
    assert.deepEqual(visibleIds(), [42, 40]);
    panel.change("signal-exchange", "");
    await panel.submit();
    checkExchangeChoices("");
    assert.deepEqual(visibleIds(), [42, 41, 40]);
    panel.change("signal-exchange", "Upbit");
    assert.deepEqual(visibleIds(), [42, 40]);
    assert.match(field("signals-status").textContent, /2 of 3 signals/);
    if (isHosted) {
      panel.location.hash = "#candles?coin=B";
      await panel.navigate();
      panel.location.hash = "#signals";
      await panel.navigate();
    } else {
      panel = await openPanel(false, storage, request);
    }
    assert.equal(field("signal-exchange").value, "Upbit");
    assert.deepEqual(visibleIds(), [42, 40]);
    panel.change("signal-exchange", "");
    assert.deepEqual(visibleIds(), [42, 41, 40]);
    panel.change("signal-exchange", "Bithumb");
    assert.deepEqual(visibleIds(), []);
    checkExchangeChoices("Bithumb");
    assert.equal(requests.length, 2);
    field("signal-count").value = "3";
    await panel.submit();
    checkExchangeChoices("Bithumb");
    assert.deepEqual(visibleIds(), []);
    assert.deepEqual(requests, [
      "/api/signals?count=3&exchange=Upbit", "/api/signals?count=3", "/api/signals?count=3&exchange=Bithumb",
    ]);
  });

  test(`${isHosted ? "hosted" : "local"} signals link messages and announcements, copy fields, and retain chart history`, async () => {
    const storage = new Map();
    let requests = 0;
    const request = async path => {
      assert.equal(path, "/api/signals?count=3");
      requests++;
      if (requests === 1) throw Error("Telegram is unavailable");
      return {rows: [row]};
    };
    const panel = await openPanel(isHosted, storage, request);
    assert.match(panel.main.innerHTML, /id="signal-count"[^>]+value="20"/);
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "3";
    await panel.submit();
    assert.equal(field("load-signals").textContent, "Retry");
    await panel.submit();
    assert.match(field("signals-status").textContent, /Found 1 of 3/);
    const table = field("signals-results").innerHTML;
    const cells = [...table.matchAll(/<td>(.*?)<\/td>/gs)].map(match => match[1]);
    const links = cells.map(cell => cell.match(/<a\b[^>]*\bhref="([^"]+)"[^>]*><\/a>/));
    assert.match(table, /<th scope="col">Currency<\/th>/);
    assert.match(table, /<th scope="col">Detected time \(UTC\+03:30\)<\/th><th scope="col">Message timestamp \(UTC\+03:30\)<\/th>/);
    assert.equal(links.length, 8);
    assert.ok(links.every(Boolean), "Every cell has a separate chart link for its empty space");
    assert.equal(new Set(links.map(link => link[1])).size, 1);
    assert.match(links[4][0], /aria-label="Open 10-second chart/);
    const message = cells[0].match(/<a\b([^>]*\bclass="signal-message"[^>]*)>(.*?)<\/a>/s);
    const arrow = cells[0].match(/<a\b([^>]*\baria-label="Open announcement"[^>]*)>(.*?)<\/a>/s);
    const listing = cells[0].match(/<a\b([^>]*\baria-label="Open listing on NewListings"[^>]*)>(.*?)<\/a>/s);
    assert.ok(message && arrow && listing);
    assert.match(message[1], /href="https:\/\/t\.me\/NewListingsFeed\/42"/);
    assert.ok(arrow[1].includes(`href="${row.announcement_url}"`));
    assert.match(arrow[2], /↗/);
    assert.ok(listing[1].includes(`href="${row.newlistings_url}"`));
    for (const attributes of [message[1], arrow[1], listing[1]]) {
      assert.match(attributes, /target="_blank"/);
      assert.match(attributes, /rel="noopener noreferrer"/);
      assert.doesNotMatch(attributes, /signal-copy/);
    }
    const messageText = message[2].replaceAll("&lt;", "<").replaceAll("&gt;", ">");
    assert.equal(messageText, row.text);
    const button = cells[0].match(/<button\b([^>]*\bdata-copy-message\b[^>]*)>(.*?)<\/button>/s);
    assert.ok(button);
    assert.ok(arrow.index < listing.index && listing.index < button.index);
    assert.match(button[1], /\bsignal-copy\b/);
    assert.match(button[1], /aria-label="Copy message text"/);
    assert.match(button[2], /^\s*<svg\b[^>]*\baria-hidden="true"[^>]*>.*<\/svg>\s*$/s);
    const messageControl = {
      textContent: "",
      hasAttribute: attribute => attribute === "data-copy-message",
      closest(selector) {
        if (selector === ".signal-copy") return this;
        if (selector === "td") return {querySelector: name => name === ".signal-message" ? {textContent: messageText} : null};
        return null;
      },
    };
    const copyIcon = {closest: selector => selector === ".signal-copy" ? messageControl : null};
    await panel.click(copyIcon);
    for (const cell of cells.slice(1)) {
      const span = cell.match(/<span\b([^>]*)>(.*?)<\/span>/s);
      assert.ok(span, "Each displayed field has a copy control");
      assert.match(span[1], /class="signal-copy"/);
      assert.match(span[1], /role="button"/);
      assert.match(span[1], /tabindex="0"/);
      const control = {textContent: span[2], hasAttribute: () => false,
        closest: selector => selector === ".signal-copy" ? control : null};
      await panel.click(control);
    }
    assert.deepEqual(panel.copied, [row.text, "2026-12-03 00:45:06.123456", "2026-12-03 00:45:07",
      row.exchange, row.ticker, row.action, row.market, row.currency]);
    assert.equal(panel.location.hash, "#signals");
    const target = links[0][1].replaceAll("&amp;", "&");
    const [path, params] = target.split("?");
    assert.equal(path, isHosted ? "#candles" : "./candles/");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(params)), {coin: "甲", at: "2026-12-03T00:45:07", interval: "10s"});
    let returned;
    if (isHosted) {
      panel.location.hash = target;
      await panel.navigate();
      assert.ok(panel.main.innerHTML.includes(`src="./candles/?${links[0][1].split("?")[1]}"`));
      panel.location.hash = "#signals";
      await panel.navigate();
      returned = panel;
    } else {
      returned = await openPanel(false, storage, request);
    }
    assert.match(returned.main.innerHTML, /id="signal-count"[^>]+value="3"/);
    assert.equal(returned.document.getElementById("signals-results").innerHTML, table);
    assert.equal(requests, 2);
  });
}
