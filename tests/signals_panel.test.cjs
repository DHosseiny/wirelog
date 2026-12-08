const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = readFileSync(join(__dirname, "../news_panel/static/app.js"), "utf8");
const config = {date_range: true, google: {}, sources: []};
const row = {id: 42, text: "$甲, $B listed on Upbit spot・\n<details>", timestamp: "2026-12-02T21:15:07Z",
  ticker: "甲", exchange: "Upbit", action: "Listing", market: "Spot", currency: "KRW, BTC, USDT",
  announcement_url: "https://upbit.com/service_center/notice?id=1234"};

async function openPanel(isHosted, storage, request) {
  const handlers = {}, main = {}, fields = new Map(), copied = [];
  const location = {hash: "#signals"};
  const document = {
    querySelector: () => main, querySelectorAll: () => [],
    addEventListener(type, fn) { handlers[type] = fn; },
    getElementById(id) {
      if (!fields.has(id)) fields.set(id, {classList: {toggle() {}}, parentElement: {}});
      return fields.get(id);
    },
    body: {classList: {toggle() {}}},
  };
  const window = {addEventListener() {}, getSelection: () => ({isCollapsed: true})};
  if (isHosted) window.wirelogHosted = {initialize: async () => config, cancelCandles() {}, request};
  const context = vm.createContext({document, window, location, URL, URLSearchParams, clearTimeout, setTimeout: () => 0,
    navigator: {clipboard: {writeText: async value => { copied.push(value); }}},
    sessionStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, val) => storage.set(key, val)},
    fetch: async path => Response.json(path === "/api/config" ? config :
      path === "/static/odaily-filters.json" ? null : await request(path)),
  });
  vm.runInContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  return {main, document, location, copied, navigate: () => vm.runInContext("navigate()", context),
    click: target => handlers.click({target, detail: 1, preventDefault() {}}),
    submit: () => handlers.submit({target: {id: "signals-form"}, preventDefault() {}})};
}

test("cached signals without valid announcement URLs still show Telegram and copy controls", async () => {
  const saved = {requested: 2, rows: [
    {...row, currency: undefined, announcement_url: undefined},
    {...row, id: 43, currency: null, announcement_url: "javascript:void(0)"},
  ]};
  const storage = new Map([["wirelog.listingSignals", JSON.stringify(saved)]]);
  const panel = await openPanel(false, storage);
  assert.equal([...panel.main.innerHTML.matchAll(/>—<\/span><\/td><\/tr>/g)].length, 2);
  assert.doesNotMatch(panel.main.innerHTML, /aria-label="Open announcement"|javascript:/);
  assert.match(panel.main.innerHTML, /href="https:\/\/t\.me\/NewListingsFeed\/42"/);
  assert.match(panel.main.innerHTML, /href="https:\/\/t\.me\/NewListingsFeed\/43"/);
  assert.equal([...panel.main.innerHTML.matchAll(/<button\b[^>]*\bdata-copy-message\b/g)].length, 2);
});

for (const isHosted of [false, true]) {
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
    assert.equal(links.length, 7);
    assert.ok(links.every(Boolean), "Every cell has a separate chart link for its empty space");
    assert.equal(new Set(links.map(link => link[1])).size, 1);
    assert.match(links[3][0], /aria-label="Open 10-second chart/);
    const message = cells[0].match(/<a\b([^>]*\bclass="signal-message"[^>]*)>(.*?)<\/a>/s);
    const arrow = cells[0].match(/<a\b([^>]*\baria-label="Open announcement"[^>]*)>(.*?)<\/a>/s);
    assert.ok(message && arrow);
    assert.match(message[1], /href="https:\/\/t\.me\/NewListingsFeed\/42"/);
    assert.ok(arrow[1].includes(`href="${row.announcement_url}"`));
    assert.match(arrow[2], /↗/);
    for (const attributes of [message[1], arrow[1]]) {
      assert.match(attributes, /target="_blank"/);
      assert.match(attributes, /rel="noopener noreferrer"/);
      assert.doesNotMatch(attributes, /signal-copy/);
    }
    const messageText = message[2].replaceAll("&lt;", "<").replaceAll("&gt;", ">");
    assert.equal(messageText, row.text);
    const button = cells[0].match(/<button\b([^>]*\bdata-copy-message\b[^>]*)>/);
    assert.ok(button);
    assert.match(button[1], /\bsignal-copy\b/);
    const messageControl = {
      textContent: "Copy",
      hasAttribute: attribute => attribute === "data-copy-message",
      closest(selector) {
        if (selector === ".signal-copy") return this;
        if (selector === "td") return {querySelector: name => name === ".signal-message" ? {textContent: messageText} : null};
        return null;
      },
    };
    await panel.click(messageControl);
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
    assert.deepEqual(panel.copied, [row.text, "2026-12-03 00:45:07", row.exchange, row.ticker, row.action, row.market, row.currency]);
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
    assert.ok(returned.main.innerHTML.includes(table));
    assert.equal(requests, 2);
  });
}
