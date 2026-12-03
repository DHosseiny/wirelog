const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = readFileSync(join(__dirname, "../news_panel/static/app.js"), "utf8");
const config = {date_range: true, google: {}, sources: []};
const row = {id: 42, text: "$甲, $B listed on Upbit spot・\n<details>", timestamp: "2026-12-02T21:15:07Z",
  ticker: "甲", exchange: "Upbit", action: "Listing", market: "Spot"};

async function openPanel(isHosted, storage, request) {
  const handlers = {}, main = {}, fields = new Map();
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
  const window = {addEventListener() {}};
  if (isHosted) window.wirelogHosted = {initialize: async () => config, cancelCandles() {}, request};
  const context = vm.createContext({document, window, location, URLSearchParams, clearTimeout,
    sessionStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, val) => storage.set(key, val)},
    fetch: async path => Response.json(path === "/api/config" ? config :
      path === "/static/odaily-filters.json" ? null : await request(path)),
  });
  vm.runInContext(script, context);
  await new Promise(resolve => setImmediate(resolve));
  return {main, document, location, navigate: () => vm.runInContext("navigate()", context),
    submit: () => handlers.submit({target: {id: "signals-form"}, preventDefault() {}})};
}

for (const isHosted of [false, true]) {
  test(`${isHosted ? "hosted" : "local"} signals keep the count and link every cell to the same exact-second chart`, async () => {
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
    assert.match(table, /\$甲, \$B listed on Upbit spot・\n&lt;details&gt;/);
    assert.match(table, /2026-12-03 00:45:07/);
    const links = [...table.matchAll(/<td><a href="([^"]+)" ([^>]+)>/g)];
    assert.equal(links.length, 6);
    assert.equal(new Set(links.map(cell => cell[1])).size, 1);
    assert.match(links[3][2], /aria-label="Open 10-second chart/);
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
