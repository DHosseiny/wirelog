const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = readFileSync(join(__dirname, "../news_panel/static/app.js"), "utf8");
const chartScript = ["signal-statistics.js", "signal-chart.js"]
  .map(file => readFileSync(join(__dirname, "../news_panel/static", file), "utf8")).join("\n");
const config = {date_range: true, google: {}, sources: [],
  signal_exchanges: ["Binance", "Bithumb", "Coinbase", "Robinhood", "Upbit", "non-upbit"]};
const row = {id: 42, ticker_count: 2, text: "$甲, $B listed on Upbit spot・\n<details>", timestamp: "2026-12-02T21:15:07Z",
  detected_at: "2026-12-02T21:15:06.123456Z",
  trade_times: {current: ["2026-12-03T02:00:00Z"], previous: ["2026-12-02T21:00:00Z", "2026-12-02T23:00:00Z"],
    qualifiers: {"2026-12-03T02:00:00Z": "on_or_after"}},
  ticker: "甲", exchange: "Upbit", action: "Listing", market: "Spot", currency: "KRW, BTC, USDT",
  announcement_url: "https://upbit.com/service_center/notice?id=1234",
  newlistings_url: "https://newlistings.pro/listings/upbit/one-F7Qr29"};

const peakPeriods = ["10s", "1m", "1h", "24h"];
const roadmap = {...row, id: 3599, ticker: "CARDS", ticker_count: 1, exchange: "Coinbase", market: "Roadmap",
  detected_at: null, trade_times: null, text: "$CARDS added to Coinbase roadmap", chart_key: "listing-3599"};
const bithumbCoins = ["AHT", "CVC"].map((ticker, i) => ({
  ...row, id: 628, action: "Delisting", exchange: "Bithumb", text: "$AHT, $CVC delisted from Bithumb spot",
  ticker, ticker_position: i + 1, timestamp: "2026-12-18T07:00:00Z", detected_at: "2026-12-18T07:00:00.485026Z",
  announcement_url: "https://feed.bithumb.com/notice/1656271", newlistings_url: null, currency: null, trade_times: null,
}));
// Synthetic price providers with a trade exactly at every requested delay.
const exactFill = delayMs => delayMs;
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject};
}

function signalBackup() {
  const data = new Map();
  return {
    available: () => true,
    async get(scope, key) { return structuredClone(data.get([scope, key].join("/")) ?? null); },
    async put(scope, key, value) { data.set([scope, key].join("/"), structuredClone(value)); return true; },
  };
}

function fullStorage() {
  const storage = new Map();
  storage.set = () => { throw new Error("Quota exceeded"); };
  return storage;
}

async function openPanel(isHosted, storage, request, preloadRow = () => {}, mountChart = () => {},
    {latestSignals = async () => null, localStore = new Map(), timing = {}, preloadLbank = assert.fail, repository,
      signalCache, caches} = {}) {
  const handlers = {}, main = {}, fields = new Map(), copied = [], preloads = [], mounts = [];
  let scroller;
  const location = {hash: "#signals"};
  const document = {
    currentScript: {src: "http://localhost/static/signal-chart.js"},
    querySelector: () => main, querySelectorAll: () => [],
    addEventListener(type, fn) { handlers[type] = fn; },
    getElementById(id) {
      if (!fields.has(id)) {
        const element = {id, dataset: {}, classList: {toggle() {}}, parentElement: {}};
        if (id === "signal-include-missing-charts") element.type = "checkbox";
        if (/^signal-chart-\d+$/.test(id)) {
          if (!fields.get("signals-results")?.markup?.includes(`id="${id}"`)) return null;
          const container = {dataset: {}, replaceChildren(...children) { this.children = children; }};
          const metrics = Array.from({length: 9}, () => ({dataset: {state: "loading"}}));
          Object.assign(element, {hidden: true, querySelector: () => container, previousElementSibling: {
            querySelectorAll: () => metrics,
          }});
        } else if (id === "signals-results") {
          element.querySelector = selector => selector === ".signal-scroll" ? scroller : null;
          Object.defineProperty(element, "innerHTML", {
            get() { return this.markup; },
            set(value) {
              this.markup = value;
              if (scroller) scroller.isConnected = false;
              scroller = new EventTarget();
              scroller.isConnected = true;
              scroller.querySelector = selector => selector === "tbody" ? {
                insertAdjacentHTML: (where, html) => {
                  assert.equal(where, "beforeend");
                  this.markup = this.markup.replace("</tbody>", html + "</tbody>");
                },
              } : null;
              for (const key of fields.keys()) if (key.startsWith("signal-chart-")) fields.delete(key);
              for (const [, name, text] of value.matchAll(/id="(signal-peak-(?:(?:10s|1m|1h|24h)-)?(?:median|count|profit))">([^<]+)</g)) {
                document.getElementById(name).textContent = text;
              }
            },
          });
        }
        fields.set(id, element);
      }
      return fields.get(id);
    },
    body: {classList: {toggle() {}}},
  };
  const window = {addEventListener() {}, getSelection: () => ({isCollapsed: true})};
  if (signalCache) window.wirelogSignalCache = signalCache;
  if (isHosted) window.wirelogHosted = {initialize: async () => ({...config, repository}), cancelCandles() {}, request, latestSignals};
  const context = vm.createContext({document, window, location, URL, URLSearchParams, TextEncoder, AbortController, clearTimeout, setTimeout: () => 0,
    performance: {now: () => 0}, requestAnimationFrame: callback => callback(), ...timing,
    navigator: {clipboard: {writeText: async value => { copied.push(value); }}},
    sessionStorage: {getItem: key => storage.get(key) ?? null, setItem: (key, val) => storage.set(key, val), removeItem: key => storage.delete(key)},
    localStorage: {get length() { return localStore.size; }, key: i => [...localStore.keys()][i] ?? null,
      getItem: key => localStore.get(key) ?? null, setItem: (key, val) => localStore.set(key, val), removeItem: key => localStore.delete(key)},
    fetch: async (path, options) => Response.json(path === "/api/config" ? config :
      path === "/static/odaily-filters.json" ? null : await request(path, options?.body && JSON.parse(options.body))),
  });
  if (caches) {
    window.caches = caches;
    // The test clock suppresses timers. Let a slow prepareChart slice yield
    // and resume even when a busy test machine crosses the 8 ms threshold.
    window.scheduler = {yield: async () => {}};
    Object.assign(context, {Response, AbortSignal});
    vm.runInContext(readFileSync(join(__dirname, "../news_panel/static/signal-cache.js"), "utf8"), context);
  }
  vm.runInContext(chartScript, context);
  if (!caches) window.wirelogSignalChart = {
    preloadLbank,
    preload(rows, signal, report) {
      preloads.push({rows, signal, report});
      return Promise.allSettled(rows.map((row, i) => preloadRow(row, (measurement, failed) => report(i, measurement, failed), signal)));
    },
    mount(container, row, signal, foreground, report) {
      mounts.push({container, row, signal, foreground, report});
      return mountChart(container, row, signal, foreground, report);
    },
  };
  vm.runInContext(script, context);
  const calculated = [];
  if (caches) {
    const calculate = context.calculateTrade;
    context.calculateTrade = (...args) => { calculated.push(args[3] ? "LBank" : "primary"); return calculate(...args); };
  }
  const profitCharts = [], tpCharts = [], trailingCharts = [];
  context.renderSignalProfitChart = (container, points, delayMs) => {
    container.textContent = "Rendered chart";
    profitCharts.push({container, points, delayMs});
  };
  context.renderSignalTakeProfitChart = (container, points, method) => {
    container.textContent = "Rendered chart";
    tpCharts.push({container, points, method});
  };
  context.renderSignalTrailingProfitChart = (container, points, displayedCount, method, basis) => {
    container.textContent = "Rendered chart";
    trailingCharts.push({container, points, displayedCount, method, basis});
  };
  await flush();
  return {main, document, location, copied, preloads, mounts, profitCharts, tpCharts, trailingCharts, calculated,
    navigate: () => vm.runInContext("navigate()", context),
    click: target => handlers.click({target, detail: 1, preventDefault() {}}),
    input: target => handlers.input({target}),
    change: (id, value) => handlers.change({target: Object.assign(document.getElementById(id),
      typeof value === "boolean" ? {checked: value} : {value})}),
    schema: vm.runInContext("signalCacheVersion", context),
    submit: submitter => handlers.submit({target: {id: "signals-form"}, submitter, preventDefault() {}})};
}

test("a minute-only chart discovered during loading leaves the table and calculations", async () => {
  const preload = async (signalRow, report, signal) => {
    await flush();
    if (!signal.aborted) report({minuteOnly: signalRow === roadmap, peakTimes: {"10s": 500}});
  };
  const panel = await openPanel(true, new Map(), async () => ({rows: [row, roadmap]}), preload);
  panel.document.getElementById("signal-count").value = "2";
  await panel.submit();
  await flush();
  await flush();
  assert.equal(panel.preloads.length, 1, "removing the minute-only row leaves the other measurement intact");
  assert.match(panel.document.getElementById("signals-results").innerHTML, /NewListingsFeed\/42/);
  assert.doesNotMatch(panel.document.getElementById("signals-results").innerHTML, /CARDS/);
  assert.match(panel.document.getElementById("signal-peak-count").textContent, /1/);
});

test("opening Signals restores compatible hosted results without dispatching a lookup", async () => {
  const delisting = {...row, action: "Delisting"};
  const {schema} = await openPanel(false, new Map());
  const archived = [
    {runId: "9", rows: [row, delisting], query: {schema, count: 2}},
    {runId: "10", rows: [], query: {schema, count: 7, exchange: "Upbit", action: "Delisting", ticker_count: "multi"}},
  ];
  const reads = [];
  const panel = await openPanel(true, new Map(), assert.fail, undefined, undefined, {latestSignals: id => {
    reads.push(id);
    return archived.shift();
  }});
  const field = id => panel.document.getElementById(id);
  assert.equal(field("signal-action").value, "");
  assert.equal(field("signal-ticker-count").value, "");
  assert.equal(field("signal-ticker-limit").value, "first_two");
  assert.match(field("signals-results").innerHTML, /NewListingsFeed\/42/);
  assert.match(field("signals-results").innerHTML, /DelistingsFeed\/42/);
  panel.location.hash = "#candles";
  await panel.navigate();
  panel.location.hash = "#signals";
  await panel.navigate();
  assert.deepEqual(reads, [undefined, "9"]);
  assert.match(panel.main.innerHTML, /id="signal-count"[^>]+value="7"/);
  assert.equal(field("signal-exchange").value, "Upbit");
  assert.equal(field("signal-action").value, "Delisting");
  assert.equal(field("signal-ticker-count").value, "multi");
  assert.match(field("signals-status").textContent, /Found 0 of 7 requested Upbit multi-ticker delisting signals/);
});

test("an archive read that finishes after navigation leaves the current page open", async () => {
  const read = deferred();
  const panel = await openPanel(true, new Map(), assert.fail, undefined, undefined, {latestSignals: () => read.promise});
  panel.location.hash = "#candles";
  await panel.navigate();
  read.resolve({rows: [row]});
  await flush();
  assert.match(panel.main.innerHTML, /class="candle-viewer"/);
  assert.equal(panel.preloads.length, 0);
});

test("hosted signals restore the Coinbase roadmap selection and generated chart", async () => {
  const {schema} = await openPanel(false, new Map());
  const saved = {runId: "15", query: {schema, count: 1, exchange: "Coinbase", action: "Listing", market: "Roadmap"}, rows: [roadmap]};
  const panel = await openPanel(true, new Map(), assert.fail, undefined, undefined, {latestSignals: async () => saved});
  const market = panel.document.getElementById("signal-market");
  assert.equal(market.parentElement.hidden, false);
  assert.equal(market.value, "Roadmap");
  assert.equal(panel.preloads[0].rows[0].chart_key, roadmap.chart_key);
});

test("a fresh local tab restores the last query even if the original tab changed its view", async () => {
  const options = {localStore: new Map()};
  const panel = await openPanel(false, new Map(), async () => ({rows: [row]}), undefined, undefined, options);
  panel.change("signal-exchange", "Upbit");
  panel.document.getElementById("signal-count").value = "4";
  await panel.submit();
  panel.change("signal-action", "Delisting");
  const reopened = await openPanel(false, new Map(), assert.fail, undefined, undefined, options);
  assert.equal(reopened.document.getElementById("signal-action").value, "Listing");
  assert.match(reopened.document.getElementById("signals-status").textContent, /Found 1 of 4 requested Upbit listing signals/);
  assert.match(reopened.document.getElementById("signals-results").innerHTML, /NewListingsFeed\/42/);
});

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} restores a complete lookup and settings after Web Storage fills`, async () => {
    const checks = [], queries = [], signalCache = signalBackup();
    const options = {signalCache, repository: "owner/repo", localStore: fullStorage(),
      latestSignals: async id => { checks.push(id); return null; }};
    const older = {...row, id: 41, timestamp: "2026-12-01T21:15:07Z",
      lbank_miss_key: "lbm1-listing-41-" + "a".repeat(24)};
    const open = () => openPanel(hosted, fullStorage(), async path => {
      queries.push(new URL(path, "https://wirelog.test").searchParams);
      return {rows: queries.length === 1 ? [row, older] : [], runId: String(20 + queries.length),
        resume_after: {listing: 60 + queries.length}};
    }, undefined, undefined, options);
    let panel = await open();
    const field = id => panel.document.getElementById(id);
    panel.change("signal-exchange", "Upbit");
    panel.change("signal-ticker-count", "multi");
    panel.change("signal-profit-method", "median");
    panel.change("signal-tp-source", "close");
    panel.change("signal-trailing-basis", "profit");
    panel.change("signal-trailing-interval", "1");
    panel.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
    panel.input({id: "signal-delay", valueAsNumber: 750, validity: {valid: true}});
    field("signal-count").value = "2";
    await panel.submit();
    field("signal-count").value = "1";
    await panel.submit();
    panel = await open();
    assert.deepEqual(checks, hosted ? [undefined, "21"] : []);
    assert.equal(panel.preloads.length, 1);
    assert.equal(panel.preloads[0].rows.length, 1);
    assert.equal(field("signal-exchange").value, "Upbit");
    assert.equal(field("signal-ticker-count").value, "multi");
    assert.equal(field("signal-profit-method").value, "median");
    assert.match(panel.main.innerHTML, /id="signal-duration"[^>]+value="1440"/);
    assert.match(panel.main.innerHTML, /id="signal-delay"[^>]+value="750"/);
    const html = field("signals-results").innerHTML;
    assert.match(html, /id="signal-tp-source"[^]*?value="close" selected/);
    assert.match(html, /id="signal-trailing-basis"[^]*?value="profit" selected/);
    assert.match(html, /id="signal-trailing-interval"[^]*?value="1" selected/);
    field("signal-count").value = "3";
    await panel.submit();
    assert.equal(queries[2].get("cached_count"), "2");
    assert.equal(queries[2].get("after_listing"), "62");
    assert.equal(queries[2].get("before_listing"), "41");
    assert.equal(queries[2].get("lbank_through_ms"), "86400750");
    if (hosted) assert.equal(queries[2].get("base_run"), "21");
    assert.equal(panel.preloads.at(-1).rows[1].lbank_miss_key, older.lbank_miss_key);
    const other = await openPanel(true, new Map(), assert.fail, undefined, undefined,
      {signalCache, repository: "owner/other"});
    assert.equal(other.preloads.length, 0);
  });
}

test("a hosted refresh can reuse only a complete matching archive base for the requested filters", async () => {
  const options = {repository: "owner/repo", localStore: new Map()};
  const panel = await openPanel(true, new Map(), async () => ({rows: [row], runId: "12"}), undefined, undefined, options);
  panel.change("signal-ticker-count", "multi");
  panel.document.getElementById("signal-count").value = "950";
  await panel.submit();
  let base;
  await openPanel(true, new Map(), assert.fail, undefined, undefined, {...options,
    latestSignals: async (_, lookup) => { base = lookup; return null; }});
  const spec = {base_run: "12", cached_count: 1, schema: panel.schema, action: "Listing", ticker_count: "multi"};
  assert.equal(base(spec)[0].id, row.id);
  for (const mismatch of [{base_run: "11"}, {cached_count: 2}, {schema: "other"}, {ticker_count: "single"},
      {ticker_limit: 1}, {action: "Delisting"}, {exchange: "Upbit"}, {include_missing_charts: false}]) {
    assert.equal(base({...spec, ...mismatch}), undefined);
  }
});

test("a local tab keeps its view settings when the full lookup is restored", async () => {
  const options = {localStore: fullStorage(), signalCache: signalBackup()}, storage = new Map();
  const original = await openPanel(false, storage, async () => ({rows: [row]}), undefined, undefined, options);
  original.document.getElementById("signal-count").value = "1";
  await original.submit();
  original.change("signal-profit-method", "median");
  original.change("signal-action", "Delisting");
  const reopen = tab => openPanel(false, tab, assert.fail, undefined, undefined, options);
  const current = await reopen(storage);
  assert.equal(current.document.getElementById("signal-action").value, "Delisting");
  assert.equal(current.document.getElementById("signal-profit-method").value, "median");
  const fresh = await reopen(new Map());
  assert.equal(fresh.document.getElementById("signal-action").value, "Listing");
  assert.equal(fresh.document.getElementById("signal-profit-method").value, "average");
});

test("a delayed backup read cannot replace a more recent submission", async () => {
  const read = deferred(), cache = signalBackup();
  const initial = await openPanel(false, new Map(), async () => ({rows: [row]}), undefined, undefined, {signalCache: cache});
  initial.document.getElementById("signal-count").value = "1";
  await initial.submit();
  const signalCache = {...cache, get: async (...args) => {
    const earlier = await cache.get(...args);
    await read.promise;
    return earlier;
  }};
  const panel = await openPanel(false, new Map(), async () => ({rows: [roadmap]}), undefined, undefined, {signalCache});
  panel.document.getElementById("signal-count").value = "1";
  await panel.submit();
  read.resolve();
  await flush();
  assert.equal(panel.preloads.length, 1);
  assert.equal(panel.preloads[0].rows[0].id, roadmap.id);
});

test("a slow save and a stale archive response cannot overwrite a newer completed table", async () => {
  const first = deferred(), disk = signalBackup();
  let writes = 0;
  const signalCache = {...disk, async put(...args) {
    if (++writes === 1) await first.promise;
    return disk.put(...args);
  }};
  const options = {signalCache, repository: "owner/repo", localStore: fullStorage()};
  const replies = [{rows: [row], runId: "20"}, {rows: [roadmap], runId: "21"}];
  const panel = await openPanel(true, new Map(), async () => replies.shift(), undefined, undefined, options);
  panel.document.getElementById("signal-count").value = "1";
  await panel.submit();
  panel.change("signal-exchange", "Coinbase");
  await panel.submit();
  assert.equal(writes, 1);
  first.resolve();
  await flush();
  assert.equal(writes, 2);
  const reopened = await openPanel(true, new Map(), assert.fail, undefined, undefined, {...options,
    latestSignals: async () => ({rows: [row], runId: "20", query: {count: 1, schema: panel.schema}})});
  assert.equal(reopened.preloads.length, 1);
  assert.equal(reopened.preloads[0].rows[0].id, roadmap.id);
  assert.equal(writes, 2);
});

test("hosted previews and failed refreshes leave the last successful backup usable", async () => {
  const signalCache = signalBackup(), options = {signalCache, repository: "owner/repo", localStore: fullStorage()};
  let attempts = 0;
  const panel = await openPanel(true, new Map(), async (path, body, schema, onProgress) => {
    if (!attempts++) return {rows: [row], runId: "21"};
    onProgress({rows: [roadmap], lbank_progress: {done: 1, total: 2}});
    throw new Error("Interrupted refresh");
  }, undefined, undefined, options);
  panel.document.getElementById("signal-count").value = "1";
  await panel.submit();
  panel.change("signal-exchange", "Coinbase");
  await panel.submit();
  const reopened = await openPanel(true, new Map(), assert.fail, undefined, undefined,
    {...options, latestSignals: async () => { throw new Error("Unavailable"); }});
  assert.equal(reopened.preloads.length, 1);
  assert.equal(reopened.preloads[0].rows[0].id, row.id);
});

test("ticker count filters loaded signals by coin, combines with other filters and scopes the next lookup", async () => {
  const single = {...row, ticker_count: 1, id: 43, text: "$甲 listed on Upbit spot (KRW, BTC, USDT)・\nSee also $B and $C"};
  const delisting = {...row, id: 44, text: "$甲, $B delisted from Upbit spot", action: "Delisting", ticker_count: 2};
  const repeated = {...row, ticker_count: 1, id: 45, text: "$甲, $甲 listed on Binance spot", exchange: "Binance"};
  const rows = [row, single, delisting, repeated];
  const storage = new Map(), queries = [];
  const request = async path => {
    queries.push(Object.fromEntries(new URL(path, "https://wirelog.test").searchParams));
    return {rows: queries.length === 1 ? rows : [single]};
  };
  let panel = await openPanel(false, storage, request);
  const field = id => panel.document.getElementById(id);
  const visible = () => [...field("signals-results").innerHTML.matchAll(/href="https:\/\/t\.me\/\w+\/(\d+)"/g)]
    .map(match => Number(match[1]));
  const picker = panel.main.innerHTML.match(/<select id="signal-ticker-count">([\s\S]*?)<\/select>/);
  assert.ok(picker);
  assert.deepEqual([...picker[1].matchAll(/<option value="([^"]*)"/g)].map(match => match[1]).sort(), ["", "multi", "single"]);
  assert.equal(field("signal-ticker-count").value, "");
  panel.change("signal-action", "");
  field("signal-count").value = "4";
  await panel.submit();
  assert.deepEqual(visible(), [42, 43, 44, 45]);
  panel.change("signal-ticker-count", "multi");
  assert.deepEqual(visible(), [42, 44]);
  assert.deepEqual(Array.from(panel.preloads.at(-1).rows, item => item.id), [42, 44]);
  panel.change("signal-action", "Delisting");
  assert.deepEqual(visible(), [44]);
  panel.change("signal-ticker-count", "single");
  assert.deepEqual(visible(), []);
  panel.change("signal-action", "Listing");
  assert.deepEqual(visible(), [43, 45]);
  panel.change("signal-exchange", "Upbit");
  assert.deepEqual(visible(), [43]);
  panel.change("signal-ticker-count", "");
  assert.deepEqual(visible(), [42, 43]);
  panel.change("signal-ticker-count", "single");
  panel = await openPanel(false, storage, request);
  assert.equal(field("signal-ticker-count").value, "single");
  assert.deepEqual(visible(), [43]);
  field("signal-count").value = "1";
  await panel.submit();
  assert.deepEqual(queries, [{count: "4", lbank_through_ms: "1200500"}, {count: "1", lbank_through_ms: "1200500", action: "Listing", exchange: "Upbit", ticker_count: "single"}]);
});

test("ticker positions select independent rows and calculations or the first pair", async () => {
  const storage = new Map(), queries = [], reports = new Map();
  const panel = await openPanel(false, storage, async path => {
    const query = Object.fromEntries(new URL(path, "https://wirelog.test").searchParams);
    queries.push(query);
    const matches = bithumbCoins.filter(r => !query.ticker_limit || r.ticker_position === Number(query.ticker_limit));
    return {rows: query.cached_count ? [] : matches};
  }, (data, report) => reports.set(data.ticker, report));
  const field = id => panel.document.getElementById(id);
  const picker = field("signal-ticker-limit");
  assert.equal(picker.value, "first_two");
  assert.match(picker.innerHTML, /value="2">2<.*value="first_two">1 &amp; 2<.*value="3">3<.*value="all">All</);
  assert.equal((picker.innerHTML.match(/&amp;/g) || []).length, 1);
  panel.change("signal-action", "Delisting");
  panel.change(picker.id, "1");
  field("signal-count").value = "1";
  await panel.submit();
  assert.equal(queries[0].ticker_limit, "1");
  assert.equal(panel.preloads[0].rows.length, 1);
  const savedSingle = await openPanel(false, storage, assert.fail);
  assert.equal(savedSingle.document.getElementById(picker.id).value, "1");
  await panel.change(picker.id, "2");
  assert.deepEqual(queries[1], {count: "1", lbank_through_ms: "1200500", action: "Delisting", ticker_limit: "2"});
  assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker), ["CVC"]);
  assert.match(field("signals-results").innerHTML, />#2<.*delisting-cvc/s);
  assert.doesNotMatch(field("signals-results").innerHTML, /delisting-aht/);
  await panel.change(picker.id, "first_two");
  assert.deepEqual(queries[2], {count: "1", lbank_through_ms: "1200500", action: "Delisting"});
  const table = field("signals-results").innerHTML;
  assert.match(field("signals-status").textContent, /1 delisting signal .*2 coin rows/);
  assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker), ["AHT", "CVC"]);
  const messages = [...table.matchAll(/>#(\d+)<\/span> <a class="signal-message" href="([^"]+)"[^>]*>([^<]+)<\/a>/g)];
  assert.deepEqual(messages.map(m => m.slice(1)), ["1", "2"].map(n =>
    [n, "https://t.me/DelistingsFeed/628", bithumbCoins[0].text]));
  assert.deepEqual([...table.matchAll(/href="https:\/\/cryptolisting.ws\/listings\/([^"]+)"/g)].map(m => m[1]),
    ["bithumb-spot-delisting-aht-2026-12-18/", "bithumb-spot-delisting-cvc-2026-12-18/"]);
  for (const {ticker} of bithumbCoins) assert.ok(table.includes(`./candles/?coin=${ticker}&amp;`));
  const measure = (time, profit) => ({peakTimes: {"10s": time}, entryAt: exactFill, profitAt: () => profit, shadowCandles: () => [],
    takeProfitWindow: () => ({peakProfit: profit, timeoutProfit: profit})});
  reports.get("CVC")(measure(3000, 0.1));
  assert.equal(field("signal-peak-count").textContent, "1 peak time");
  assert.equal(field("signal-peak-profit").textContent, "—");
  reports.get("AHT")(measure(1000, 0.02));
  assert.equal(field("signal-peak-median").textContent, "2 s");
  assert.equal(field("signal-peak-profit").textContent, "+6.00% (2/2)");
  assert.match(field("signal-profit-summary").textContent, /2 of 2 coins/);
  assert.equal(panel.profitCharts.at(-1).points[1].tradeCount, 2);
  assert.equal(panel.tpCharts.at(-1).points[1].tradeCount, 2);
  assert.equal(panel.trailingCharts.at(-1).displayedCount, 2);
  panel.change(picker.id, "1");
  assert.equal(field("signal-peak-profit").textContent, "+2.00% (1/1)");
  assert.doesNotMatch(field("signals-results").innerHTML, /delisting-cvc/);
  panel.change(picker.id, "2");
  assert.equal(field("signal-peak-profit").textContent, "+10.00% (1/1)");
  assert.equal(field("signal-peak-median").textContent, "3 s");
  assert.equal(panel.profitCharts.at(-1).points[1].tradeCount, 1);
  assert.equal(panel.tpCharts.at(-1).points[1].tradeCount, 1);
  assert.equal(panel.trailingCharts.at(-1).displayedCount, 1);
  assert.doesNotMatch(field("signals-results").innerHTML, /delisting-aht/);
  const savedSecond = await openPanel(false, storage, assert.fail);
  assert.equal(savedSecond.document.getElementById(picker.id).value, "2");
  assert.deepEqual(Array.from(savedSecond.preloads[0].rows, r => r.ticker), ["CVC"]);
  panel.change(picker.id, "first_two");
  assert.equal(field("signal-peak-profit").textContent, "+6.00% (2/2)");
  assert.equal(queries.length, 3);
  await panel.submit();
  assert.equal(queries[3].cached_count, "1");
  assert.equal(queries[3].before_delisting, "628");
  assert.equal(queries[3].after_delisting, "628");
  const restored = await openPanel(false, storage, assert.fail);
  assert.equal(restored.document.getElementById(picker.id).value, "first_two");
  assert.equal(restored.document.getElementById("signals-results").innerHTML, table);
});

test("a hosted All selection filters by exact position and leaves single-ticker posts unchanged", async () => {
  const {schema} = await openPanel(false, new Map());
  const [first, second] = bithumbCoins;
  const triple = [first, second, {...first, ticker: "XYZ", ticker_position: 3}].map(r =>
    ({...r, ticker_count: 3, text: "$AHT, $CVC, $XYZ delisted from Bithumb spot"}));
  const single = {...first, id: 627, timestamp: "2026-12-17T07:00:00Z", text: "$AHT delisted from Bithumb spot", ticker_count: 1};
  const saved = {runId: "20", query: {schema, count: 2, action: "Delisting", ticker_limit: "all"},
    rows: [triple[1], ...triple, single, {...single, id: 626, timestamp: "2026-12-16T07:00:00Z"}]};
  const panel = await openPanel(true, new Map(), assert.fail, undefined, undefined, {latestSignals: async () => saved});
  assert.equal(panel.document.getElementById("signal-ticker-limit").value, "all");
  const visible = () => Array.from(panel.preloads.at(-1).rows, r => [r.id, r.ticker]);
  assert.deepEqual(visible(), [[628, "AHT"], [628, "CVC"], [628, "XYZ"], [627, "AHT"]]);
  panel.change("signal-ticker-limit", "3");
  assert.deepEqual(visible(), [[628, "XYZ"], [627, "AHT"]]);
  panel.change("signal-ticker-count", "single");
  assert.equal(panel.document.getElementById("signal-ticker-limit").parentElement.hidden, true);
  assert.deepEqual(visible(), [[627, "AHT"]]);
  panel.change("signal-ticker-count", "multi");
  assert.deepEqual(visible(), [[628, "XYZ"]]);
  panel.change("signal-ticker-limit", "first_two");
  assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker_position), [1, 2]);
});

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} previews saved coins across filters without borrowing history cursors`, async () => {
    const options = {localStore: new Map()};
    const check = deferred(), requests = [];
    const [first, second] = bithumbCoins;
    const replies = [{rows: [row, first, second], runId: "30"}, {rows: [first], runId: "31"}, check.promise, {rows: []}];
    const open = () => openPanel(hosted, new Map(), path => {
      requests.push(Object.fromEntries(new URL(path, "https://wirelog.test").searchParams));
      return replies.shift();
    }, undefined, undefined, options);
    let panel = await open();
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "300";
    panel.change("signal-action", "");
    await panel.submit();
    panel.change("signal-exchange", "Bithumb");
    panel.change("signal-action", "Delisting");
    panel.change("signal-ticker-count", "multi");
    panel.change("signal-ticker-limit", "1");
    await panel.submit();
    panel = await open();
    field("signal-count").value = "300";
    panel.change("signal-exchange", "Bithumb");
    panel.change("signal-action", "Delisting");
    panel.change("signal-ticker-count", "multi");
    const pending = panel.change("signal-ticker-limit", "2") || panel.submit();
    assert.equal(field("load-signals").disabled, false);
    assert.match(field("signals-status").textContent, /Showing 1 cached signal .*Checking for more matches/);
    assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker), ["CVC"]);
    assert.deepEqual(requests[2], {count: "300", lbank_through_ms: "1200500", exchange: "Bithumb", action: "Delisting", ticker_count: "multi", ticker_limit: "2"});
    check.resolve({rows: [{...second, id: 629, ticker: "NEW"}, second], runId: "32"});
    await pending;
    assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker), ["NEW", "CVC"]);
    await panel.submit();
    assert.equal(requests[3].cached_count, "2");
    assert.equal(requests[3].after_delisting, "629");
    if (hosted) assert.equal(requests[3].base_run, "32");
  });
}

test("the former two-coin archive supplies a preview of position two only", async () => {
  const {schema} = await openPanel(false, new Map());
  const previous = JSON.parse(schema).slice(0, -7);
  previous[previous.length - 1] = "2";
  const saved = {runId: "11", query: {schema: JSON.stringify(previous), count: 300}, rows: bithumbCoins};
  const check = deferred();
  const panel = await openPanel(true, new Map(), () => check.promise, undefined, undefined, {latestSignals: async () => saved});
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "300";
  panel.change("signal-action", "Delisting");
  panel.change("signal-ticker-limit", "2");
  const pending = panel.submit();
  assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker), ["CVC"]);
  assert.equal(field("signal-ticker-limit").disabled, false);
  check.resolve({rows: []});
  await pending;
  assert.equal(field("signals-results").innerHTML, "");
});

for (const [feature, offset] of [["generated charts for all exchanges", -7], ["Coin Listing", -6],
  ["feed detection", -5], ["Coin Listing announcement times", -4], ["subminute filtering", -3]]) {
  test(`a hosted lookup predating ${feature} supplies a preview without its cursors`, async () => {
    const {schema} = await openPanel(false, new Map());
    const previous = JSON.stringify(JSON.parse(schema).slice(0, offset));
    const saved = {runId: "20", query: {schema: previous, action: "Listing", count: 300}, rows: [row, roadmap]};
    let path;
    const panel = await openPanel(true, new Map(), async url => {
      path = url;
      return {rows: [row]};
    }, undefined, undefined, {latestSignals: async () => saved});
    panel.document.getElementById("signal-count").value = "300";
    const pending = panel.submit();
    assert.match(panel.document.getElementById("signals-status").textContent, /Showing 1 cached signal/);
    await pending;
    assert.equal(path, "/api/signals?count=300&action=Listing&lbank_through_ms=1200500");
  });
}

test("the last pre-LBank table is visible but its first refresh checks all coins for LBank", async () => {
  const {schema} = await openPanel(false, new Map());
  const previous = JSON.stringify(JSON.parse(schema).slice(0, -2));
  const saved = {runId: "20", query: {schema: previous, action: "Listing", count: 2}, rows: [row, roadmap]};
  let path;
  const panel = await openPanel(true, new Map(), async url => {
    path = url;
    return {rows: [row, roadmap]};
  }, undefined, undefined, {latestSignals: async () => saved});
  assert.equal(panel.preloads[0].rows.length, 2);
  panel.document.getElementById("signal-count").value = "2";
  await panel.submit();
  assert.equal(path, "/api/signals?count=2&action=Listing&lbank_through_ms=1200500");
});

test("a pre-archive table refreshes once and keeps saved CryptoListing charts in the published-only filter", async () => {
  const {schema} = await openPanel(false, new Map());
  const previous = JSON.stringify(JSON.parse(schema).slice(0, -1));
  const saved = {runId: "20", query: {schema: previous, action: "Listing", count: 1,
    include_missing_charts: false, lbank_through_ms: 1200500}, rows: [row]};
  const published = {...row, published_chart_key: "cl1-0123456789abcdef01234567"};
  const requests = [];
  const panel = await openPanel(true, new Map(), async url => {
    requests.push(new URL(url, "https://wirelog.test").searchParams);
    return {rows: requests.length === 1 ? [published] : [], runId: String(20 + requests.length)};
  }, undefined, undefined, {latestSignals: async () => saved});
  assert.equal(panel.preloads[0].rows.length, 1);
  panel.document.getElementById("signal-count").value = "1";
  await panel.submit();
  assert.equal(requests[0].has("base_run"), false);
  assert.equal(requests[0].get("include_missing_charts"), "false");
  assert.equal(panel.preloads.at(-1).rows[0].published_chart_key, published.published_chart_key);
  assert.match(panel.document.getElementById("signals-results").innerHTML, /cryptolisting\.ws\/listings\//);
  await panel.submit();
  assert.equal(requests[1].get("base_run"), "21");
});

test("cached signals without valid announcement URLs still show Telegram and copy controls", async () => {
  const {schema} = await openPanel(false, new Map());
  const saved = {version: schema, requested: 2, rows: [
    {...row, detected_at: null, currency: null, announcement_url: null, trade_times: null},
    {...row, id: 43, detected_at: null, currency: null, announcement_url: "javascript:void(0)",
      trade_times: {current: [], previous: ["2026-12-02T21:00:00Z"]}},
  ]};
  const storage = new Map([["wirelog.listingSignals", JSON.stringify(saved)]]);
  const panel = await openPanel(false, storage);
  const table = panel.document.getElementById("signals-results").innerHTML;
  assert.deepEqual(Array.from(panel.preloads[0].rows, item => item.id), [42, 43]);
  const detectionCells = [...table.matchAll(/<tr>(.*?)<\/tr>/gs)]
    .map(match => [...match[1].matchAll(/<td>(.*?)<\/td>/gs)]).filter(cells => cells.length);
  assert.equal(detectionCells.length, 2);
  for (const cells of detectionCells) {
    assert.match(cells[1][1], />—<\/span>$/);
    assert.match(cells[1][1], /at=2026-12-03T00%3A45%3A07/);
    assert.match(cells[9][1], />—<\/span>$/);
  }
  assert.match(detectionCells[0][5][1], />—<\/span>$/);
  assert.match(detectionCells[0][6][1], />—<\/span>$/);
  assert.match(detectionCells[1][5][1], />Time pending<\/span>$/);
  assert.match(detectionCells[1][6][1], />2026-12-03 00:30:00<\/span>$/);
  assert.doesNotMatch(table, /aria-label="Open announcement"|javascript:/);
  assert.match(table, /href="https:\/\/t\.me\/NewListingsFeed\/42"/);
  assert.match(table, /href="https:\/\/t\.me\/NewListingsFeed\/43"/);
  assert.equal([...table.matchAll(/<button\b[^>]*\bdata-copy-message\b/g)].length, 2);
});

test("chart-sourced detection times retain microseconds and show their source beside the copy control", async () => {
  const rows = [row, {...row, id: 43, detected_source: "CryptoListing.ws"}];
  const panel = await openPanel(false, new Map(), async () => ({rows}));
  panel.document.getElementById("signal-count").value = "2";
  await panel.submit();
  const table = panel.document.getElementById("signals-results").innerHTML;
  assert.equal((table.match(/class="signal-detection-source"/g) || []).length, 1);
  assert.match(table, /2026-12-03 00:45:06\.123456<\/span><small class="signal-detection-source">CryptoListing\.ws<\/small>/);
});

test("legacy signal snapshots restore the form without displaying unverified rows", async () => {
  const saved = {requested: 7, exchange: "Upbit", tickerLimit: "1", rows: [row]};
  const storage = new Map([["wirelog.listingSignals", JSON.stringify(saved)]]);
  const panel = await openPanel(false, storage);
  assert.match(panel.main.innerHTML, /id="signal-count"[^>]+value="7"/);
  assert.equal(panel.document.getElementById("signal-exchange").value, "Upbit");
  assert.equal(panel.document.getElementById("signal-action").value, "Listing");
  assert.equal(panel.document.getElementById("signal-ticker-limit").value, "first_two");
  assert.equal(panel.document.getElementById("signals-results").innerHTML, "");
  assert.equal(panel.preloads.length, 0);
});

function chartControl(panel, index) {
  const id = `signal-chart-${index}`;
  const detail = panel.document.getElementById(id);
  const attributes = {"aria-controls": id};
  const button = {dataset: {signalChart: String(index)}, getAttribute: name => attributes[name],
    setAttribute: (name, value) => { attributes[name] = value; }};
  const icon = {closest: selector => selector === "button" ? button : null};
  return {detail, attributes, click: () => panel.click(icon)};
}

test("chart metrics show native labels, values, direction and supporting text only on their own row", async () => {
  const rows = Array.from({length: 21}, (_, i) => ({...row, id: 100 - i, exchange: i === 1 ? "Binance" : "Upbit"}));
  const reports = new Map();
  const panel = await openPanel(false, new Map(), async () => ({rows}), (data, onMetrics) => {
    reports.set(data.id, onMetrics);
  });
  panel.document.getElementById("signal-count").value = "21";
  await panel.submit();
  function metrics(index) { return chartControl(panel, index).detail.previousElementSibling.querySelectorAll(".signal-metric"); }
  const expectedHeaders = ["Price at detection", "Retrace from 1 h peak", "Peak 10 s", "Peak 1 min", "Peak 1 h",
    "Peak 24 h", "After 5 min", "After 1 h", "After 24 h"];
  const table = panel.document.getElementById("signals-results").innerHTML;
  assert.deepEqual([...table.matchAll(/id="(signal-peak-[^"]+)"/g)].map(match => match[1]),
    ["signal-peak", ...peakPeriods.map(period => `signal-peak-${period}`)].flatMap(prefix => [`${prefix}-median`, `${prefix}-count`, `${prefix}-profit`]));
  assert.deepEqual([...table.matchAll(/<th scope="col">([^<]+)<\/th>/g)].slice(-9).map(match => match[1]), expectedHeaders);
  assert.doesNotMatch(table, /<th scope="col">Volume<\/th>/);
  const metricSpans = [...table.matchAll(/<span class="signal-metric"[^>]*>/g)];
  assert.equal(metricSpans.length, rows.length * expectedHeaders.length);
  function checkMedians(expected = {}) {
    for (const period of ["all", ...peakPeriods]) {
      const prefix = period === "all" ? "signal-peak" : `signal-peak-${period}`;
      const [value, count] = expected[period] ?? ["—", 0];
      assert.equal(panel.document.getElementById(`${prefix}-median`).textContent, value, period);
      assert.equal(panel.document.getElementById(`${prefix}-count`).textContent, `${count} peak ${count === 1 ? "time" : "times"}`, period);
    }
  }
  checkMedians();
  const sample = expectedHeaders.map(label => ({label, value: "+1.2%", detail: "$0.123 · +600 ms", direction: "up"}));
  sample[0] = {label: "Price at detection", value: "$0.121", detail: "last trade −15 ms", direction: ""};
  sample[1] = {label: "Retrace from 1 h low", value: "−4.4%", detail: "<detail>", direction: "down"};
  sample[2] = {label: "Low 10 s", value: "−2.3%", detail: "$0.118 · +400 ms", direction: "down"};
  sample[8] = {label: "After 24 h", value: "n/a", detail: "1.5 h of data", direction: ""};
  function peakTimes(...times) {
    return {metrics: [...sample], peakTimes: Object.fromEntries(times.flatMap((time, i) =>
      Number.isFinite(time) ? [[peakPeriods[i], time]] : []))};
  }
  reports.get(rows[0].id)(peakTimes(0));
  checkMedians({all: ["0 ms", 1], "10s": ["0 ms", 1]});
  assert.ok(metrics(0).every(cell => cell.dataset.state === "ready"));
  assert.match(metrics(0)[0].innerHTML, /\$0\.121/);
  assert.match(metrics(0)[0].innerHTML, /last trade −15 ms/);
  assert.match(metrics(0)[1].innerHTML, /Retrace from 1 h low/);
  assert.match(metrics(0)[1].innerHTML, /−4\.4%/);
  assert.match(metrics(0)[1].innerHTML, /&lt;detail&gt;/);
  assert.match(metrics(0)[2].innerHTML, /Low 10 s/);
  assert.match(metrics(0)[2].innerHTML, /data-direction="down">−2\.3%/);
  assert.match(metrics(0)[2].innerHTML, /\$0\.118 · \+400 ms/);
  assert.match(metrics(0)[3].innerHTML, /data-direction="up">\+1\.2%/);
  assert.match(metrics(0)[8].innerHTML, /1\.5 h of data/);
  reports.get(rows[1].id)(null);
  checkMedians({all: ["0 ms", 1], "10s": ["0 ms", 1]});
  assert.ok(metrics(1).every(cell => cell.dataset.state === "unavailable"));
  assert.ok(metrics(2).every(cell => cell.dataset.state === "loading"));
  assert.ok(metrics(20).every(cell => cell.dataset.state === "loading"));
  const low = peakTimes(undefined, 0);
  low.metrics[3] = {...low.metrics[3], label: "Low 1 min", direction: "down"};
  reports.get(rows[3].id)(low);
  checkMedians({all: ["0 ms", 2], "10s": ["0 ms", 1], "1m": ["0 ms", 1]});
  reports.get(rows[2].id)(peakTimes(100, 800, 4000, 8000));
  checkMedians({all: ["450 ms", 6], "10s": ["50 ms", 2], "1m": ["400 ms", 2], "1h": ["4 s", 1], "24h": ["8 s", 1]});
  reports.get(rows[20].id)(peakTimes(10000, 15000, 16000, 20000));
  assert.ok(metrics(20).every(cell => cell.dataset.state === "ready"), "data arrives without scrolling or rendering a chart");
  assert.equal(panel.mounts.length, 0);
  checkMedians({all: ["6 s", 10], "10s": ["100 ms", 3], "1m": ["800 ms", 3], "1h": ["10 s", 2], "24h": ["14 s", 2]});
  // This signal repeats 100 ms in three columns. Another signal also peaked at 100 ms.
  reports.get(rows[4].id)(peakTimes(100, 100, 100, 5000));
  const loaded = {all: ["4.5 s", 12], "10s": ["100 ms", 4], "1m": ["450 ms", 4], "1h": ["4 s", 3], "24h": ["8 s", 3]};
  checkMedians(loaded);

  const oldReport = reports.get(rows[0].id);
  panel.change("signal-exchange", "Binance");
  checkMedians();
  reports.get(rows[1].id)(null);
  oldReport(peakTimes(999, 888, 777, 666));
  assert.ok(metrics(0).every(cell => cell.dataset.state === "unavailable"));
  checkMedians();
  panel.change("signal-exchange", "");
  checkMedians(loaded);
});

test("only the Upbit RITUAL listing is excluded from summaries and profit charts", async () => {
  const ritual = {...row, id: 44, ticker: "RITUAL", ticker_count: 1, text: "$RITUAL listed on Upbit spot"};
  const rows = [ritual, {...ritual, id: 43, exchange: "Bithumb", text: "$RITUAL listed on Bithumb spot"}, row,
    {...ritual, id: 41, action: "Delisting", text: "$RITUAL delisted from Upbit spot"}];
  const reports = new Map();
  const panel = await openPanel(false, new Map(), async () => ({rows}), (data, report) => {
    reports.set(data.id, report);
  });
  const field = id => panel.document.getElementById(id);
  panel.change("signal-action", "");
  field("signal-count").value = String(rows.length);
  await panel.submit();
  panel.change("signal-action", "Listing");
  for (const id of [43, 42]) {
    reports.get(id)({peakTimes: {"10s": 2000}, entryAt: exactFill, profitAt: () => 0.1, shadowCandles: () => [],
      takeProfitWindow: () => ({peakProfit: 0.1, timeoutProfit: 0.1})});
  }
  assert.equal(field("signal-peak-profit").textContent, "+10.00% (2/2)", "no wait for Upbit RITUAL");
  reports.get(44)({metrics: [{label: "Price at detection", value: "$0.123"}], peakTimes: {"10s": 9000, "1h": 60000},
    profitAt: assert.fail, takeProfitWindow: assert.fail});
  assert.match(field("signals-results").innerHTML, /\$RITUAL listed on Upbit spot/);
  assert.match(field("signal-chart-0").previousElementSibling.querySelectorAll(".signal-metric")[0].innerHTML, /\$0\.123/);
  assert.equal(field("signal-peak-count").textContent, "2 peak times");
  assert.equal(field("signal-peak-10s-count").textContent, "2 peak times");
  assert.equal(field("signal-peak-1h-median").textContent, "—");
  assert.equal(field("signal-peak-profit").textContent, "+10.00% (2/2)");
  assert.match(field("signal-profit-summary").textContent, /2 of 2 signals/);
  assert.equal(panel.profitCharts.at(-1).points[1].tradeCount, 2);
  assert.equal(panel.tpCharts.at(-1).points[10].tradeCount, 2);
  assert.equal(panel.trailingCharts.at(-1).displayedCount, 2);
  assert.equal(panel.trailingCharts.at(-1).points[10].tradeCount, 2);

  panel.change("signal-exchange", "Bithumb");
  assert.equal(field("signal-peak-profit").textContent, "+10.00% (1/1)");
  panel.change("signal-exchange", "Upbit");
  panel.change("signal-ticker-count", "single");
  assert.match(field("signals-results").innerHTML, /\$RITUAL listed on Upbit spot/);
  assert.equal(field("signal-peak-count").textContent, "0 peak times");
  assert.equal(field("signal-peak-profit").textContent, "—");
  assert.match(field("signal-profit-summary").textContent, /no displayed signal is eligible/i);
  assert.equal(field("signal-profit-plot").textContent, "");
  assert.equal(field("signal-tp-plot").textContent, "");
  assert.equal(field("signal-trailing-plot").textContent, "");

  panel.change("signal-action", "Delisting");
  reports.get(41)({peakTimes: {"10s": 3000}, profitAt: () => 0.05});
  assert.equal(field("signal-peak-profit").textContent, "+5.00% (1/1)");
});

test("profit averages all priced signals at each median peak time", async () => {
  const rows = Array.from({length: 21}, (_, i) => ({...row, id: i + 1, exchange: i < 2 ? "Binance" : "Upbit"}));
  const reports = new Map(), storage = new Map();
  let requests = 0;
  const panel = await openPanel(false, storage, async () => { requests++; return {rows}; }, (data, report) => {
    reports.set(data.id, report);
  });
  const field = id => panel.document.getElementById(id);
  const profits = () => ["signal-peak", ...peakPeriods.map(period => `signal-peak-${period}`)]
    .map(prefix => field(`${prefix}-profit`).textContent);
  function editDelay(value, valid = true) {
    panel.input(Object.assign(field("signal-delay"), {valueAsNumber: value, validity: {valid}, reportValidity: () => valid}));
  }
  assert.match(panel.main.innerHTML, /for="signal-delay">Trade delay \(ms\)<\/label>/);
  assert.match(panel.main.innerHTML, /id="signal-delay"[^>]+min="0"[^>]+value="500"/);
  const peaks = times => Object.fromEntries(times.map((time, i) => [peakPeriods[i], time]));
  field("signal-count").value = "21";
  await panel.submit();
  const firstReturns = new Map([[500, 0.80], [0, -0.20]]);
  reports.get(1)({peakTimes: peaks([1000, 16000, 60000, 100000]), profitAt: (exitMs, delayMs) => firstReturns.get(delayMs)});
  reports.get(2)({peakTimes: peaks([4000, 18000.25, 90000, 180000]), profitAt: () => -0.02});
  // This coin has prices but no peak times of its own.
  const third = new Map([[39000.125, -0.01], [2500, 0], [17000.125, 0.04], [75000, 0.05]]);
  reports.get(3)({peakTimes: {}, profitAt: ms => third.get(ms)});
  for (let id = 4; id <= 20; id++) reports.get(id)(null);
  assert.equal(field("signal-peak-1m-median").textContent, "17 s");
  assert.deepEqual(profits(), Array(5).fill("—"));
  reports.get(21)(null);
  assert.deepEqual(profits(), ["+25.67% (3/21)", "+26.00% (3/21)", "+27.33% (3/21)", "+27.67% (3/21)", "+39.00% (2/21)"]);
  const preloadCount = panel.preloads.length;
  editDelay(2500.5);
  assert.equal(profits()[1], "— (peak before entry)");
  assert.equal(field("signal-peak-10s-median").textContent, "2.5 s");
  editDelay(NaN, false);
  assert.deepEqual(profits(), Array(5).fill("—"));
  editDelay(0);
  assert.deepEqual(profits(), ["-7.67% (3/21)", "-7.33% (3/21)", "-6.00% (3/21)", "-5.67% (3/21)", "-11.00% (2/21)"]);
  assert.equal(requests, 1);
  assert.equal(panel.preloads.length, preloadCount);
  panel.change("signal-delay", "0");
  const restored = await openPanel(false, storage);
  assert.match(restored.main.innerHTML, /id="signal-delay"[^>]+value="0"/);
  editDelay(500);
  panel.change("signal-exchange", "Binance");
  assert.deepEqual(profits(), Array(5).fill("+39.00% (2/2)"));
  await panel.submit();
  assert.deepEqual(profits(), Array(5).fill("—"));
});

test("the exit chart compares full holds and labels partial results when none reach the deadline", async () => {
  const rows = Array.from({length: 21}, (_, i) => ({...row, id: i + 1, exchange: i === 0 ? "Binance" : "Upbit"}));
  const reports = new Map();
  const panel = await openPanel(false, new Map(), async () => ({rows}), (data, report) => {
    reports.set(data.id, report);
  });
  const field = id => panel.document.getElementById(id);
  const editDelay = value => panel.input(Object.assign(field("signal-delay"), {
    valueAsNumber: value, validity: {valid: Number.isFinite(value)}, reportValidity: () => Number.isFinite(value),
  }));
  const samples = points => Array.from(points, ({profit, tradeCount}) => [profit, tradeCount]);
  field("signal-count").value = String(rows.length);
  await panel.submit();
  reports.get(1)({peakTimes: {}, entryAt: exactFill, profitAt: (exit, entry) => (exit - entry) / 100000, shadowCandles: () => [],
    takeProfitWindow: () => ({peakProfit: 12, timeoutProfit: 12})});
  // This signal has an entry quote but no subsequent observation in the 20-minute window.
  reports.get(2)({peakTimes: {}, entryAt: exactFill, profitAt: (exit, entry) => exit === entry ? 0 : null, takeProfitWindow: () => null});
  for (let id = 3; id <= 20; id++) reports.get(id)(null);
  assert.equal(panel.profitCharts.length, 0);

  // The final signal has a priced entry at +500 ms, and coverage ends at +2.5 s.
  reports.get(21)({peakTimes: {}, shadowCandles: () => [], entryAt: exactFill, profitAt: (exit, entry) =>
    entry < 100 || exit > 2500 ? null : -(exit - entry) / 200000,
    takeProfitWindow: entry => entry < 100 ? null : {peakProfit: 0, timeoutProfit: null}});
  const chart = panel.profitCharts.at(-1);
  assert.equal(panel.tpCharts.at(-1).points[0].tradeCount, 2);
  assert.equal(panel.tpCharts.at(-1).points[37].tradeCount, 1);
  assert.match(field("signal-profit-summary").textContent, /1 of 21 signals with prices through 20 minutes/);
  const table = field("signals-results").innerHTML;
  assert.ok(table.indexOf(`id="${chart.container.id}"`) > table.indexOf("</table>"));
  assert.equal(panel.mounts.length, 0, "data alone suffices for the portfolio chart");
  assert.equal(chart.delayMs, 500);
  assert.equal(chart.points.length, 1201);
  assert.deepEqual(samples(chart.points), Array.from({length: 1201}, (_, i) => [i / 100, 1]),
    "partial trades can hit targets but cannot change the exit-time sample");

  const renders = panel.profitCharts.length;
  editDelay(NaN);
  assert.equal(panel.profitCharts.length, renders);
  assert.equal(chart.container.textContent, "");
  assert.match(field("signal-profit-summary").textContent, /valid trade delay/i);
  editDelay(0.25);
  const delayed = panel.profitCharts.at(-1);
  assert.equal(delayed.delayMs, 0.25);
  assert.deepEqual(samples(delayed.points), Array.from({length: 1201}, (_, second) => [second / 100, 1]));
  panel.change("signal-exchange", "Upbit");
  for (let id = 2; id <= 20; id++) reports.get(id)(null);
  assert.equal(panel.profitCharts.at(-1), delayed, "no displayed trade can enter at this delay");
  assert.equal(field("signal-profit-plot").textContent, "");
  assert.match(field("signal-profit-summary").textContent, /no eligible signal/i);
  editDelay(500);
  const filtered = panel.profitCharts.at(-1);
  assert.match(field("signal-profit-summary").textContent, /Partial history.*20 minutes/);
  assert.deepEqual(samples(filtered.points.slice(0, 3)), [[0, 1], [-0.005, 1], [-0.01, 1]]);
  assert.ok(filtered.points.slice(3).every(point => point.profit === null && point.tradeCount === 0),
    "a gap has zero priced trades");
});

test("the TP chart averages filled targets and timed exits across participating signals", async () => {
  const rows = [row, {...row, id: 43, exchange: "Binance"}, {...row, id: 44}];
  const reports = new Map();
  const panel = await openPanel(false, new Map(), async () => ({rows}), (data, report) => {
    reports.set(data.id, report);
  });
  const field = id => panel.document.getElementById(id);
  function report(id, peakProfit, timeoutProfit) {
    reports.get(id)({peakTimes: {}, entryAt: exactFill, profitAt: () => 0, shadowCandles: () => [], takeProfitWindow(entryMs, exitMs) {
      assert.equal(exitMs, entryMs + 1200000);
      return {peakProfit: entryMs === 500 ? peakProfit : 0, timeoutProfit};
    }});
  }
  function check(percent, expectedProfit, count) {
    const point = panel.tpCharts.at(-1).points[percent];
    assert.equal(point.tradeCount, count);
    if (expectedProfit === null) assert.equal(point.profit, null);
    else assert.ok(Math.abs(point.profit - expectedProfit) < 1e-12, `TP ${percent}%: ${point.profit}`);
  }
  field("signal-count").value = "3";
  await panel.submit();
  report(42, 0.25, -0.05);
  report(43, 0.1 - Number.EPSILON, null);
  assert.equal(panel.tpCharts.length, 0);
  assert.match(field("signal-tp-summary").textContent, /Loading chart data/);
  report(44, 1.2, 0.15);
  const table = field("signals-results").innerHTML;
  assert.ok(table.indexOf('id="signal-tp-plot"') > table.indexOf("</table>"));
  assert.equal(panel.tpCharts.at(-1).points.length, 301);
  check(0, 0, 3);
  check(10, 0.10, 3);
  check(11, 0.11, 2);
  check(25, 0.25, 2);
  check(26, 0.105, 2);
  check(100, 0.475, 2);
  check(120, 0.575, 2);
  check(121, 0.05, 2);
  check(300, 0.05, 2);
  report(44, 3, 0.15);
  check(300, 1.475, 2);

  panel.change("signal-exchange", "Binance");
  check(10, 0.10, 1);
  check(11, null, 0);
  panel.input(Object.assign(field("signal-delay"), {valueAsNumber: 1250.5, validity: {valid: true}}));
  check(0, 0, 1);
  check(1, null, 0);
  panel.input(Object.assign(field("signal-delay"), {valueAsNumber: NaN, validity: {valid: false}}));
  assert.equal(field("signal-tp-plot").textContent, "");
  assert.match(field("signal-tp-summary").textContent, /valid trade delay/);
});

async function preloadMeasurement(doc) {
  const window = {};
  const us = Date.parse(row.detected_at) * 1000 + 456;
  vm.runInNewContext(chartScript, {window, URL, TextEncoder, AbortSignal, AbortController,
    document: {currentScript: {src: "http://localhost/static/signal-chart.js"}},
    fetch: async () => Response.json({us, ...doc})});
  let measurement;
  await window.wirelogSignalChart.preload([row], new AbortController().signal, (_, data) => { measurement = data; });
  return measurement;
}

// Prices are delta encoded. The pre-signal baseline and the fill at +500 ms
// both cost 100. At +1 s the price moves by gain, then stays flat through end.
function delayedTrades(gain, end = 86401000) {
  return {t: [-100000, 600000, 500000, end * 1000 - 1000000], p: [100, 0, gain, 0]};
}

async function savedPortfolio(hosted, duration = 1, flags = {}, supplementReady) {
  const item = {...row, chart_key: "cb1-listing-42-" + "a".repeat(24),
    lbank_chart_key: "lb1-listing-42-" + "b".repeat(24), ...flags};
  // The trade at one second changes the return if the entry delay moves
  // from 500 to 1,000 ms. Both histories cover a full day at either delay.
  const prices = (venue, gain) => preloadMeasurement({tk: row.ticker, venue, mk: {q: 1, v: venue, tr: delayedTrades(gain)}});
  const main = await prices("binance_spot", 10), supplement = await prices("lbank_spot", -20);
  const extra = [];
  const options = {repository: "owner/repo", signalCache: signalBackup(), localStore: new Map(),
    async preloadLbank(rows, signal, report) {
      extra.push(rows[0].lbank_chart_key);
      if (supplementReady) await supplementReady;
      report(0, supplement.lbank);
    }};
  const open = (request = assert.fail) => openPanel(hosted, new Map(), request, (_, report) => report(main), undefined, options);
  const panel = await open(async () => ({rows: [item], runId: "21"}));
  panel.document.getElementById("signal-count").value = "1";
  panel.input({id: "signal-duration", valueAsNumber: duration, validity: {valid: true}});
  await panel.submit();
  await flush();
  assert.equal(panel.preloads.length, 1);
  assert.deepEqual(extra.splice(0), [item.lbank_chart_key]);
  return {panel, open, options, extra, main};
}

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} restores all six interactive plots, metrics and peaks without preloading prices`, async () => {
    const duration = hosted ? 1440 : 1;
    const {open, extra} = await savedPortfolio(hosted, duration);
    const panel = await open();
    const field = id => panel.document.getElementById(id);
    assert.equal(panel.preloads.length, 0);
    assert.equal(extra.length, 0);
    const metrics = chartControl(panel, 0).detail.previousElementSibling.querySelectorAll(".signal-metric");
    assert.ok(metrics.every(cell => cell.dataset.state === "ready"));
    assert.match(metrics[2].innerHTML, /data-direction="up">\+10\.0%/);
    assert.equal(field("signal-peak-median").textContent, "1 s");
    assert.equal(field("signal-peak-10s-count").textContent, "1 peak time");
    assert.equal(field("signal-peak-profit").textContent, "+10.00% (1/1)");
    const chart = (renders, id) => renders.findLast(render => render.container.id === "signal-" + id + "-plot");
    for (const [prefix, profit] of [["", 0.1], ["lbank-", -0.2]]) {
      const time = chart(panel.profitCharts, prefix + "profit");
      const tp = chart(panel.tpCharts, prefix + "tp");
      const stop = chart(panel.trailingCharts, prefix + "trailing");
      assert.equal(time.delayMs, 500);
      assert.equal(time.points.length, duration * 60 + 1);
      assert.deepEqual({...time.points[0]}, {profit: 0, tradeCount: 1});
      assert.deepEqual({...time.points[1]}, {profit, tradeCount: 1});
      assert.equal(tp.points.length, 301);
      assert.equal(stop.points.length, 51);
      assert.equal(stop.displayedCount, 1);
      for (const render of [time, tp, stop]) {
        assert.deepEqual({...render.points.at(-1)}, {profit, tradeCount: 1});
        assert.equal(render.container.textContent, "Rendered chart");
      }
    }
    if (hosted) panel.input({id: "signal-delay", valueAsNumber: 1000, validity: {valid: true}});
    else panel.change("signal-profit-method", "median");
    await flush();
    assert.equal(panel.preloads.length, 1);
    assert.equal(extra.length, 1);
    for (const prefix of ["", "lbank-"]) {
      if (hosted) {
        const time = chart(panel.profitCharts, prefix + "profit");
        assert.equal(time.delayMs, 1000);
        assert.deepEqual({...time.points.at(-1)}, {profit: 0, tradeCount: 1});
      } else {
        assert.equal(chart(panel.tpCharts, prefix + "tp").method, "median");
        assert.equal(chart(panel.trailingCharts, prefix + "trailing").method, "median");
      }
    }
  });
}

test("expanding a cached row leaves all portfolio charts intact and a new hosted method survives reload", async () => {
  const {open, extra, main} = await savedPortfolio(true);
  const panel = await open();
  const control = chartControl(panel, 0);
  await control.click();
  panel.mounts[0].report(main);
  await flush();
  assert.equal(panel.preloads.length, 0);
  assert.equal(panel.profitCharts.length, 2);
  assert.equal(panel.tpCharts.length, 2);
  assert.equal(panel.trailingCharts.length, 2);
  await control.click();
  panel.change("signal-profit-method", "median");
  await flush();
  assert.equal(extra.splice(0).length, 1);
  const reopened = await open();
  assert.equal(reopened.preloads.length, 0);
  assert.equal(extra.length, 0);
  assert.equal(reopened.document.getElementById("signal-profit-method").value, "median");
  assert.equal(reopened.tpCharts.at(-1).method, "median");
  assert.equal(reopened.trailingCharts.at(-1).method, "median");
});

test("changed LBank sources and malformed plot snapshots fall back to price histories", async () => {
  const {options, open, extra} = await savedPortfolio(false);
  const {localStore, signalCache} = options;
  assert.ok(await signalCache.get("local", "signals-plots-v1"));
  const saved = JSON.parse(localStore.get("wirelog.listingSignals"));
  const replacement = "lb1-listing-42-" + "c".repeat(24);
  saved.rows[0].lbank_chart_key = replacement;
  localStore.set("wirelog.listingSignals", JSON.stringify(saved));
  const changed = await open();
  assert.equal(changed.preloads.length, 1);
  assert.deepEqual(extra.splice(0), [replacement]);
  const truncated = await signalCache.get("local", "signals-plots-v1");
  truncated.groups[1].profit.pop();
  await signalCache.put("local", "signals-plots-v1", truncated);
  const repaired = await open();
  assert.equal(repaired.preloads.length, 1);
  assert.deepEqual(extra, [replacement]);
  assert.equal(repaired.profitCharts.at(-1).points[1].profit, -0.2);
});

test("plots from before the full-day coverage fix are recalculated from existing prices", async () => {
  const {options, open} = await savedPortfolio(false);
  const saved = await options.signalCache.get("local", "signals-plots-v1");
  const [calculation, ...signature] = JSON.parse(saved.signature);
  assert.equal(calculation, "first-trade-v2");
  saved.signature = JSON.stringify(["first-trade-v1", ...signature]);
  saved.groups[0].profit[1].profit = 0.9;
  await options.signalCache.put("local", "signals-plots-v1", saved);
  const refreshed = await open();
  assert.equal(refreshed.preloads.length, 1);
  assert.equal(refreshed.profitCharts[0].points[1].profit, 0.1);
});

test("unfinished LBank histories show a cached preview and recheck prices before replacing it", async () => {
  const {open, extra, options} = await savedPortfolio(false, 1, {lbank_chart_pending: true});
  assert.equal((await options.signalCache.get("local", "signals-plots-v1")).recheck, true);
  const ready = deferred();
  const latest = (await preloadMeasurement({venue: "lbank_spot", mk: {q: 1, v: "lbank_spot", tr: delayedTrades(25)}})).lbank;
  options.preloadLbank = async (rows, signal, report) => {
    extra.push(rows[0].lbank_chart_key);
    await ready.promise;
    report(0, latest);
  };
  const reopened = await open();
  assert.equal(reopened.preloads.length, 1);
  assert.equal(extra.length, 1);
  const summary = reopened.document.getElementById("signal-lbank-profit-summary");
  assert.match(summary.textContent, /Saved preview/);
  assert.match(reopened.document.getElementById("signal-chart-progress").textContent, /Refreshing saved charts.*0 of 1/);
  assert.equal(reopened.profitCharts.at(-1).points[1].profit, -0.2);
  ready.resolve();
  await flush();
  assert.doesNotMatch(summary.textContent, /Saved preview/);
  assert.equal(reopened.profitCharts.at(-1).points[1].profit, 0.25);
});

test("leaving before a supplemental price arrives never saves the partial charts", async () => {
  const ready = deferred();
  const {panel, options} = await savedPortfolio(true, 1, {}, ready.promise);
  const snapshot = () => options.signalCache.get(options.repository, "signals-plots-v1");
  assert.equal(panel.profitCharts.at(-1).container.id, "signal-profit-plot");
  assert.equal(await snapshot(), null);
  panel.location.hash = "#candles";
  await panel.navigate();
  ready.resolve();
  await flush();
  assert.equal(await snapshot(), null);
});

test("a delayed chart snapshot cannot render after navigation", async () => {
  const {open, options, extra} = await savedPortfolio(true);
  const ready = deferred(), disk = options.signalCache;
  let reading = false;
  options.signalCache = {...disk, async get(scope, key) {
    if (key === "signals-plots-v1") {
      reading = true;
      await ready.promise;
    }
    return disk.get(scope, key);
  }};
  const panel = await open();
  assert.ok(reading);
  panel.location.hash = "#candles";
  await panel.navigate();
  ready.resolve();
  await flush();
  assert.match(panel.main.innerHTML, /class="candle-viewer"/);
  assert.equal(panel.preloads.length + extra.length, 0);
  assert.equal(panel.profitCharts.length + panel.tpCharts.length + panel.trailingCharts.length, 0);
});

test("each profit chart is followed by the same calculation using only eligible LBank prices", async () => {
  const rows = [row, {...row, ticker: "B", ticker_position: 2, lbank_chart_key: "lb1-listing-42-b"},
    {...row, ticker: "C", id: 41, ticker_count: 1, exchange: "Bithumb"}];
  const market = (v, gain, extra = {}) => preloadMeasurement({venue: v, stats: {p0: 100}, mk: {q: 1, v,
    tr: {t: [-100000, 600000, 500000, 2000000, 58500000], p: [100, 0, gain, 0, 0]}, ...extra}});
  const primary = await Promise.all([
    market("lbank_spot", 10, {b: {s: [0], c: [180], h: [200], l: [50]}}),
    market("binance_perp", 40), market("binance_spot", -50),
  ]);
  const extra = await market("lbank_perp", -20);
  const ready = deferred();
  const panel = await openPanel(true, new Map(), async () => ({rows}),
    (item, report) => report(primary[rows.indexOf(item)]), undefined, {
      async preloadLbank(items, signal, report) {
        await ready.promise;
        if (!signal.aborted) report(items.indexOf(rows[1]), extra.lbank);
      },
    });
  const field = id => panel.document.getElementById(id);
  const edit = (name, value) => panel.input({id: "signal-" + name, valueAsNumber: value, validity: {valid: true}});
  const latest = (list, id) => list.findLast(chart => chart.container.id === "signal-" + id + "-plot");
  field("signal-count").value = "2";
  edit("duration", 1);
  await panel.submit();
  const table = field("signals-results").innerHTML;
  assert.deepEqual([...table.matchAll(/id="signal-([\w-]+)-plot"/g)].map(match => match[1]),
    ["trailing", "lbank-trailing", "profit", "lbank-profit", "tp", "lbank-tp"]);
  assert.equal((table.match(/>LBank only</g) || []).length, 3);
  const original = latest(panel.profitCharts, "profit");
  assert.equal(original.points[10].tradeCount, 3);
  assert.ok(Math.abs(original.points[10].profit - 0.7 / 3) < 1e-12);
  assert.match(field("signal-lbank-profit-progress").textContent, /Preliminary.*2 of 3 rows checked/);
  assert.equal(latest(panel.profitCharts, "lbank-profit").points[10].tradeCount, 1);
  assert.equal(latest(panel.trailingCharts, "lbank-trailing").displayedCount, 1);
  ready.resolve();
  await flush();
  assert.equal(field("signal-lbank-profit-progress").textContent, "");
  assert.equal(latest(panel.profitCharts, "profit"), original);
  const compare = latest(panel.profitCharts, "lbank-profit");
  assert.deepEqual({...compare.points[10]}, {profit: -0.05, tradeCount: 2});
  assert.match(field("signal-lbank-profit-summary").textContent, /2 of 2 coins/);
  assert.deepEqual({...latest(panel.tpCharts, "lbank-tp").points[40]}, {profit: -0.05, tradeCount: 2});
  assert.equal(latest(panel.tpCharts, "tp").points[40].tradeCount, 3);
  assert.equal(latest(panel.trailingCharts, "lbank-trailing").displayedCount, 2);
  assert.deepEqual({...latest(panel.trailingCharts, "lbank-trailing").points[50]}, {profit: -0.05, tradeCount: 2});
  panel.change("signal-profit-method", "median");
  panel.change("signal-tp-source", "close");
  panel.change("signal-trailing-interval", "1");
  panel.change("signal-trailing-source", "close");
  panel.change("signal-trailing-basis", "profit");
  for (const prefix of ["", "lbank-"]) {
    assert.equal(latest(panel.tpCharts, prefix + "tp").method, "median");
    const stop = latest(panel.trailingCharts, prefix + "trailing");
    assert.equal(stop.method, "median");
    assert.equal(stop.basis, "profit");
  }
  edit("delay", 1000);
  assert.equal(latest(panel.profitCharts, "lbank-profit").delayMs, 1000);
  edit("duration", 2);
  assert.equal(latest(panel.profitCharts, "profit").points.length, 121);
  for (const chart of ["profit", "tp", "trailing"]) {
    assert.equal(field("signal-lbank-" + chart + "-plot").textContent, "");
    assert.match(field("signal-lbank-" + chart + "-summary").textContent, /0 of 2 coins.*2 minutes/);
    assert.equal(field("signal-lbank-" + chart + "-history").hidden, false);
  }
  panel.change("signal-exchange", "Bithumb");
  for (const chart of ["profit", "tp", "trailing"]) {
    assert.equal(field("signal-lbank-" + chart + "-plot").textContent, "");
    assert.match(field("signal-lbank-" + chart + "-summary").textContent, /No displayed coins.*LBank/);
  }
  assert.equal(latest(panel.profitCharts, "profit").points[1].tradeCount, 0);
});

test("all-exchange multi listings preview full-day primary charts in batches and save only the settled results", async () => {
  const rows = Array.from({length: 157}, (_, i) => ({...row, id: 1000 - i, ticker: "TOKEN" + i,
    exchange: i % 2 ? "Binance" : "Upbit", ticker_position: 1,
    lbank_miss_key: "lbm1-listing-" + (1000 - i) + "-" + "a".repeat(24)}));
  const timers = new Map(), signalCache = signalBackup(), repository = "owner/repo";
  const prices = gain => preloadMeasurement({mk: {q: 1, tr: delayedTrades(gain)}});
  const first = await prices(20), last = await prices(-10);
  const panel = await openPanel(true, new Map(), async path => {
    assert.deepEqual(Object.fromEntries(new URL(path, "https://example.test").searchParams),
      {action: "Listing", ticker_count: "multi", ticker_limit: "1", count: "950", lbank_through_ms: "86400500"});
    return {rows, runId: "123"};
  }, undefined, undefined, {repository, signalCache, timing: {
    setTimeout(fn, ms) { timers.set(fn, ms); return fn; }, clearTimeout(fn) { timers.delete(fn); },
  }});
  const field = id => panel.document.getElementById("signal-" + id);
  field("count").value = "950";
  panel.change("signal-ticker-count", "multi");
  panel.change("signal-ticker-limit", "1");
  panel.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
  await panel.submit();
  const {report} = panel.preloads[0];
  report(0, first);
  for (let i = 1; i < 155; i++) report(i, null);
  assert.equal(timers.size, 1, "fast disk reads share one preview");
  const [preview] = timers.keys();
  preview();
  await flush();
  assert.equal(panel.profitCharts.length, 1);
  assert.equal(panel.profitCharts[0].points.length, 86401);
  assert.deepEqual({...panel.profitCharts[0].points.at(-1)}, {tradeCount: 1, profit: 0.2});
  assert.equal(panel.tpCharts[0].points[100].tradeCount, 1);
  assert.equal(panel.trailingCharts[0].points[50].tradeCount, 1);
  assert.match(field("chart-progress").textContent, /155 of 157 rows checked/);
  for (const kind of ["profit", "tp", "trailing"]) {
    assert.match(field(kind + "-progress").textContent, /Preliminary.*155 of 157 rows checked/);
    assert.equal(field(kind + "-retry").hidden, true);
  }
  assert.equal(await signalCache.get(repository, "signals-plots-v1"), null);
  report(155, first);
  assert.equal(panel.profitCharts.length, 1, "keep the preview visible until the next batch");
  assert.match(field("tp-progress").textContent, /156 of 157/);
  report(156, last);
  await flush();
  assert.equal(timers.size, 0);
  assert.equal(panel.profitCharts.length, 2);
  assert.equal(panel.profitCharts.at(-1).points.at(-1).tradeCount, 3);
  assert.ok(Math.abs(panel.profitCharts.at(-1).points.at(-1).profit - 0.1) < 1e-12);
  assert.equal(panel.tpCharts.at(-1).points[100].tradeCount, 3);
  assert.equal(panel.trailingCharts.at(-1).points[50].tradeCount, 3);
  assert.match(field("profit-summary").textContent, /3 of 157 signals/);
  assert.equal(field("profit-progress").textContent, "");
  assert.equal(field("chart-progress").hidden, true);
  const saved = await signalCache.get(repository, "signals-plots-v1");
  assert.equal(saved.groups[0].profit.at(-1).tradeCount, 3);
});

test("primary retries include LBank misses and leave separate failed or successful LBank downloads alone", async () => {
  const rows = [
    {...row, lbank_chart_key: "lb1-listing-42"},
    {...row, id: 41, ticker: "SECOND", lbank_miss_key: "lbm1-listing-41-" + "a".repeat(24)},
    {...row, id: 40, ticker: "THIRD", lbank_chart_key: "lb1-listing-40"},
  ];
  const prices = {peakTimes: {}, entryAt: exactFill, profitAt: () => 0.1, shadowCandles: () => [],
    takeProfitWindow: () => ({peakProfit: 0.1, timeoutProfit: 0.1})};
  const extra = [];
  let retry = false;
  const panel = await openPanel(true, new Map(), async () => ({rows, runId: "123"}), (item, report) => {
    if (item.id === 40 || retry) report(prices);
    else report(null, true);
  }, undefined, {async preloadLbank(items, signal, report) {
    extra.push(Array.from(items, item => item.id));
    items.forEach((item, i) => item.id === 40 && !retry ? report(i, null, true) : report(i, prices));
  }});
  const field = id => panel.document.getElementById("signal-" + id);
  const clickRetry = retryDownloads => {
    const button = {dataset: {retryDownloads}, closest: selector => selector === "button" ? button : null};
    return panel.click(button);
  };
  field("count").value = "3";
  await panel.submit();
  await flush();
  assert.match(panel.document.getElementById("signals-results").innerHTML, /data-retry-downloads="primary"/);
  assert.match(field("tp-progress").textContent, /2 chart downloads failed/);
  assert.equal(field("trailing-retry").hidden, false);
  assert.match(field("lbank-tp-progress").textContent, /1 chart download failed/);
  const originalLbank = panel.profitCharts.findLast(c => c.container.id === "signal-lbank-profit-plot");
  retry = true;
  await clickRetry("primary");
  await flush();
  assert.deepEqual(Array.from(panel.preloads[1].rows, item => item.id), [42, 41]);
  assert.deepEqual(extra, [[42, 40]]);
  assert.equal(field("profit-progress").textContent, "");
  assert.equal(field("trailing-retry").hidden, true);
  assert.match(field("profit-summary").textContent, /3 of 3 signals/);
  assert.equal(panel.profitCharts.findLast(c => c.container.id === "signal-lbank-profit-plot"), originalLbank);
  assert.equal(field("lbank-trailing-retry").hidden, false);
  await clickRetry("");
  await flush();
  assert.deepEqual(extra, [[42, 40], [40]]);
  assert.equal(panel.preloads.length, 2);
  assert.equal(field("lbank-trailing-progress").textContent, "");
  assert.equal(field("lbank-trailing-retry").hidden, true);
});

test("full-day LBank charts show usable downloads while a slow market waits, and retry only failed files", async () => {
  const rows = Array.from({length: 822}, (_, i) => ({...row, id: 1000 - i, ticker: "TOKEN" + i, ticker_count: 1,
    ...(i < 4 ? {lbank_chart_key: "lb1-listing-" + (1000 - i)} :
      {lbank_miss_key: "lbm1-listing-" + (1000 - i) + "-" + "a".repeat(24)})}));
  const chart = async (delta, end) => (await preloadMeasurement({venue: "lbank_spot", mk: {q: 1, v: "lbank_spot",
    tr: delayedTrades(delta, end)}})).lbank;
  const good = await chart(20, 86400500), short = await chart(99, 86400000);
  const recovery = await chart(-10, 86400500);
  const slow = deferred(), calls = [];
  let lookups = 0;
  const panel = await openPanel(true, new Map(), async path => {
    lookups++;
    assert.match(path, /count=950/);
    assert.match(path, /lbank_through_ms=86400500/);
    return {rows, runId: "123"};
  }, undefined, undefined, {async preloadLbank(items, signal, report) {
    calls.push(Array.from(items, item => item.lbank_chart_key).filter(Boolean));
    if (calls.length > 1) return report(0, recovery);
    report(0, good);
    report(1, short);
    report(2, good);
    await slow.promise;
    throw new Error("Last response failed to decode");
  }});
  const field = id => panel.document.getElementById("signal-lbank-" + id);
  const latest = (list, id) => list.findLast(chart => chart.container.id === "signal-lbank-" + id + "-plot");
  panel.document.getElementById("signal-count").value = "950";
  panel.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
  await panel.submit();
  for (const kind of ["trailing", "tp", "profit"]) {
    assert.match(field(kind + "-progress").textContent, /Preliminary.*821 of 822 rows checked/);
    assert.doesNotMatch(field(kind + "-summary").textContent, /Loading chart data/);
  }
  assert.equal(latest(panel.profitCharts, "profit").points.length, 86401);
  assert.equal(latest(panel.trailingCharts, "trailing").displayedCount, 1);
  assert.equal(latest(panel.tpCharts, "tp").points[100].tradeCount, 1);
  slow.resolve();
  await flush();
  assert.match(field("tp-progress").textContent, /1 chart download failed/);
  assert.match(field("profit-summary").textContent, /2 of 3 signals.*1,440 minutes/);
  assert.equal(field("trailing-retry").hidden, false);
  const button = {dataset: {retryDownloads: ""}, closest: selector => selector === "button" ? button : null};
  await panel.click(button);
  await flush();
  assert.deepEqual(calls[1], ["lb1-listing-997"]);
  assert.equal(lookups, 1);
  assert.equal(panel.preloads.length, 1);
  assert.equal(field("trailing-retry").hidden, true);
  assert.equal(field("tp-progress").textContent, "");
  const time = latest(panel.profitCharts, "profit");
  assert.equal(time.delayMs, 500);
  assert.equal(time.points.length, 86401);
  assert.ok(time.points.every(point => point.tradeCount === 3));
  assert.ok(Math.abs(time.points.at(-1).profit - 0.1) < 1e-12);
  assert.equal(latest(panel.tpCharts, "tp").points[100].tradeCount, 3);
  assert.equal(latest(panel.trailingCharts, "trailing").displayedCount, 3);
});

test("primary updates leave a running LBank calculation intact and progress clears after the last stop", async () => {
  const rows = [row, {...row, id: 41, ticker: "TWO"}].map(item => ({...item, lbank_chart_key: "lb1-" + item.id}));
  const tasks = [];
  let now = 0, calls = 0;
  const prices = {
    entryAt: exactFill,
    profitAt: () => 0.1,
    takeProfitWindow() { calls++; now += 300; return {timeoutProfit: 0.1, peakProfit: 0.1}; },
    shadowCandles() { now += 300; return []; },
  };
  const panel = await openPanel(true, new Map(), async () => ({rows}), undefined, undefined, {
    timing: {performance: {now: () => now}, setTimeout: fn => tasks.push(fn)},
    async preloadLbank(items, signal, report) { report(0, {...prices}); report(1, {...prices}); },
  });
  const field = id => panel.document.getElementById(id);
  const status = () => field("signal-lbank-trailing-progress").textContent;
  field("signal-count").value = "2";
  await panel.submit();
  assert.match(status(), /Preliminary.*Calculating returns.*2 of 2/);
  assert.equal(calls, 2, "the second arrival reuses the first row's calculations");
  const before = calls;
  panel.preloads[0].report(0, {peakTimes: {}});
  assert.equal(calls, before);
  let sawStops = false;
  while (tasks.length) {
    tasks.shift()();
    await flush();
    if (/Calculating stops.*of 2/.test(status())) sawStops = true;
  }
  assert.ok(sawStops);
  assert.equal(status(), "");
  assert.equal(panel.trailingCharts.at(-1).displayedCount, 2);
  assert.equal(panel.profitCharts.at(-1).points.at(-1).tradeCount, 2);
});

test("failed primary files with possible LBank prices can be retried without losing the visible comparison", async () => {
  const rows = [{...row, lbank_chart_key: "lb1-listing-42"}, {...row, id: 41, ticker: "SECOND"}];
  const prices = {entryAt: exactFill, profitAt: () => 0.1, takeProfitWindow: () => ({peakProfit: 0.1, timeoutProfit: 0.1}),
    shadowCandles: () => []};
  let attempts = 0;
  const panel = await openPanel(false, new Map(), async () => ({rows}), (item, report) => {
    if (item.id !== 41) return;
    if (!attempts++) report(null, true);
    else report({peakTimes: {}, lbank: prices});
  }, undefined, {async preloadLbank(items, signal, report) { report(0, prices); }});
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "2";
  await panel.submit();
  assert.equal(panel.trailingCharts.at(-1).displayedCount, 1);
  assert.match(field("signal-lbank-trailing-progress").textContent, /1 chart download failed/);
  const button = {dataset: {retryDownloads: ""}, closest: selector => selector === "button" ? button : null};
  await panel.click(button);
  await flush();
  assert.deepEqual(Array.from(panel.preloads[1].rows, item => item.id), [41]);
  assert.equal(field("signal-lbank-trailing-progress").textContent, "");
  assert.equal(panel.trailingCharts.at(-1).displayedCount, 2);
});

test("reopening without disk storage rebuilds the table and an unchanged refresh reuses both portfolios", async () => {
  const rows = [{...row, lbank_chart_key: "lb1-listing-42"}];
  const calculated = new Set();
  function prices(source, profit) {
    return {
      peakTimes: {"10s": 1000},
      entryAt: exactFill,
      profitAt(exit, entry) {
        if (exit === 1000) calculated.add("peak");
        return exit === entry ? 0 : profit;
      },
      takeProfitWindow() {
        calculated.add(source);
        return {peakProfit: Math.max(0, profit), timeoutProfit: profit};
      },
      shadowCandles: () => [],
    };
  }
  const main = prices("main", 0.1), lbank = prices("LBank", -0.2);
  const options = {repository: "owner/repo", localStore: new Map(),
    async preloadLbank(items, signal, report) { report(0, lbank); }};
  const open = request => openPanel(true, new Map(), request, (_, report) => report(main), undefined, options);
  function check(panel, fresh = true) {
    assert.deepEqual(calculated, new Set(fresh ? ["peak", "main", "LBank"] : []));
    calculated.clear();
    assert.equal(panel.document.getElementById("signal-peak-profit").textContent, "+10.00% (1/1)");
    for (const charts of [panel.profitCharts, panel.tpCharts, panel.trailingCharts]) {
      const renders = charts.splice(0);
      assert.equal(renders.findLast(c => !c.container.id.includes("lbank")).points[50].profit, 0.1);
      assert.equal(renders.findLast(c => c.container.id.includes("lbank")).points[50].profit, -0.2);
    }
  }
  const original = await open(async () => ({rows, runId: "21"}));
  original.document.getElementById("signal-count").value = "1";
  await original.submit();
  check(original);

  const requests = [];
  const reopened = await open(async path => {
    requests.push(path);
    return {rows: [], runId: "22"};
  });
  check(reopened);
  reopened.document.getElementById("signal-count").value = "1";
  await reopened.submit();
  assert.match(requests[0], /base_run=21/);
  check(reopened, false);
});

test("LBank uses the same trades for the full day, every target and every stop, including priced misses", async () => {
  const rows = ["EARLY", "LOSS", "GAIN"].map((ticker, i) => ({...row, ticker, id: 100 + i, ticker_count: 1}));
  // Both full histories are quiet until 19 s. The early winner has a quote
  // at 24 h but cannot price the extra 500 ms of entry delay.
  const primary = await Promise.all([300, -10, 50].map((gain, i) => preloadMeasurement({
    venue: "lbank_spot", mk: {q: 1, v: "lbank_spot",
      tr: {t: [-100000, 600000, 18500000, 86400000000 - 19000000 + (i ? 500000 : 0)], p: [100, 0, gain, 0]},
      d: {s: [86400], c: [900]}},
  })));
  const panel = await openPanel(false, new Map(), async () => ({rows}),
    (item, report) => report(primary[rows.findIndex(r => r.id === item.id)]));
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "3";
  panel.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
  await panel.submit();
  const latest = (list, id) => list.findLast(chart => chart.container.id === "signal-lbank-" + id + "-plot");
  const time = latest(panel.profitCharts, "profit");
  assert.equal(time.points.length, 86401);
  assert.ok(time.points.every(point => point.tradeCount === 2));
  assert.equal(time.points[1].profit, 0);
  assert.equal(time.points[19].profit, 0.2);
  assert.equal(time.points.at(-1).profit, 0.2);
  assert.match(field("signal-lbank-profit-summary").textContent, /2 of 3 signals.*1,440 minutes/);
  assert.equal(panel.profitCharts.find(chart => chart.container.id === "signal-profit-plot").points[0].tradeCount, 3);
  for (const source of ["shadows", "close"]) {
    panel.change("signal-tp-source", source);
    panel.change("signal-trailing-source", source);
    const target = latest(panel.tpCharts, "tp");
    assert.ok(target.points.every(point => point.tradeCount === 2));
    assert.equal(target.points[10].profit, 0);
    assert.equal(target.points[144].profit, 0.2);
    for (const basis of ["price", "profit"]) {
      panel.change("signal-trailing-basis", basis);
      const stop = latest(panel.trailingCharts, "trailing");
      assert.equal(stop.displayedCount, 2);
      assert.ok(stop.points.every(point => point.tradeCount === 2));
    }
  }
});

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} chart retry skips the feed, completed histories and confirmed misses`, async () => {
    const calls = [], fetched = [], localStore = new Map(), pending = deferred();
    const ready = {...row, lbank_chart_key: "lb1-listing-42"};
    const miss = {...row, id: 41, ticker: "NO", lbank_miss_key: "lbm1-listing-41-" + "a".repeat(24)};
    const partial = {...row, id: 40, ticker: "PENDING", lbank_chart_pending: true};
    const initial = [{...roadmap, chart_pending: true}, ready, miss, partial];
    const panel = await openPanel(hosted, new Map(), (path, body) => {
      calls.push({path, body});
      if (calls.length === 1) return {rows: initial, runId: "61", resume_after: {listing: 3600}};
      return pending.promise;
    }, undefined, undefined, {localStore, preloadLbank: async rows => {
      for (const r of rows) if (r.lbank_chart_key) fetched.push(r.lbank_chart_key);
    }});
    const field = id => panel.document.getElementById(id);
    const duration = value => panel.input({id: "signal-duration", valueAsNumber: value, validity: {valid: true}});
    field("signal-count").value = "950";
    duration(1440);
    await panel.submit();
    duration(20);
    const button = field("signal-lbank-profit-history");
    assert.equal(button.hidden, false);
    const retry = panel.submit(button);
    assert.match(field("signals-status").textContent, /Retrying incomplete LBank/);
    assert.equal(calls.length, 2);
    if (hosted) {
      const params = new URL(calls[1].path, "https://wirelog.test").searchParams;
      assert.equal(params.get("lbank_retry"), "only");
      assert.equal(params.get("cached_count"), "4");
      assert.equal(params.get("base_run"), "61");
      assert.equal(params.get("lbank_through_ms"), "86400500");
    } else {
      assert.equal(calls[1].path, "/api/signals/lbank");
      assert.deepEqual(calls[1].body, {rows: [partial], lbank_through_ms: 86400500});
    }
    const {lbank_chart_pending, ...resolved} = partial;
    pending.resolve({rows: [{...resolved, lbank_chart_key: "lb1-listing-40"}],
      runId: "62", resume_after: {listing: 3600}, retry_count: 1});
    await retry;
    duration(1440);
    assert.equal(button.hidden, true);
    assert.equal(panel.preloads.length, 1);
    assert.deepEqual(fetched, ["lb1-listing-42", "lb1-listing-40"]);
    assert.equal(calls.length, 2);
    const saved = [...localStore.values()].map(s => JSON.parse(s)).find(entry => entry.rows?.length === 4);
    assert.equal(saved.rows[2].lbank_miss_key, miss.lbank_miss_key);
    assert.equal(saved.resumeAfter.listing, 3600);
    assert.equal(saved.lbankThroughMs, 86400500);
  });

  test(`${hosted ? "hosted" : "local"} Load signals checks new posts and retries only the pending histories`, async () => {
    const requests = [];
    const partial = {...row, lbank_chart_pending: true};
    const settled = {...row, lbank_miss_key: "lbm1-listing-42-" + "b".repeat(24)};
    const panel = await openPanel(hosted, new Map(), async (path, body) => {
      const q = new URL(path, "https://wirelog.test").searchParams;
      if (path === "/api/signals/lbank") {
        assert.deepEqual(body.rows, [partial]);
        return {rows: [settled], retry_count: 1};
      }
      requests.push(q);
      if (requests.length === 1) return {rows: [partial], runId: "63"};
      if (hosted && requests.length === 2) return {rows: [settled], retry_count: 1, runId: "64"};
      return {rows: [], runId: "65"};
    });
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "1";
    await panel.submit();
    field("signal-count").value = "950";
    await panel.submit();
    assert.equal(requests.length, 2);
    assert.equal(requests[1].get("after_listing"), "42");
    assert.equal(requests[1].get("lbank_retry"), hosted ? "refresh" : null);
    assert.equal(field("signal-lbank-tp-history").hidden, true);
    await panel.submit();
    assert.equal(requests[2].get("lbank_retry"), null);
    assert.equal(requests[2].get("cached_count"), "1");
    if (hosted) assert.equal(requests[2].get("base_run"), "64");
    assert.equal(panel.preloads.length, 1);
  });

  test(`${hosted ? "hosted" : "local"} refreshes old signals when the LBank deadline moves later`, async () => {
    const requests = [];
    const panel = await openPanel(hosted, new Map(), async path => {
      const query = new URL(path, "https://wirelog.test").searchParams;
      requests.push(query);
      return {rows: query.has("cached_count") ? [] : [row], runId: String(20 + requests.length)};
    });
    const field = id => panel.document.getElementById(id);
    const edit = (name, value) => panel.input({id: "signal-" + name, valueAsNumber: value, validity: {valid: true}});
    field("signal-count").value = "1";
    await panel.submit();
    assert.equal(field("signal-lbank-tp-history").hidden, true);
    edit("duration", 1440);
    assert.equal(field("signal-lbank-tp-history").hidden, false);
    await panel.submit();
    assert.equal(field("signal-lbank-tp-history").hidden, true);
    edit("delay", 500.1);
    await panel.submit();
    edit("duration", 1);
    await panel.submit();
    assert.deepEqual(requests.map(q => q.get("lbank_through_ms")), ["1200500", "86400500", "86400501", "60501"]);
    assert.deepEqual(requests.map(q => q.get("cached_count")), [null, null, null, "1"]);
    assert.deepEqual(requests.map(q => q.get("base_run")), [null, null, null, hosted ? "23" : null]);
  });
}

test("TP and trailing stops independently select closes or shadows for longs and shorts", async () => {
  for (const short of [false, true]) {
    // At 500 ms enter at 100. The first and last candles straddle the trade window.
    // In between, the price gains 20%, closes up 18%, dips to +6% and ends up 15%.
    const column = gains => gains.map((gain, i) => (i ? 0 : 100) + (short ? -1 : 1) * (gain - (gains[i - 1] ?? 0)));
    const best = column([80, 20, 19, 16, 80]), worst = column([-80, 0, 6, 15, -80]);
    const measurement = await preloadMeasurement({short, stats: {p0: 100}, mk: {q: 1, tr: {t: [500000], p: [100]}, a: {
      s: [0, 1, 1, 57, 1], c: column([0, 18, 16, 15, 15]), h: short ? worst : best, l: short ? best : worst,
    }}});
    const storage = new Map(), preload = (_, report) => report(measurement);
    const panel = await openPanel(false, storage, async () => ({rows: [{...row, action: short ? "Delisting" : "Listing"}]}), preload);
    const field = id => panel.document.getElementById(id);
    const tp = target => panel.tpCharts.at(-1).points[target].profit;
    const stop = percent => panel.trailingCharts.at(-1).points[percent].profit;
    panel.change("signal-action", "");
    field("signal-count").value = "1";
    panel.input(Object.assign(field("signal-duration"), {valueAsNumber: 1, validity: {valid: true}}));
    await panel.submit();
    const table = field("signals-results").innerHTML;
    assert.match(table, /id="signal-trailing-heading"[^]*?id="signal-trailing-source"[^]*?value="shadows" selected>Shadows</);
    assert.match(table, /id="signal-tp-heading"[^]*?id="signal-tp-source"[^]*?value="shadows" selected>Shadows</);
    assert.equal(tp(20), 0.20);
    assert.equal(tp(21), 0.15);
    assert.equal(stop(10), 0.15);
    panel.change("signal-trailing-interval", "1");
    assert.ok(Math.abs(stop(10) - (short ? 0.12 : 0.08)) < 1e-12);
    panel.change("signal-trailing-source", "close");
    assert.equal(stop(10), 0.15);
    const timed = panel.profitCharts.at(-1), trailing = panel.trailingCharts.at(-1);
    panel.change("signal-tp-source", "close");
    assert.equal(tp(18), 0.18);
    assert.equal(tp(20), 0.15);
    assert.equal(panel.trailingCharts.at(-1), trailing);
    const target = panel.tpCharts.at(-1);
    panel.change("signal-trailing-source", "shadows");
    assert.ok(Math.abs(stop(10) - (short ? 0.12 : 0.08)) < 1e-12);
    panel.change("signal-trailing-interval", "60");
    assert.equal(stop(10), 0.15, "the low and high in one candle have no known order");
    panel.change("signal-trailing-basis", "profit");
    assert.equal(stop(20), 0.16, "the close confirms a reversal after the peak");
    assert.equal(panel.tpCharts.at(-1), target);
    assert.equal(panel.profitCharts.at(-1), timed);
    assert.equal(panel.preloads.length, 1);
    const restored = await openPanel(false, storage, assert.fail, preload);
    const restoredTable = restored.document.getElementById("signals-results").innerHTML;
    assert.match(restoredTable, /id="signal-tp-source"[^]*?value="close" selected/);
    assert.match(restoredTable, /id="signal-trailing-source"[^]*?value="shadows" selected/);
    assert.equal(restored.tpCharts.at(-1).points[20].profit, 0.15);
    assert.equal(restored.trailingCharts.at(-1).points[20].profit, 0.16);
    panel.change("signal-trailing-source", "close");
    panel.change("signal-tp-source", "shadows");
    assert.equal(stop(20), 0.15);
    assert.equal(tp(20), 0.20);
  }
});

test("intrasecond trades count as shadows, and missing timeouts stay unpriced", async () => {
  // Trades at the same timestamp touch 85 and 125 before returning to 100.
  const measurement = await preloadMeasurement({mk: {q: 1, tr: {
    t: [500000, 200000, 0, 0, 800000, 1000000], p: [100, -15, 40, -25, 10, -4],
  }}});
  const panel = await openPanel(false, new Map(), async () => ({rows: [row]}),
    (_, report) => report(measurement));
  panel.document.getElementById("signal-count").value = "1";
  await panel.submit();
  const points = panel.trailingCharts.at(-1).points;
  assert.deepEqual({...points[15]}, {profit: -0.15, tradeCount: 1});
  assert.deepEqual({...points[16]}, {profit: null, tradeCount: 0});
  assert.deepEqual({...panel.tpCharts.at(-1).points[25]}, {profit: 0.25, tradeCount: 1});
  panel.change("signal-tp-source", "close");
  assert.deepEqual({...panel.tpCharts.at(-1).points[10]}, {profit: 0.10, tradeCount: 1});
  assert.deepEqual({...panel.tpCharts.at(-1).points[11]}, {profit: null, tradeCount: 0});
});

test("the profit selector switches TP and trailing stops together using only priced exits", async () => {
  // The fourth trade hits 20% and then drops to -10% before its data ends at two seconds.
  const measurements = await Promise.all([[100, 60, -20], [100, 5, -10], [100, 0, 0], [100, 20, -30]]
    .map((p, i) => preloadMeasurement({mk: {q: 1, tr: {t: [500000, 1e6, i === 3 ? 1e6 : 59e6], p}}})));
  const rows = measurements.map((_, i) => ({...row, id: i + 1}));
  const storage = new Map();
  const preload = (data, report) => report(measurements[data.id - 1]);
  const panel = await openPanel(false, storage, async () => ({rows}), preload);
  const field = id => panel.document.getElementById(id);
  const tp = target => panel.tpCharts.at(-1).points[target];
  const stop = percent => panel.trailingCharts.at(-1).points[percent];
  const duration = minutes => panel.input(Object.assign(field("signal-duration"), {
    valueAsNumber: minutes, validity: {valid: true},
  }));
  assert.match(panel.main.innerHTML, /id="signal-profit-method">\s*<option value="average">Average<\/option><option value="median">Median</);
  assert.equal(field("signal-profit-method").value, "average");
  field("signal-count").value = "4";
  duration(1);
  await panel.submit();
  panel.change("signal-trailing-interval", "1");
  panel.change("signal-trailing-source", "close");
  const timed = panel.profitCharts.at(-1);
  assert.ok(Math.abs(tp(20).profit - 0.0875) < 1e-12);
  assert.ok(Math.abs(stop(10).profit - 0.0625) < 1e-12);

  panel.change("signal-profit-method", "median");
  assert.equal(panel.tpCharts.at(-1).method, "median");
  assert.equal(panel.trailingCharts.at(-1).method, "median");
  assert.match(field("signal-tp-heading").textContent, /Median profit/);
  assert.match(field("signal-trailing-summary").textContent, /median return/);
  assert.deepEqual({...tp(20)}, {profit: 0.10, tradeCount: 4});
  assert.deepEqual({...tp(30)}, {profit: 0, tradeCount: 3});
  assert.deepEqual({...stop(10)}, {profit: -0.025, tradeCount: 4});
  panel.change("signal-trailing-interval", "60");
  assert.deepEqual({...stop(10)}, {profit: 0, tradeCount: 3});
  const restored = await openPanel(false, storage, assert.fail, preload);
  assert.equal(restored.document.getElementById("signal-profit-method").value, "median");
  assert.equal(restored.tpCharts.at(-1).points[20].profit, 0.10);

  panel.change("signal-trailing-interval", "1");
  panel.change("signal-profit-method", "average");
  assert.ok(Math.abs(tp(20).profit - 0.0875) < 1e-12);
  assert.ok(Math.abs(stop(10).profit - 0.0625) < 1e-12);
  assert.equal(panel.profitCharts.at(-1), timed);
  assert.equal(panel.preloads.length, 1);
  duration(2);
  panel.change("signal-profit-method", "median");
  assert.deepEqual({...tp(61)}, {profit: null, tradeCount: 0});
  assert.deepEqual({...stop(50)}, {profit: null, tradeCount: 0});
});

test("trailing stops average first sampled stop and timed exits for each displayed trade", async () => {
  const rows = [
    {...row, id: 1, ticker: "A"}, {...row, id: 2, ticker: "B", action: "Delisting", exchange: "Binance"},
    {...row, id: 3, ticker: "C"}, {...row, id: 4, ticker: "D"},
  ];
  const delayMs = 600.25;
  const measurements = await Promise.all([
    // Both trades gap through 10%. They recover before the two-minute deadline.
    {prices: [100, 125, 110, 115, 140], seconds: [0, 1, 2, 60, 120]},
    {prices: [100, 80, 89, 85, 60], seconds: [0, 1, 2, 60, 120], short: true},
    // No update until second two. A flat trade precedes the final 20% drawdown.
    {prices: [100, 100, 80], seconds: [0, 2, 3]},
    {prices: [100, 150], seconds: [0, 150]},
  ].map(({prices, seconds, short}) => preloadMeasurement({short, mk: {q: 1, tr: {
    t: seconds.map((s, i) => i ? (s - seconds[i - 1]) * 1e6 : delayMs * 1000),
    p: prices.map((p, i) => i ? p - prices[i - 1] : p),
  }}})));
  const reports = new Map();
  let requests = 0;
  const panel = await openPanel(false, new Map(), async () => { requests++; return {rows}; },
    (data, report) => reports.set(data.id, report));
  const field = id => panel.document.getElementById(id);
  const edit = (id, value) => panel.input(Object.assign(field(id), {valueAsNumber: value, validity: {valid: true}}));
  const latest = () => panel.trailingCharts.at(-1);
  function check(stop, expected, count) {
    const {profit, tradeCount} = latest().points[stop];
    assert.equal(tradeCount, count, `trade count at ${stop}%`);
    assert.ok(Math.abs(profit - expected) < 1e-12, `return at ${stop}%: ${profit} versus ${expected}`);
  }
  panel.change("signal-action", "");
  field("signal-count").value = String(rows.length);
  await panel.submit();
  panel.change("signal-trailing-source", "close");
  edit("signal-duration", 2);
  edit("signal-delay", delayMs);
  for (const id of [1, 2, 3]) reports.get(id)(measurements[id - 1]);
  assert.equal(panel.trailingCharts.length, 0);
  assert.match(field("signal-trailing-summary").textContent, /Loading chart data/);
  reports.get(4)(measurements[3]);
  const table = field("signals-results").innerHTML;
  assert.ok(table.indexOf('id="signal-trailing-plot"') > table.indexOf("</table>"));
  assert.match(table, /id="signal-trailing-heading"[^]*?id="signal-trailing-interval"[^]*?value="1">1 second<[^]*?value="60" selected>1 minute</);
  assert.equal(latest().points.length, 51);
  assert.equal(latest().displayedCount, 4);
  panel.change("signal-trailing-interval", "1");
  check(0, (0.10 + 0.11 + 0) / 3, 3);
  check(10, (0.10 + 0.11 - 0.20) / 3, 3);
  check(12, (0.10 + 0.40 - 0.20) / 3, 3);  // 110 hits exactly 12% below 125.
  check(13, (0.40 + 0.40 - 0.20) / 3, 3);
  check(20, (0.40 + 0.40 - 0.20) / 3, 3);
  check(21, 0.40, 2); // Only two trades can reach the deadline.
  check(50, 0.40, 2);

  const preloadCount = panel.preloads.length;
  const timed = panel.profitCharts.at(-1), tp = panel.tpCharts.at(-1);
  panel.change("signal-trailing-interval", "60");
  assert.match(field("signal-trailing-summary").textContent, /1-minute/);
  // Both intraminute reversals recover. The third trade ends before the first minute close.
  check(0, 0.40, 2);
  check(10, 0.40, 2);
  assert.equal(panel.profitCharts.at(-1), timed);
  assert.equal(panel.tpCharts.at(-1), tp);
  panel.change("signal-trailing-interval", "1");
  check(10, (0.10 + 0.11 - 0.20) / 3, 3);
  edit("signal-duration", 1);
  check(50, 0.15, 2);
  edit("signal-delay", delayMs + 1000);
  // The third signal cannot fill until second two. Its next print is down 20%.
  check(0, (-0.12 - 0.1125 - 0.20) / 3, 3);
  check(50, (-0.08 - 0.0625) / 2, 2);
  assert.equal(panel.preloads.length, preloadCount, "input edits reuse cached prices");
  panel.change("signal-exchange", "Binance");
  assert.equal(latest().displayedCount, 1);
  check(50, -0.0625, 1);
  assert.equal(requests, 1);
});

test("saved signals default to one minute unless a one-second interval was selected", async () => {
  const {schema} = await openPanel(false, new Map());
  const saved = {version: schema, requested: 1, rows: [row]};
  const storage = new Map([["wirelog.listingSignals", JSON.stringify(saved)]]);
  const panel = await openPanel(false, storage, assert.fail);
  assert.match(panel.document.getElementById("signals-results").innerHTML, /value="60" selected>1 minute</);
  panel.change("signal-trailing-interval", "1");
  const restored = await openPanel(false, storage, assert.fail);
  assert.match(restored.document.getElementById("signals-results").innerHTML, /value="1" selected>1 second</);
});

test("minute trailing stops use only delayed minute closes for both the peak and the exit", async () => {
  // At +500 ms enter at 100. The first minute closes at 130, the second at 105,
  // and the third at 150. The move to 160 between minute closes must not raise the stop.
  const measurement = await preloadMeasurement({mk: {q: 1, tr: {
    t: [500000, 1e6, 59e6, 60e6, 60e6], p: [100, 60, -30, -25, 45],
  }}});
  const storage = new Map();
  const panel = await openPanel(false, storage, async () => ({rows: [row]}),
    (_, report) => report(measurement));
  const field = id => panel.document.getElementById(id);
  const duration = minutes => panel.input(Object.assign(field("signal-duration"), {
    valueAsNumber: minutes, validity: {valid: true},
  }));
  const profit = stop => panel.trailingCharts.at(-1).points[stop].profit;
  field("signal-count").value = "1";
  duration(3);
  await panel.submit();
  panel.change("signal-trailing-source", "close");
  assert.equal(profit(19), 0.05);
  assert.equal(profit(23), 0.50);
  panel.change("signal-trailing-interval", "1");
  assert.equal(profit(23), 0.05);
  panel.change("signal-trailing-interval", "60");
  duration(1);
  assert.equal(profit(23), 0.30);
  panel.change("signal-exchange", "Upbit");
  const restored = await openPanel(false, storage, assert.fail, (_, report) => report(measurement));
  assert.match(restored.document.getElementById("signals-results").innerHTML, /value="60" selected>1 minute</);
  assert.match(restored.document.getElementById("signals-results").innerHTML, /id="signal-trailing-source"[^]*?value="close" selected/);
  assert.equal(restored.trailingCharts.at(-1).points[23].profit, 0.30);
});

test("trailing stop basis switches between a price move and a giveback of peak profit", async () => {
  const rows = [
    {...row, id: 1}, {...row, id: 2, action: "Delisting"}, {...row, id: 3},
  ];
  // Sample offsets from the delayed entry are 0, 1, 2, 60, 120 and 180 seconds.
  const paths = [[100, 110, 108, 120, 117, 140], [100, 90, 92, 80, 85, 60], [100, 95, 90, 90, 92, 96]];
  const measurements = await Promise.all(paths.map((prices, i) => preloadMeasurement({
    short: rows[i].action === "Delisting", mk: {q: 1, tr: {
      t: [500000, 1e6, 1e6, 58e6, 60e6, 60e6],
      p: prices.map((price, index) => index ? price - prices[index - 1] : price),
    }},
  })));
  const storage = new Map();
  let requests = 0;
  const preload = (data, report) => report(measurements[data.id - 1]);
  const panel = await openPanel(false, storage, async () => { requests++; return {rows}; }, preload);
  const field = id => panel.document.getElementById(id);
  const point = stop => panel.trailingCharts.at(-1).points[stop];
  const average = (a, b) => (a + b - 0.04) / 3; // The third coin has no gain and times out at 96.
  panel.change("signal-action", "");
  field("signal-count").value = String(rows.length);
  panel.input(Object.assign(field("signal-duration"), {valueAsNumber: 3, validity: {valid: true}}));
  await panel.submit();
  panel.change("signal-trailing-interval", "1");
  panel.change("signal-trailing-source", "close");
  assert.match(field("signals-results").innerHTML, /id="signal-trailing-basis"[^]*?value="price" selected/);
  assert.equal(point(20).profit, average(0.40, 0.40));
  const timed = panel.profitCharts.at(-1), tp = panel.tpCharts.at(-1), preloadCount = panel.preloads.length;

  panel.change("signal-trailing-basis", "profit");
  assert.equal(point(20).tradeCount, 3);
  assert.equal(point(20).profit, average(0.08, 0.08)); // Both sides give back exactly 20% of a 10% profit.
  assert.equal(point(21).profit, average(0.40, 0.15)); // The first giveback is too small to hit 21%.
  panel.change("signal-trailing-interval", "60");
  assert.equal(point(20).profit, average(0.40, 0.15));
  panel.change("signal-trailing-basis", "price");
  assert.equal(point(20).profit, average(0.40, 0.40));
  panel.change("signal-trailing-basis", "profit");
  assert.equal(panel.profitCharts.at(-1), timed);
  assert.equal(panel.tpCharts.at(-1), tp);
  panel.change("signal-profit-method", "median");
  assert.equal(panel.trailingCharts.at(-1).method, "median");
  assert.equal(panel.trailingCharts.at(-1).basis, "profit");
  assert.equal(point(20).profit, 0.15); // Middle of -4%, +15%, +40% at minute closes.
  panel.change("signal-profit-method", "average");
  assert.equal(point(20).profit, average(0.40, 0.15));
  assert.equal(panel.preloads.length, preloadCount);
  assert.equal(requests, 1);

  const restored = await openPanel(false, storage, assert.fail, preload);
  assert.match(restored.document.getElementById("signals-results").innerHTML, /id="signal-trailing-basis"[^]*?value="profit" selected/);
  assert.equal(restored.trailingCharts.at(-1).points[20].profit, average(0.40, 0.15));
});

test("a late first trade starts the hold and both stop clocks while peak times stay signal-relative", async () => {
  // The 500 ms order misses the +499 ms trade. A candle closes at +2 s, but
  // the first eligible print is 100 at +2.8 s. The +3 s candle straddles it.
  const times = [-100, 499, 2800, 3800, 59500, 61500, 62800, 122800, 180500, 182800, 182801];
  const prices = [60, 80, 100, 110, 125, 90, 120, 110, 115, 130, 290];
  const measurement = await preloadMeasurement({venue: "lbank_spot", mk: {
    q: 1, v: "lbank_spot", tr: {
      t: times.map((ms, i) => (ms - (times[i - 1] ?? 0)) * 1000),
      p: prices.map((price, i) => price - (prices[i - 1] ?? 0)),
    },
    a: {s: [1, 1], c: [240, -135], h: [300, 0], l: [1, 0]},
  }});
  const panel = await openPanel(false, new Map(), async () => ({rows: [row]}),
    (_, report) => report({...measurement, peakTimes: {"10s": 2000, "1m": 3800}}));
  const field = id => panel.document.getElementById("signal-" + id);
  field("count").value = "1";
  panel.input({id: "signal-duration", valueAsNumber: 3, validity: {valid: true}});
  await panel.submit();
  assert.equal(field("peak-10s-profit").textContent, "— (0/1)");
  assert.equal(field("peak-1m-profit").textContent, "+10.00% (1/1)");
  const chart = (list, id) => list.findLast(render => render.container.id === "signal-" + id + "-plot").points;
  for (const prefix of ["", "lbank-"]) {
    const time = chart(panel.profitCharts, prefix + "profit");
    assert.deepEqual([0, 1, 60, 120, 180].map(s => time[s].profit), [0, 0.1, 0.2, 0.1, 0.3]);
    // Neither the earlier highs nor the print one millisecond after expiry counts.
    const target = chart(panel.tpCharts, prefix + "tp");
    assert.equal(target[30].profit, 0.3);
    assert.equal(target[31].profit, 0.3);
    // The dip to 90 at +61.5 s still belongs to the first minute. It hits
    // the initial 10% stop before the high of 125 can tighten that stop.
    const stops = chart(panel.trailingCharts, prefix + "trailing");
    assert.equal(stops[10].profit, -0.1);
    assert.ok(Math.abs(stops[11].profit - 0.1125) < 1e-12);
  }
  panel.change("signal-trailing-source", "close");
  for (const prefix of ["", "lbank-"]) {
    // Minute closes are 120, 110, 130. The first lower close exits at 110.
    const stops = chart(panel.trailingCharts, prefix + "trailing");
    assert.equal(stops[0].profit, 0.1);
    assert.equal(stops[10].profit, 0.3);
  }
  // Moving past the first fill leaves less than three minutes of coverage.
  panel.input({id: "signal-delay", valueAsNumber: 2801, validity: {valid: true}});
  assert.equal(chart(panel.profitCharts, "profit").at(-1).tradeCount, 0);
  assert.match(field("lbank-profit-summary").textContent, /0 of 1 signals/);
  // A delay past the last print must clear the previous result completely.
  panel.input({id: "signal-delay", valueAsNumber: 182802, validity: {valid: true}});
  for (const prefix of ["", "lbank-"]) {
    for (const kind of ["profit", "tp", "trailing"]) assert.equal(field(prefix + kind + "-plot").textContent, "");
  }
});

test("the first second after a fractional fill includes a print on its exact boundary", async () => {
  const prices = await preloadMeasurement({mk: {q: 1, tr: {
    t: [-1000, 501006, 1000000, 1, 58999999], p: [90, 10, 15, 5, 10],
  }}});
  const panel = await openPanel(false, new Map(), async () => ({rows: [row]}), (_, report) => report(prices));
  panel.document.getElementById("signal-count").value = "1";
  panel.input({id: "signal-duration", valueAsNumber: 1, validity: {valid: true}});
  await panel.submit();
  const series = panel.profitCharts.at(-1).points;
  assert.equal(series[1].profit, 0.15);
  assert.equal(series[60].profit, 0.3);
});

test("trade duration controls TP hits and chart deadlines from delayed entry", async () => {
  // Enter at 100 after 500 ms. Price reaches 150 at 40 min, drops to 90 at 100 min,
  // then jumps to 180 just 1 ms past that deadline. Trade offsets are in microseconds.
  const minute = 60e6;
  const measurement = await preloadMeasurement({mk: {q: 1, tr: {
    t: [500000, minute, 39 * minute, 60 * minute, 1000, 1340 * minute - 1000],
    p: [100, 5, 45, -60, 90, -70],
  }}});
  const storage = new Map();
  const panel = await openPanel(false, storage, async () => ({rows: [row]}),
    (_, report) => report(measurement));
  const field = id => panel.document.getElementById(id);
  const edit = (value, valid = true) => panel.input(Object.assign(field("signal-duration"), {
    valueAsNumber: value, validity: {valid}, reportValidity: () => valid,
  }));
  const tp = target => panel.tpCharts.at(-1).points[target].profit;
  const exits = () => panel.profitCharts.at(-1).points;
  assert.match(panel.main.innerHTML, /id="signal-duration" min="1" max="1440" step="1" required value="20"/);
  field("signal-count").value = "1";
  await panel.submit();
  assert.equal(tp(37), 0.05);
  edit(100);
  assert.equal(exits().length, 6001);
  assert.equal(exits().at(-1).profit, -0.10);
  assert.equal(tp(37), 0.37);
  assert.equal(tp(50), 0.50);
  assert.equal(tp(51), -0.10);
  assert.match(field("signal-tp-summary").textContent, /100 minutes after entry/);
  panel.change("signal-duration", "100");
  const restored = await openPanel(false, storage);
  assert.match(restored.main.innerHTML, /id="signal-duration"[^>]+value="100"/);

  for (const invalid of [NaN, 0, 1.5, 1441]) {
    edit(invalid, false);
    for (const chart of ["profit", "tp", "trailing"]) {
      assert.equal(field(`signal-${chart}-plot`).textContent, "");
      assert.match(field(`signal-${chart}-summary`).textContent, /whole number of minutes/);
    }
  }
  edit(1440);
  assert.equal(exits().length, 86401);
  assert.equal(exits().at(-1).profit, 0.10);
  assert.equal(tp(51), 0.51);
  edit(1);
  assert.equal(exits().length, 61);
  assert.equal(tp(37), 0.05);
  assert.equal(panel.preloads.length, 1);
});

test("exchange changes immediately reuse measured rows while fresh lookups discard stale measurements", async () => {
  const rows = Array.from({length: 24}, (_, i) => ({...row, id: i + 1, ticker: `C${i}`,
    exchange: [1, 2].includes(i) ? "Binance" : "Upbit"}));
  let result = rows;
  const reports = new Map();
  const panel = await openPanel(false, new Map(), async () => ({rows: result}), (data, report) => {
    reports.set(data.id, report);
  });
  const field = id => panel.document.getElementById(id);
  const summaries = () => ["signal-peak-median", "signal-peak-count", "signal-peak-1m-median", "signal-peak-1m-count"]
    .map(id => field(id).textContent);
  function peaks(tenSeconds, oneMinute) {
    return {peakTimes: {"10s": tenSeconds, "1m": oneMinute}};
  }
  field("signal-count").value = String(rows.length);
  await panel.submit();
  reports.get(rows[0].id)(peaks(100, 300));
  reports.get(rows[1].id)(peaks(700, 900));
  const lateBinanceReport = reports.get(rows[2].id);
  reports.get(rows[23].id)(peaks(200, 500));
  const all = ["400 ms", "6 peak times", "500 ms", "3 peak times"];
  assert.deepEqual(summaries(), all);

  panel.change("signal-exchange", "Upbit");
  const upbit = ["250 ms", "4 peak times", "400 ms", "2 peak times"];
  assert.deepEqual(summaries(), upbit);
  assert.equal(panel.preloads.at(-1).rows.length, 20, "two of the 22 visible charts are already measured");
  lateBinanceReport(peaks(50, 60));
  assert.deepEqual(summaries(), upbit);
  panel.change("signal-exchange", "");
  assert.deepEqual(summaries(), all);

  await chartControl(panel, 0).click();
  panel.mounts[0].report(peaks(100, 300));
  panel.change("signal-action", "");
  await panel.submit();
  assert.deepEqual(summaries(), ["200 ms", "2 peak times", "300 ms", "1 peak time"], "identical lookup retains the expanded chart's snapshot");
  result = rows.slice(0, 3);
  panel.change("signal-exchange", "Upbit");
  await panel.submit();
  assert.deepEqual(summaries(), ["—", "0 peak times", "—", "0 peak times"], "new result starts fresh even when it contains a previously measured row");
  reports.get(rows[0].id)(peaks(20, 40));
  assert.deepEqual(summaries(), ["30 ms", "2 peak times", "40 ms", "1 peak time"]);
});

test("cached charts for the same coin keep each provider's measurements separate", async () => {
  const generated = {...row, chart_key: "cb1-listing-42-test"};
  const replies = [[generated], [row], []];
  let report;
  const panel = await openPanel(false, new Map(), async () => ({rows: replies.shift()}),
    (_, receive) => { report = receive; });
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "1";
  await panel.submit();
  panel.change("signal-include-missing-charts", false);
  await panel.submit();
  report({peakTimes: {"10s": 500}});
  assert.equal(field("signal-peak-median").textContent, "500 ms");
  panel.change("signal-include-missing-charts", true);
  await panel.submit();
  assert.equal(panel.preloads.at(-1).rows[0].chart_key, generated.chart_key);
  assert.equal(field("signal-peak-count").textContent, "0 peak times");
  report({peakTimes: {"10s": 800}});
  assert.equal(field("signal-peak-median").textContent, "800 ms");
});

test("filtering after a reload reuses per-coin results and a replaced history invalidates just its own returns", async () => {
  const files = new Map(), downloads = [];
  const caches = {async open() { return {
    async match(url) {
      const saved = files.get(url);
      if (saved) return new Response(saved.body, {headers: saved.headers});
    },
    async put(url, response) { files.set(url, {headers: response.headers, body: await response.arrayBuffer()}); },
    async delete(url) { return files.delete(url); },
  }; }};
  const options = {caches, localStore: new Map()};
  const rows = ["Upbit", "Bithumb"].map((exchange, i) => ({...row, exchange, id: 100 + i, ticker: "T" + i,
    chart_key: "cb1-listing-" + i, lbank_chart_key: "lb1-listing-" + i}));
  let delta = 20;
  const request = async path => {
    if (typeof path === "string") return {rows};
    downloads.push(path.pathname);
    const item = rows.find(row => path.pathname.endsWith("/" + row.chart_key + ".json") ||
      path.pathname.endsWith("/" + row.lbank_chart_key + ".json"));
    const fine = path.pathname.includes("lb1");
    const gain = fine ? delta : 10;
    return {tk: item.ticker, venue: fine ? "lbank_spot" : "binance_spot",
      us: Date.parse(item.detected_at) * 1000 + 456, mk: {q: 1, tr: delayedTrades(gain)}};
  };
  const open = () => openPanel(false, new Map(), request, undefined, undefined, options);
  const first = await open();
  first.document.getElementById("signal-count").value = "2";
  first.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
  await first.submit();
  await flush();
  assert.equal(first.calculated.length, 4);
  assert.equal(downloads.splice(0).length, 4);
  const find = pattern => [...files.keys()].filter(k => pattern.test(decodeURIComponent(k)));
  assert.equal(find(/trade-v1/).length, 4);
  const warm = await open();
  assert.equal(warm.profitCharts.length, 2);
  warm.change("signal-exchange", "Upbit");
  await flush();
  const lbank = panel => panel.profitCharts.findLast(result => result.container.id.includes("lbank"));
  assert.equal(lbank(warm).points.length, 86401);
  assert.deepEqual({...lbank(warm).points.at(-1)}, {tradeCount: 1, profit: 0.2});
  assert.deepEqual(warm.calculated, []);
  assert.deepEqual(downloads, []);
  // An old trade may match the source, delay and duration but still have
  // the wrong coverage. Recalculate even cached misses.
  const [stale] = find(/trade-v1/).filter(k => decodeURIComponent(k).includes("lb1-listing-0"));
  const file = files.get(stale);
  const payload = await new Response(file.body).json();
  assert.equal(payload.calculation, "first-trade-v2");
  payload.calculation = "first-trade-v1";
  payload.trade = null;
  file.body = await Response.json(payload).arrayBuffer();
  const upgraded = await open();
  upgraded.change("signal-exchange", "Upbit");
  await flush();
  assert.deepEqual(upgraded.calculated, ["LBank"]);
  assert.deepEqual({...lbank(upgraded).points.at(-1)}, {tradeCount: 1, profit: 0.2});
  assert.deepEqual(downloads, []);
  // Simulate eviction of one raw file while its derived record remains.
  const [evicted] = find(/lb1-listing-0/).filter(k => !decodeURIComponent(k).includes("trade-v1"));
  assert.ok(files.delete(evicted));
  delta = -25;
  const changed = await open();
  await flush();
  assert.deepEqual(downloads, ["/api/signal-charts/lb1-listing-0.json"]);
  assert.deepEqual(changed.calculated, ["LBank"]);
  assert.deepEqual({...lbank(changed).points.at(-1)}, {tradeCount: 2, profit: (-0.25 + 0.2) / 2});
});

async function measuredFilterPanel(duration) {
  const rows = [
    {...row, ticker: "A", ticker_count: 1, lbank_chart_key: "lb1-listing-42-a"},
    {...row, ticker: "B", id: 41},
    {...row, ticker: "C", id: 40, exchange: "Bithumb", ticker_count: 1, lbank_chart_key: "lb1-listing-40-c"},
    {...row, ticker: "D", id: 39, exchange: "Bithumb", lbank_miss_key: "lbm1-listing-39-" + "d".repeat(24)},
  ];
  // The first update comes at 1 s, the second at 61 s. The last trade prices
  // the full day even with a delayed entry. B's primary is also its LBank market.
  const prices = (gain, venue = "binance_spot") => preloadMeasurement({venue, mk: {q: 1, v: venue,
    tr: {t: [-100000, 600000, 500000, 60000000, 86340000000], p: [100, 0, gain, 10, 0]}}});
  const [a, b, c, d, lbA, lbC] = await Promise.all([
    prices(10), prices(-20, "lbank_spot"), prices(30), prices(40), prices(20, "lbank_spot"), prices(-10, "lbank_spot"),
  ]);
  const calls = {};
  function track(name, source) {
    const count = calls[name] = {closes: 0, targets: 0, shadows: 0};
    // Isolate portfolio sampling from independent peak-time lookups.
    return {...source, peakTimes: {},
      profitAt(...args) { count.closes++; return source.profitAt(...args); },
      takeProfitWindow(...args) { count.targets++; return source.takeProfitWindow(...args); },
      shadowCandles(...args) { count.shadows++; return source.shadowCandles(...args); }};
  }
  const primary = {A: track("A", a), B: track("B", b), C: track("C", c), D: track("D", d)};
  primary.B.lbank = track("LBank B", b.lbank);
  const extra = {A: track("LBank A", lbA.lbank), C: track("LBank C", lbC.lbank)};
  const panel = await openPanel(false, new Map(), async () => ({rows}), (item, report) => {
    // Reopening a hidden source can create a fresh view of the same prices.
    const source = primary[item.ticker];
    report({...source, lbank: source.lbank && {...source.lbank}});
  }, undefined, {async preloadLbank(items, signal, report) {
    items.forEach((item, i) => { if (item.lbank_chart_key) report(i, {...extra[item.ticker]}); });
  }});
  const edit = (name, value) => panel.input({id: "signal-" + name, valueAsNumber: value, validity: {valid: true}});
  panel.document.getElementById("signal-count").value = String(rows.length);
  edit("duration", duration);
  await panel.submit();
  await flush();
  for (const [name, count] of Object.entries(calls)) {
    assert.ok(count.closes && count.targets && count.shadows, name + " was calculated");
  }
  const chart = (renders, id) => renders.findLast(render => render.container.id === "signal-" + id + "-plot");
  return {panel, edit, chart, calls};
}

test("overlapping filters reuse each coin’s close, target and shadow calculations in both portfolios", async () => {
  const {panel, chart, calls} = await measuredFilterPanel(1);
  const settled = structuredClone(calls);
  function check(main, lbank) {
    for (const [prefix, gains] of [["", main], ["lbank-", lbank]]) {
      const sample = (point, profits) => {
        assert.equal(point.tradeCount, gains.length);
        const average = profits.reduce((sum, gain) => sum + gain, 0) / profits.length;
        assert.ok(Math.abs(point.profit - average) < 1e-12, `${prefix}expected ${average}, got ${point.profit}`);
      };
      sample(chart(panel.profitCharts, prefix + "profit").points[60], gains);
      sample(chart(panel.tpCharts, prefix + "tp").points[15], gains.map(gain => Math.min(gain, 0.15)));
      const stop = chart(panel.trailingCharts, prefix + "trailing");
      assert.equal(stop.displayedCount, gains.length);
      sample(stop.points[10], gains.map(gain => Math.max(gain, -0.1)));
    }
    assert.deepEqual(calls, settled);
  }
  check([0.1, -0.2, 0.3, 0.4], [0.2, -0.2, -0.1]);
  panel.change("signal-exchange", "Upbit");
  check([0.1, -0.2], [0.2, -0.2]);
  panel.change("signal-ticker-count", "single");
  check([0.1], [0.2]);
  panel.change("signal-exchange", "");
  check([0.1, 0.3], [0.2, -0.1]);
  panel.change("signal-ticker-count", "multi");
  check([-0.2, 0.4], [-0.2]);
  panel.change("signal-ticker-count", "");
  check([0.1, -0.2, 0.3, 0.4], [0.2, -0.2, -0.1]);
});

test("full-day filter changes reuse 86,401 samples and recalculate at a different delay or duration", async () => {
  const {panel, edit, chart, calls} = await measuredFilterPanel(1440);
  const settled = structuredClone(calls);
  function checkDay(mainCount, lbankCount, mainGain, lbankGain) {
    for (const [id, count, gain] of [["profit", mainCount, mainGain], ["lbank-profit", lbankCount, lbankGain]]) {
      const time = chart(panel.profitCharts, id);
      assert.equal(time.delayMs, 500);
      assert.equal(time.points.length, 86401);
      assert.ok(time.points.every((point, i) => point.tradeCount === count &&
        Math.abs(point.profit - (i === 0 ? 0 : i <= 60 ? gain : gain + 0.1)) < 1e-12));
    }
    assert.deepEqual(calls, settled);
  }
  checkDay(4, 3, 0.15, -0.1 / 3);
  panel.change("signal-exchange", "Upbit");
  checkDay(2, 2, -0.05, 0);
  panel.change("signal-exchange", "");
  checkDay(4, 3, 0.15, -0.1 / 3);
  function recalculate(name, value, main, lbank) {
    const before = structuredClone(calls);
    edit(name, value);
    for (const [coin, count] of Object.entries(calls)) {
      for (const key of Object.keys(count)) assert.ok(count[key] > before[coin][key], `${name} changed ${coin} ${key}`);
    }
    for (const [id, gain] of [["profit", main], ["lbank-profit", lbank]]) {
      const {points} = chart(panel.profitCharts, id);
      assert.equal(points.length, 61);
      assert.ok(Math.abs(points.at(-1).profit - gain) < 1e-12);
    }
  }
  recalculate("duration", 1, 0.15, -0.1 / 3);
  recalculate("delay", 1000, (10 / 110 + 10 / 80 + 10 / 130 + 10 / 140) / 4, (10 / 120 + 10 / 80 + 10 / 90) / 3);
});

test("a full day after a delayed fill uses the recorded history beyond the 24-hour summary", async () => {
  const rows = [row, {...row, id: 43}, {...row, id: 44}];
  // The first fill is at +750.125 ms. The two minute candles close at
  // +23:59:59 and +24:00:59. Only the earlier close is known at expiry.
  const viewer = await preloadMeasurement({src: "candle-viewer", stats: {coverage_s: 86400},
    mk: {q: 1, tr: {t: [-1000, 751125, 249875], p: [90, 10, 5]},
      d: {s: [86339, 60], c: [120, 780], h: [120, 800], l: [110, 700]}}});
  const other = await preloadMeasurement({mk: {q: 1, tr: delayedTrades(-10)}});
  // This trade loses 40% and its history really ends 500 ms short. Process
  // it first to check that no partial returns leak into the full comparison.
  const partial = await preloadMeasurement({mk: {q: 1, tr: delayedTrades(-40, 86400000)}});
  const prices = [partial, viewer, other];
  const panel = await openPanel(false, new Map(), async () => ({rows}),
    (item, report) => report(prices[item.id - row.id]));
  panel.document.getElementById("signal-count").value = "3";
  panel.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
  await panel.submit();
  const points = panel.profitCharts.at(-1).points;
  assert.ok(points.every(point => point.tradeCount === 2));
  for (const second of [86399, 86400]) {
    assert.deepEqual({...points[second]}, {tradeCount: 2, profit: 0.05});
  }
  assert.deepEqual({...panel.tpCharts.at(-1).points[100]}, {tradeCount: 2, profit: 0.05});
  assert.equal(panel.trailingCharts.at(-1).points[30].tradeCount, 3);
  assert.deepEqual({...panel.trailingCharts.at(-1).points[50]}, {tradeCount: 2, profit: 0.05});
});

test("the day-long portfolio reuses sparse quotes without extending coverage or skipping flat stops", async () => {
  const chart = await preloadMeasurement({stats: {coverage_s: 7200.5}, mk: {q: 1, tr: {
    t: [500000, 2450000, 10000000, 86400000000], p: [100, 10, 5, -10],
  }}});
  const {profitAt} = chart;
  let lookups = 0;
  chart.profitAt = (...args) => { lookups++; return profitAt(...args); };
  const panel = await openPanel(false, new Map(), async () => ({rows: [row]}));
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "1";
  panel.input(Object.assign(field("signal-duration"), {valueAsNumber: 1440, validity: {valid: true}}));
  await panel.submit();
  panel.preloads[0].report(0, chart);
  const {points} = panel.profitCharts[0];
  assert.equal(points.length, 86401);
  assert.ok(lookups <= 5, "a quote is reused until the next price update");
  for (const second of [0, 1, 2, 3, 4, 12, 13, 7200, 7201, 86400]) {
    const expected = profitAt(500 + second * 1000, 500);
    assert.equal(points[second].profit, expected);
    assert.equal(points[second].tradeCount, expected === null ? 0 : 1);
  }
  panel.change("signal-trailing-interval", "1");
  panel.change("signal-trailing-source", "close");
  assert.equal(panel.trailingCharts.at(-1).points[0].profit, 0.1);
  assert.equal(panel.trailingCharts.at(-1).points[1].profit, null);
});

test("chart calculations yield to input and discard obsolete work after edits and navigation", async () => {
  const rows = [row, {...row, id: 43}];
  let elapsed = 0, frameId = 0;
  const tasks = [], frames = new Map();
  const timing = {
    performance: {now: () => elapsed},
    setTimeout: callback => tasks.push(callback),
    requestAnimationFrame(callback) {
      frames.set(++frameId, callback);
      return frameId;
    },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const panel = await openPanel(false, new Map(), async () => ({rows}), undefined, undefined, {timing});
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "2";
  await panel.submit();
  const chart = {peakTimes: {}, entryAt: exactFill, profitAt: () => 0.1, shadowCandles: () => [],
    takeProfitWindow() { elapsed += 10; return {peakProfit: 0.1, timeoutProfit: 0.1}; }};
  const {report} = panel.preloads[0];
  report(0, chart);
  report(1, chart);
  assert.equal(tasks.length, 0);
  assert.equal(frames.size, 1, "same-frame reports share one summary update");
  frames.get(1)();
  assert.equal(tasks.length, 1);
  assert.equal(panel.profitCharts.length, 0);
  assert.match(field("signal-profit-summary").textContent, /Calculating/);
  function duration(minutes) {
    panel.input(Object.assign(field("signal-duration"), {valueAsNumber: minutes, validity: {valid: true}}));
  }
  async function resume() {
    tasks.shift()();
    await flush();
  }
  duration(1);
  await resume();
  assert.equal(tasks.length, 1, "the old duration stops before the next trade");
  while (tasks.length) await resume();
  assert.equal(panel.profitCharts.length, 1);
  assert.equal(panel.profitCharts[0].points.length, 61);
  assert.equal(panel.profitCharts[0].points[60].tradeCount, 2);

  // Change the selected source while a new shadow interval is in progress.
  chart.shadowCandles = () => { elapsed += 10; return []; };
  panel.change("signal-trailing-interval", "1");
  assert.match(field("signal-trailing-summary").textContent, /Calculating/);
  panel.change("signal-trailing-source", "close");
  const selected = panel.trailingCharts.at(-1);
  await resume();
  assert.equal(tasks.length, 0);
  assert.equal(panel.trailingCharts.at(-1), selected);
  assert.match(field("signal-trailing-summary").textContent, /1-second close/);

  duration(10);
  panel.location.hash = "#google";
  await panel.navigate();
  await resume();
  assert.equal(panel.profitCharts.length, 1);
  assert.equal(tasks.length, 0);
});

test("scrolling past missing charts neither mounts frames nor recalculates the portfolio", async () => {
  const rows = Array.from({length: 84}, (_, i) => ({...row, id: i + 1}));
  const panel = await openPanel(false, new Map(), async () => ({rows}));
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = String(rows.length);
  await panel.submit();
  let lookups = 0;
  const priced = {peakTimes: {}, entryAt: exactFill, profitAt() { lookups++; return 0; }, shadowCandles: () => [],
    takeProfitWindow: () => ({peakProfit: 0, timeoutProfit: 0})};
  const {report} = panel.preloads[0];
  rows.forEach((_, i) => report(i, i === 0 ? priced : null));
  assert.equal(panel.profitCharts.length, 1);
  const initialLookups = lookups;
  assert.ok(initialLookups > 0);

  const scroller = field("signals-results").querySelector(".signal-scroll");
  assert.ok(field("signal-chart-39"));
  assert.equal(field("signal-chart-40"), null);
  Object.assign(scroller, {scrollTop: 600, clientHeight: 500, scrollHeight: 4000});
  scroller.dispatchEvent(new Event("scroll"));
  assert.equal(field("signal-chart-40"), null);
  scroller.scrollTop = 3300;
  scroller.dispatchEvent(new Event("scroll"));
  assert.ok(field("signal-chart-79").previousElementSibling.querySelectorAll(".signal-metric")
    .every(cell => cell.dataset.state === "unavailable"), "already checked rows should not still say loading");
  assert.equal(field("signal-chart-80"), null);
  const focus = new Event("focusin", {bubbles: true});
  Object.defineProperty(focus, "target", {value: {closest: () => ({nextElementSibling: field("signal-chart-79")})}});
  scroller.dispatchEvent(focus);
  assert.ok(field("signal-chart-83"));
  assert.equal(field("signal-chart-84"), null);
  await flush();
  assert.equal(panel.preloads.length, 1);
  assert.equal(panel.mounts.length, 0);
  assert.equal(lookups, initialLookups);
  assert.equal(panel.profitCharts.length, 1);
});

test("late measurements from collapsed rows and abandoned tables cannot overwrite current data", async () => {
  const rows = [row, {...row, id: 43, exchange: "Binance"}];
  const panel = await openPanel(false, new Map(), async () => ({rows}));
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = String(rows.length);
  await panel.submit();
  const first = chartControl(panel, 0);
  const peak = ms => ({peakTimes: {"10s": ms}});
  const median = () => field("signal-peak-median").textContent;
  await first.click();
  await first.click();
  panel.mounts[0].report(peak(100));
  assert.equal(median(), "—");
  panel.preloads[0].report(0, peak(200));
  assert.equal(median(), "200 ms");

  panel.change("signal-exchange", "Binance");
  assert.equal(panel.preloads[0].signal.aborted, true);
  panel.preloads[0].report(0, peak(300));
  assert.equal(median(), "—");
  await chartControl(panel, 0).click();
  panel.mounts[1].report(peak(400));
  panel.preloads[1].report(0, null);
  assert.equal(median(), "400 ms", "an expanded chart's snapshot takes priority");
  panel.location.hash = "#google";
  await panel.navigate();
  assert.equal(panel.preloads[1].signal.aborted, true);
  assert.equal(panel.mounts[1].signal.aborted, true);
  panel.preloads[1].report(0, peak(500));
  panel.mounts[1].report(peak(600));
  assert.equal(median(), "400 ms");
});

for (const isHosted of [false, true]) {
  test(`${isHosted ? "hosted" : "local"} includes generated charts by default and keeps each checkbox setting's history separate`, async () => {
    const storage = new Map(), localStore = new Map(), requests = [];
    const missing = {...row, ticker: "B", ticker_position: 2, chart_key: "cb1-listing-42-b", detected_at: null};
    const all = [roadmap, row, missing];
    const replies = [{rows: all, runId: "40"}, {rows: [row], runId: "41"}, {rows: []}, {rows: []}];
    const request = async path => {
      requests.push(Object.fromEntries(new URL(path, "https://wirelog.test").searchParams));
      return replies.shift();
    };
    const open = saved => openPanel(isHosted, storage, request, undefined, undefined, {localStore, latestSignals: async () => saved});
    let panel = await open();
    const field = id => panel.document.getElementById(id);
    const table = () => field("signals-results").innerHTML;
    const checkbox = "signal-include-missing-charts";
    assert.match(panel.main.innerHTML, /type="checkbox" id="signal-include-missing-charts">Include signals without CryptoListing\.ws charts/);
    assert.equal(field(checkbox).checked, true);
    field("signal-count").value = "5";
    await panel.submit();
    assert.deepEqual(requests[0], {count: "5", lbank_through_ms: "1200500", action: "Listing"});
    assert.match(table(), /Candle Viewer chart for B"/);
    assert.match(table(), /Candle Viewer chart for CARDS/);
    assert.equal((table().match(/href="https:\/\/cryptolisting\.ws\/listings\//g) || []).length, 1);
    panel.change(checkbox, false);
    assert.doesNotMatch(table(), /Candle Viewer chart/);
    assert.match(table(), /CryptoListing\.ws chart for 甲/);
    assert.match(field("signals-status").textContent, /Showing 1 of 2/);
    panel.change(checkbox, true);
    assert.match(table(), /Candle Viewer chart for B"/);
    panel.change(checkbox, false);
    const pending = panel.submit();
    assert.doesNotMatch(table(), /Candle Viewer chart/);
    await pending;
    assert.deepEqual(requests[1], {count: "5", lbank_through_ms: "1200500", action: "Listing", include_missing_charts: "false"});
    panel = await open({runId: "41", query: {schema: panel.schema, count: 5, action: "Listing", lbank_through_ms: 1200500, include_missing_charts: false}, rows: [row]});
    assert.equal(field(checkbox).checked, false);
    field("signal-count").value = "5";
    await panel.submit();
    assert.equal(requests[2].include_missing_charts, "false");
    assert.equal(requests[2].cached_count, "1");
    assert.equal(requests[2].after_listing, "42");
    panel.change(checkbox, true);
    assert.match(field("signals-status").textContent, /Load signals to include Candle Viewer charts/);
    await panel.submit();
    assert.equal(requests[3].include_missing_charts, undefined);
    assert.equal(requests[3].cached_count, "2");
    assert.equal(requests[3].after_listing, "3599");
    assert.match(table(), /Candle Viewer chart for B"/);
    if (isHosted) assert.deepEqual(requests.slice(2).map(query => query.base_run), ["41", "40"]);
  });

  test(`${isHosted ? "hosted" : "local"} scopes the Market filter and its saved lookups to Coinbase`, async () => {
    const storage = new Map(), localStore = new Map(), requests = [];
    const spot = {...roadmap, id: 3603, text: "$CARDS listed on Coinbase spot", market: "Spot", chart_key: "listing-3603"};
    const request = async path => {
      const params = new URL(path, "https://wirelog.test").searchParams;
      requests.push(Object.fromEntries(params));
      if (params.has("cached_count")) return {rows: []};
      if (params.has("market")) return {rows: [roadmap]};
      return {rows: params.get("exchange") === "Coinbase" ? [spot, roadmap] : [row]};
    };
    const open = () => openPanel(isHosted, storage, request, undefined, undefined, {localStore});
    let panel = await open();
    const field = id => panel.document.getElementById(id);
    const table = () => field("signals-results").innerHTML;
    const picker = panel.main.innerHTML.match(/<select id="signal-market">([\s\S]*?)<\/select>/);
    assert.deepEqual([...picker[1].matchAll(/<option\b[^>]*>(.*?)<\/option>/g)].map(m => m[1]), ["All", "Roadmap"]);
    assert.equal(field("signal-market").parentElement.hidden, true);
    panel.change("signal-exchange", "Coinbase");
    assert.equal(field("signal-market").parentElement.hidden, false);
    assert.equal(field("signal-market").value, "");
    panel.change("signal-ticker-count", "single");
    field("signal-count").value = "2";
    await panel.submit();
    assert.match(table(), /NewListingsFeed\/3603/);
    assert.match(table(), /NewListingsFeed\/3599/);
    assert.match(table(), /Candle Viewer chart for CARDS/);
    assert.match(table(), /Chart uses Telegram post time/);
    assert.doesNotMatch(table(), /Open chart on CryptoListing/);
    panel.change("signal-market", "Roadmap");
    assert.doesNotMatch(table(), /NewListingsFeed\/3603/);
    assert.match(table(), /NewListingsFeed\/3599/);
    panel.change("signal-action", "Delisting");
    assert.equal(table(), "");
    panel.change("signal-action", "Listing");
    await panel.submit();
    assert.deepEqual(requests[1], {count: "2", lbank_through_ms: "1200500", exchange: "Coinbase", action: "Listing", market: "Roadmap", ticker_count: "single"});
    assert.match(field("signals-status").textContent, /Coinbase Roadmap single-ticker listing signals with charts/);
    if (!isHosted) {
      panel = await open();
      assert.equal(field("signal-market").value, "Roadmap");
      assert.equal(field("signal-market").parentElement.hidden, false);
      field("signal-count").value = "2";
    }
    panel.change("signal-market", "");
    await panel.submit();
    assert.equal(requests[2].cached_count, "2");
    assert.equal(requests[2].market, undefined);
    panel.change("signal-market", "Roadmap");
    await panel.submit();
    assert.equal(requests[3].cached_count, "1");
    assert.equal(requests[3].after_listing, "3599");
    panel.change("signal-exchange", "Upbit");
    assert.equal(field("signal-market").parentElement.hidden, true);
    assert.equal(field("signal-market").value, "");
    await panel.submit();
    assert.equal(requests[4].market, undefined);
  });

  test(`${isHosted ? "hosted" : "local"} refreshes unfinished Coinbase charts before resuming incremental lookups`, async () => {
    const requests = [], refresh = deferred();
    const replies = [{rows: [{...roadmap, chart_pending: true}], runId: "40"}, refresh.promise, {rows: []}];
    const panel = await openPanel(isHosted, new Map(), path => {
      requests.push(new URL(path, "https://wirelog.test").searchParams);
      return replies.shift();
    });
    const field = id => panel.document.getElementById(id);
    panel.change("signal-exchange", "Coinbase");
    field("signal-count").value = "1";
    await panel.submit();
    const pending = panel.submit();
    assert.match(field("signals-status").textContent, /Updating charts/);
    assert.match(field("signals-results").innerHTML, /NewListingsFeed\/3599/);
    assert.equal(requests[1].toString(), requests[0].toString());
    refresh.resolve({rows: [roadmap], runId: "41"});
    await pending;
    assert.equal(panel.preloads.length, 2);
    assert.equal(panel.preloads.at(-1).rows[0].chart_pending, undefined);
    await panel.submit();
    assert.equal(requests[2].get("cached_count"), "1");
    if (isHosted) assert.equal(requests[2].get("base_run"), "41");
  });

  test(`${isHosted ? "hosted" : "local"} preloads every row's data and keeps frames only for expanded rows`, async () => {
    const rows = Array.from({length: 24}, (_, i) => ({...row, id: 100 - i, exchange: i === 0 ? "Coinbase" : "Upbit"}));
    const panel = await openPanel(isHosted, new Map(), async () => ({rows}), undefined,
      container => container.replaceChildren("chart"));
    const {mounts, preloads} = panel;
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = String(rows.length);
    await panel.submit();
    assert.equal(preloads.length, 1);
    assert.deepEqual(Array.from(preloads[0].rows, item => item.id), rows.map(item => item.id));
    assert.equal(mounts.length, 0);
    const markup = field("signals-results").innerHTML;
    assert.ok(markup.includes('data-signal-chart="19" aria-controls="signal-chart-19" aria-expanded="false"'));
    assert.ok(markup.includes('id="signal-chart-19" hidden><td colspan="19">'));

    const twentieth = chartControl(panel, 19);
    assert.equal(twentieth.detail.hidden, true);
    await twentieth.click();
    assert.equal(twentieth.detail.hidden, false);
    assert.equal(twentieth.attributes["aria-expanded"], "true");
    assert.equal(mounts.length, 1);
    assert.equal(mounts[0].row.id, rows[19].id);
    assert.deepEqual(mounts[0].container.children, ["chart"]);
    await twentieth.click();
    assert.equal(twentieth.attributes["aria-expanded"], "false");
    assert.equal(mounts[0].signal.aborted, true);
    assert.deepEqual(mounts[0].container.children, []);
    await twentieth.click();
    const twentyFirst = chartControl(panel, 20);
    await twentyFirst.click();
    assert.deepEqual(mounts.map(m => m.row.id), [rows[19].id, rows[19].id, rows[20].id]);
    assert.ok(mounts.every(m => m.foreground === true));
    await twentyFirst.click();
    assert.equal(mounts[2].signal.aborted, true);

    panel.change("signal-action", "");
    await panel.submit();
    assert.equal(mounts[1].signal.aborted, false, "the expanded frame keeps its selected range");
    assert.equal(mounts.length, 3, "refreshing the same rows preserves a ready frame");
    assert.equal(preloads[0].signal.aborted, true);
    panel.change("signal-exchange", "Upbit");
    assert.equal(preloads[1].signal.aborted, true);
    assert.equal(mounts[1].signal.aborted, true);
    assert.deepEqual(Array.from(preloads[2].rows, item => item.id), rows.slice(1).map(item => item.id));
  });

  test(`${isHosted ? "hosted" : "local"} retries failed charts on reopen and restarts incomplete charts on refresh`, async () => {
    const pending = deferred();
    const panel = await openPanel(isHosted, new Map(), async () => ({rows: [row]}), undefined, container => {
      delete container.dataset.chartRetry;
      if (panel.mounts.length === 1) throw Error("Chart unavailable");
      if (panel.mounts.length === 2) return pending.promise;
    });
    panel.document.getElementById("signal-count").value = "1";
    await panel.submit();
    const control = chartControl(panel, 0), container = control.detail.querySelector(".signal-chart-mount");
    await control.click();
    assert.equal(container.dataset.chartRetry, "true");
    await control.click();
    const pendingClick = control.click();
    assert.equal(panel.mounts.length, 2);
    panel.change("signal-action", "");
    await panel.submit();
    assert.equal(panel.mounts[1].signal.aborted, true);
    assert.equal(panel.mounts.length, 3);
    pending.reject(Error("Old chart request was aborted"));
    await pendingClick;
    assert.equal(container.dataset.chartRetry, undefined, "a stale rejection cannot mark the replacement");
  });

  test(`${isHosted ? "hosted" : "local"} chart icons open the CryptoListing.ws event for each supported row`, async () => {
    const rows = [
      {...row, ticker: "IOTX", timestamp: "2026-12-09T11:40:02Z", newlistings_url: undefined},
      {...row, exchange: "Binance", market: "Futures", action: "Delisting", ticker: "ABC"},
      {...row, exchange: "Coinbase"},
    ];
    const panel = await openPanel(isHosted, new Map(), async () => ({rows}));
    panel.change("signal-action", "");
    panel.document.getElementById("signal-count").value = String(rows.length);
    await panel.submit();
    const table = panel.document.getElementById("signals-results").innerHTML;
    const messageCells = [...table.matchAll(/<tr><td>(.*?)<\/td>/gs)].map(match => match[1]);
    assert.equal(messageCells.length, rows.length);
    const chartLink = /<a\b[^>]*href="([^"]+)"[^>]*aria-label="Open chart on CryptoListing.ws"/;
    assert.deepEqual(messageCells.map(cell => cell.match(chartLink)?.[1]), [
      "https://cryptolisting.ws/listings/upbit-spot-listing-iotx-2026-12-09/",
      "https://cryptolisting.ws/listings/binance-futures-delisting-abc-2026-12-02/",
      undefined,
    ]);
  });

  test(`${isHosted ? "hosted" : "local"} signal type filters rows and peak times alongside exchange`, async () => {
    const storage = new Map(), requests = [], reports = [];
    const delisting = {...row, action: "Delisting", text: "$B delisted from Upbit spot", ticker: "B"};
    const rows = [row, delisting, {...delisting, id: 41, exchange: "Binance"}];
    const request = async path => {
      requests.push(path);
      return {rows: requests.length === 1 ? rows : [delisting]};
    };
    let panel = await openPanel(isHosted, storage, request, (_, report) => reports.push(report));
    const field = id => panel.document.getElementById(id);
    const posts = () => [...field("signals-results").innerHTML.matchAll(/href="https:\/\/t\.me\/([^"]+)"/g)].map(m => m[1]);
    assert.match(panel.main.innerHTML, /id="signal-action">[\s\S]*>All<.*>Listings<.*>Delistings</);
    assert.equal(field("signal-action").value, "Listing");
    panel.change("signal-action", "");
    field("signal-count").value = "3";
    await panel.submit();
    assert.deepEqual(posts(), ["NewListingsFeed/42", "DelistingsFeed/42", "DelistingsFeed/41"]);
    for (const [index, ms] of [100, 300, 500].entries()) {
      reports[index]({peakTimes: {"10s": ms}});
    }
    panel.change("signal-action", "Listing");
    assert.deepEqual(posts(), ["NewListingsFeed/42"]);
    assert.equal(field("signal-peak-median").textContent, "100 ms");
    panel.change("signal-action", "Delisting");
    assert.deepEqual(posts(), ["DelistingsFeed/42", "DelistingsFeed/41"]);
    assert.equal(field("signal-peak-median").textContent, "400 ms");
    panel.change("signal-exchange", "non-upbit");
    assert.deepEqual(posts(), ["DelistingsFeed/41"]);
    assert.equal(field("signal-peak-median").textContent, "500 ms");
    panel.change("signal-exchange", "Upbit");
    assert.equal(field("signal-peak-median").textContent, "300 ms");
    assert.match(field("signals-status").textContent, /1 of 3 signals/);
    if (isHosted) {
      panel.location.hash = "#candles?coin=B";
      await panel.navigate();
      panel.location.hash = "#signals";
      await panel.navigate();
    } else {
      panel = await openPanel(false, storage, request);
    }
    assert.equal(field("signal-action").value, "Delisting");
    assert.deepEqual(posts(), ["DelistingsFeed/42"]);
    panel.change("signal-action", "");
    assert.deepEqual(posts(), ["NewListingsFeed/42", "DelistingsFeed/42"]);
    panel.change("signal-action", "Delisting");
    field("signal-count").value = "1";
    await panel.submit();
    assert.deepEqual(requests, ["/api/signals?count=3&lbank_through_ms=1200500", "/api/signals?count=1&exchange=Upbit&action=Delisting&lbank_through_ms=1200500"]);
    assert.match(field("signals-status").textContent, /1 Upbit delisting signal/);
    panel.change("signal-action", "Listing");
    assert.deepEqual(posts(), []);
    assert.match(field("signals-status").textContent, /Use Load signals/);
  });

  test(`${isHosted ? "hosted" : "local"} exchange selection scopes lookups and filters loaded signals`, async () => {
    const requests = [];
    const binance = {...row, id: 41, text: "$B listed on Binance spot", exchange: "Binance"};
    const rows = [row, binance, {...row, id: 40}];
    const storage = new Map();
    const request = async path => {
      requests.push(path);
      const exchange = new URL(path, "https://wirelog.test").searchParams.get("exchange");
      if (exchange === "non-upbit") return {rows: [binance, roadmap]};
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
    assert.deepEqual(requests, ["/api/signals?count=3&exchange=Upbit&action=Listing&lbank_through_ms=1200500"]);
    checkExchangeChoices("Upbit");
    assert.deepEqual(visibleIds(), [42, 40]);
    panel.change("signal-exchange", "");
    await panel.submit();
    checkExchangeChoices("");
    assert.deepEqual(visibleIds(), [42, 41, 40]);
    panel.change("signal-exchange", "non-upbit");
    checkExchangeChoices("non-upbit");
    assert.deepEqual(visibleIds(), [41]);
    panel.change("signal-exchange", "Upbit");
    assert.deepEqual(visibleIds(), [42, 40]);
    assert.match(field("signals-status").textContent, /2 of 3 listing signals/);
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
      "/api/signals?count=3&exchange=Upbit&action=Listing&lbank_through_ms=1200500", "/api/signals?count=3&action=Listing&lbank_through_ms=1200500",
      "/api/signals?count=3&exchange=Bithumb&action=Listing&lbank_through_ms=1200500",
    ]);
    panel.change("signal-exchange", "non-upbit");
    await panel.submit();
    assert.equal(requests.at(-1), "/api/signals?count=3&exchange=non-upbit&action=Listing&lbank_through_ms=1200500");
    assert.deepEqual(visibleIds(), [41, 3599]);
  });

  test(`${isHosted ? "hosted" : "local"} signals link messages and announcements, copy fields, and retain chart history`, async () => {
    const storage = new Map();
    let requests = 0;
    const request = async path => {
      assert.equal(path, "/api/signals?count=3&action=Listing&lbank_through_ms=1200500");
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
    assert.match(field("signals-status").textContent, /Found 1 of 3 requested listing signals with charts in the available history/);
    const table = field("signals-results").innerHTML;
    const cells = [...table.matchAll(/<td>(.*?)<\/td>/gs)].map(match => match[1]);
    const links = cells.map(cell => cell.match(/<a\b[^>]*\bhref="([^"]+)"[^>]*><\/a>/));
    assert.match(table, /<th scope="col">Currency<\/th>/);
    assert.match(table, /<th scope="col">Detected time<\/th><th scope="col">Message timestamp<\/th>/);
    assert.ok(table.includes('<th scope="col">Latest trade time</th><th scope="col">Previous trade times</th>'));
    assert.equal(links.length, 10);
    assert.ok(links.every(Boolean), "Every cell has a separate chart link for its empty space");
    assert.equal(new Set(links.map(link => link[1])).size, 1);
    assert.match(links[4][0], /aria-label="Open 1-minute chart/);
    const message = cells[0].match(/<a\b([^>]*\bclass="signal-message"[^>]*)>(.*?)<\/a>/s);
    const arrow = cells[0].match(/<a\b([^>]*\baria-label="Open announcement"[^>]*)>(.*?)<\/a>/s);
    const listing = cells[0].match(/<a\b([^>]*\baria-label="Open chart on CryptoListing.ws"[^>]*)>(.*?)<\/a>/s);
    assert.ok(message && arrow && listing);
    assert.match(message[1], /href="https:\/\/t\.me\/NewListingsFeed\/42"/);
    assert.ok(arrow[1].includes(`href="${row.announcement_url}"`));
    assert.match(arrow[2], /↗/);
    assert.ok(listing[1].includes('href="https://cryptolisting.ws/listings/upbit-spot-listing-u-e794b2-2026-12-02/"'));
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
      row.exchange, row.ticker, "From 2026-12-03 05:30:00", "2026-12-03 00:30:00\n2026-12-03 02:30:00",
      row.action, row.market, row.currency]);
    assert.equal(panel.location.hash, "#signals");
    const target = links[0][1].replaceAll("&amp;", "&");
    const [path, params] = target.split("?");
    assert.equal(path, isHosted ? "#candles" : "./candles/");
    assert.deepEqual(Object.fromEntries(new URLSearchParams(params)), {coin: "甲", at: "2026-12-03T00:45:06", interval: "1m"});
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

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} reuses exhausted history and merges newer posts in the background`, async () => {
    const requests = [], check = deferred(), localStore = new Map();
    const replies = [{rows: [row], runId: "20"}, {rows: [], runId: "21"}, check.promise, {rows: []}];
    const request = path => {
      requests.push(new URL(path, "https://wirelog.test").searchParams);
      return replies.shift();
    };
    const open = () => openPanel(hosted, new Map(), request, undefined, undefined, {localStore});
    let panel = await open();
    const field = id => panel.document.getElementById(id);
    panel.change("signal-exchange", "Upbit");
    field("signal-count").value = "1";
    await panel.submit();
    field("signal-count").value = "300";
    await panel.submit();
    assert.equal(requests[1].get("before_listing"), "42", "a larger request still checks older history once");

    panel = await open();
    panel.change("signal-exchange", "Upbit");
    field("signal-count").value = "300";
    const pending = panel.submit();
    assert.equal(field("load-signals").disabled, false);
    assert.equal(field("signal-count").disabled, false);
    assert.match(field("signals-status").textContent, /Found 1 of 300.*Checking for new posts/);
    assert.match(field("signals-results").innerHTML, /NewListingsFeed\/42/);
    await panel.submit();
    assert.equal(requests.length, 3, "the same check is already running");
    assert.equal(requests[2].get("count"), "300");
    assert.equal(requests[2].get("after_listing"), "42");
    assert.equal(requests[2].has("before_listing"), false);
    if (hosted) assert.equal(requests[2].get("base_run"), "21");
    check.resolve({rows: [{...row, id: 43, timestamp: "2026-12-03T00:00:00Z"}], runId: "22"});
    await pending;
    assert.match(field("signals-results").innerHTML, /NewListingsFeed\/43[^]*NewListingsFeed\/42/);
    assert.match(field("signals-status").textContent, /Found 2 of 300/);
    assert.doesNotMatch(field("signals-status").textContent, /Checking|Collecting/);
    await panel.submit();
    assert.equal(requests[3].get("after_listing"), "43");
    assert.equal(requests[3].get("cached_count"), "2");
    assert.equal(requests[3].has("before_listing"), false);
  });

  test(`${hosted ? "hosted" : "local"} keeps Load signals usable during a cached background check`, async () => {
    const check = deferred(), more = deferred();
    const replies = [{rows: [row]}, check.promise, more.promise];
    const panel = await openPanel(hosted, new Map(), () => replies.shift());
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "1";
    await panel.submit();
    const pending = panel.submit();
    assert.equal(field("load-signals").textContent, "Load signals");
    assert.equal(field("load-signals").disabled, false);
    assert.equal(field("signal-count").disabled, false);
    assert.match(field("signals-status").textContent, /Checking for new posts/);
    assert.match(field("signals-results").innerHTML, /NewListingsFeed\/42/);
    field("signal-count").value = "2";
    const larger = panel.submit();
    assert.match(field("load-signals").textContent, /Loading/);
    check.resolve({rows: []});
    await pending;
    assert.match(field("load-signals").textContent, /Loading/);
    more.resolve({rows: [{...row, id: 41, ticker: "OTHER"}]});
    await larger;
    assert.equal(field("load-signals").textContent, "Load signals");
    assert.match(field("signals-results").innerHTML, /NewListingsFeed\/41/);
  });

  test(`${hosted ? "hosted" : "local"} caches per filter, slices without truncating and resumes both feeds`, async () => {
    const localStore = new Map(), requests = [];
    const request = async path => {
      requests.push(path);
      if (requests.length === 1) return {rows: [row, {...row, action: "Delisting"}], runId: "123"};
      if (requests.length === 3) return {rows: [{...row, id: 43, timestamp: "2026-12-03T00:00:00Z"}], runId: "124"};
      if (requests.length === 4) return {rows: [{...row, id: 41, timestamp: "2026-12-01T00:00:00Z"}], runId: "125"};
      return {rows: []};
    };
    const open = () => openPanel(hosted, new Map(), request, undefined, undefined, {localStore});
    let panel = await open();
    const field = id => panel.document.getElementById(id);
    async function load(count) {
      panel.change("signal-exchange", "Upbit");
      panel.change("signal-action", "");
      field("signal-count").value = String(count);
      await panel.submit();
      return [...field("signals-results").innerHTML.matchAll(/t\.me\/(\w+\/\d+)/g)].map(m => m[1]);
    }
    const first = ["NewListingsFeed/42", "DelistingsFeed/42"];
    assert.deepEqual(await load(2), first);
    assert.deepEqual(await load(2), first);
    assert.equal(panel.preloads.length, 1);
    const latest = ["NewListingsFeed/43", ...first];
    assert.deepEqual(await load(1), latest.slice(0, 1));
    panel = await open();
    assert.deepEqual(await load(4), [...latest, "NewListingsFeed/41"]);
    assert.deepEqual(await load(2), latest.slice(0, 2));
    assert.deepEqual(await load(3), latest);
    const queries = requests.map(path => new URL(path, "https://wirelog.test").searchParams);
    assert.deepEqual(queries.map(q => q.get("cached_count")), [null, "2", "2", "3", "4", "4"]);
    assert.deepEqual(queries.map(q => q.get("after_listing")), [null, "42", "42", "43", "43", "43"]);
    assert.deepEqual(queries.map(q => q.get("before_listing")), [null, "42", "42", "42", "41", "41"]);
    assert.ok(queries.slice(1).every(q => q.get("after_delisting") === "42" && q.get("before_delisting") === "42"));
    if (hosted) assert.deepEqual(queries.map(q => q.get("base_run")), [null, "123", "123", "124", "125", "125"]);
  });
}

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} refresh preserves the earlier announcement when a feed detection arrives`, async () => {
    const early = {...row, channel: "coin_listing", id: 501, timestamp: "2026-12-02T21:15:05Z",
      start_at: "2026-12-02T21:15:03.123456Z", announcement_at: "2026-12-02T21:15:03.123456Z",
      detected_at: "2026-12-02T21:15:04.800Z", detected_source: "CryptoListing.ws", newlistings_url: null,
      chart_key: "cb1-listing-501-old"};
    const feed = {...row, channel: "NewListingsFeed", chart_key: "cb1-listing-42-feed"};
    const replies = [[early], [feed]];
    const panel = await openPanel(hosted, new Map(), async () => ({rows: replies.shift()}));
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "1";
    await panel.submit();
    await panel.submit();
    const [merged] = panel.preloads.at(-1).rows;
    assert.equal(merged.id, early.id);
    assert.equal(merged.timestamp, early.timestamp);
    assert.equal(merged.detected_at, feed.detected_at);
    assert.equal(merged.newlistings_url, feed.newlistings_url);
    assert.equal(merged.chart_key, early.chart_key);
    assert.equal(merged.detected_source, undefined);
    const table = field("signals-results").innerHTML;
    assert.match(table, /coin_listing\/501/);
    assert.match(table, /Signal start/);
    assert.match(table, /Price at start/);
    assert.match(table, /2026-12-03 00:45:03\.123456/);
    assert.match(table, />Announcement<\/small>/);
    assert.match(table, /at=2026-12-03T00%3A45%3A03/);
    assert.match(table, /2026-12-03 00:45:05/);
  });

  test(`${hosted ? "hosted" : "local"} Coin Listing uses Telegram when the announcement is later or absent`, async () => {
    const saved = {...row, channel: "coin_listing", start_at: row.timestamp, announcement_at: "2026-12-02T21:15:08Z"};
    const older = {...saved, id: 41, ticker: "TWO", announcement_at: null, announcement_url: null};
    const panel = await openPanel(hosted, new Map(), async () => ({rows: [saved, older]}));
    panel.document.getElementById("signal-count").value = "2";
    await panel.submit();
    const table = panel.document.getElementById("signals-results").innerHTML;
    assert.equal(table.match(/>Telegram<\/small>/g).length, 2);
    assert.match(table, /Announcement published 2026-12-03 00:45:08/);
    assert.match(table, /Announcement time unavailable/);
    assert.match(table, /at=2026-12-03T00%3A45%3A07/);
    assert.doesNotMatch(table, /at=2026-12-03T00%3A45%3A06/);
  });

  test(`${hosted ? "hosted" : "local"} refresh reuses a saved announcement when the same notice is unavailable`, async () => {
    const start = "2026-12-02T21:15:03Z";
    const saved = {...row, channel: "coin_listing", start_at: start, announcement_at: start};
    const fallback = {...saved, start_at: row.timestamp, announcement_at: null};
    const replies = [[saved], [fallback]];
    const panel = await openPanel(hosted, new Map(), async () => ({rows: replies.shift()}));
    panel.document.getElementById("signal-count").value = "1";
    await panel.submit();
    await panel.submit();
    const [merged] = panel.preloads.at(-1).rows;
    assert.equal(merged.start_at, start);
    assert.equal(merged.announcement_at, start);
    assert.match(panel.document.getElementById("signals-results").innerHTML, />Announcement<\/small>/);
  });

  test(`${hosted ? "hosted" : "local"} refresh keeps the earliest report and resumes each Telegram channel`, async () => {
    const coin = {...row, channel: "coin_listing", ticker: "TWO", text: "[UPBIT] $TWO listed on Upbit"};
    const duplicate = {...coin, id: 40, ticker: row.ticker, timestamp: "2026-12-02T21:15:06Z"};
    const other = {...row, ticker: "OTHER", id: 41, timestamp: "2026-12-02T20:00:00Z"};
    const replies = [[row, coin, other], [duplicate], []], requests = [];
    const panel = await openPanel(hosted, new Map(), async path => {
      requests.push(Object.fromEntries(new URL(path, "https://wirelog.test").searchParams));
      return {rows: replies.shift(), runId: String(requests.length)};
    });
    const field = id => panel.document.getElementById(id);
    field("signal-count").value = "3";
    await panel.submit();
    assert.match(field("signals-status").textContent, /3 listing signals/);
    await panel.submit();
    const table = field("signals-results").innerHTML;
    assert.doesNotMatch(table, /NewListingsFeed\/42/);
    assert.match(table, /coin_listing\/42[\s\S]*coin_listing\/40[\s\S]*NewListingsFeed\/41/);
    assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => r.ticker), ["TWO", row.ticker, "OTHER"]);
    assert.equal(requests[1].after_listing, "42");
    assert.equal(requests[1].before_listing, "41");
    assert.equal(requests[1].after_coin_listing, "42");
    assert.equal(requests[1].before_coin_listing, "42");
    await panel.submit();
    assert.equal(requests[2].after_listing, "41");
    assert.equal(requests[2].after_coin_listing, "42");
    assert.equal(requests[2].before_coin_listing, "40");
  });

  test(`${hosted ? "hosted" : "local"} refills a gap consumed by a duplicate from another feed`, async () => {
    const duplicate = {...row, channel: "coin_listing", id: 101, timestamp: "2026-12-02T21:15:08Z"};
    const other = {...row, id: 41, ticker: "OTHER", timestamp: "2026-12-01T10:00:00Z"};
    const replies = [[row], [duplicate], [row, other]], requests = [];
    const panel = await openPanel(hosted, new Map(), async path => {
      requests.push(Object.fromEntries(new URL(path, "https://wirelog.test").searchParams));
      return {rows: replies.shift(), runId: String(requests.length)};
    });
    const field = id => panel.document.getElementById(id);
    panel.change("signal-include-missing-charts", false);
    field("signal-count").value = "1";
    await panel.submit();
    field("signal-count").value = "2";
    await panel.submit();
    assert.equal(requests[1].oldest, row.timestamp);
    assert.deepEqual(requests[2], {count: "2", lbank_through_ms: "1200500", action: "Listing", include_missing_charts: "false"});
    assert.match(field("signals-status").textContent, /2 listing signals/);
    assert.doesNotMatch(field("signals-results").innerHTML, /coin_listing/);
  });
}

test("hosted archive merges duplicate reports per event and keeps other ticker positions", async () => {
  const {schema} = await openPanel(false, new Map());
  const early = {...bithumbCoins[0], channel: "coin_listing", id: 12394, ticker: "aht", timestamp: "2026-12-18T06:59:59Z"};
  const otherAction = {...bithumbCoins[0], id: 103, action: "Listing"};
  const earlierDate = {...early, id: 12360, timestamp: "2026-12-17T06:59:59Z"};
  const saved = {runId: "20", query: {schema, count: 4}, rows: [...bithumbCoins, early, earlierDate, otherAction]};
  const panel = await openPanel(true, new Map(), assert.fail, undefined, undefined, {latestSignals: async () => saved});
  assert.deepEqual(Array.from(panel.preloads.at(-1).rows, r => [r.id, r.ticker, r.ticker_position]), [
    [103, "AHT", 1], [628, "CVC", 2], [12394, "aht", 1], [12360, "aht", 1],
  ]);
});

test("refresh skips known duplicates while allowing older results from a channel with no winning row", async () => {
  const {schema} = await openPanel(false, new Map());
  const saved = {runId: "20", query: {schema, count: 1, action: "Listing", lbank_through_ms: 1200500}, rows: [row],
    resume_after: {listing: 45, coin_listing: 512}};
  let query;
  const panel = await openPanel(true, new Map(), async path => {
    query = Object.fromEntries(new URL(path, "https://wirelog.test").searchParams);
    return {rows: [], runId: "21"};
  }, undefined, undefined, {latestSignals: async () => saved});
  panel.document.getElementById("signal-count").value = "2";
  await panel.submit();
  assert.equal(query.after_listing, "45");
  assert.equal(query.before_listing, "42");
  assert.equal(query.after_coin_listing, "512");
  assert.equal(query.before_coin_listing, "513");
});

test("full-day hosted checkpoints update only newly ready LBank charts and keep the original table", async () => {
  const finished = deferred(), localStore = new Map(), fetched = [];
  let preview;
  const panel = await openPanel(true, new Map(), (path, data, schema, onProgress) => {
    assert.match(path, /lbank_through_ms=86400500/);
    preview = onProgress;
    return finished.promise;
  }, undefined, undefined, {repository: "owner/repo", localStore, preloadLbank: async (rows, signal, report) => {
    rows.forEach((item, index) => {
      fetched.push(item.lbank_chart_key);
      report(index, null);
    });
  }});
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "2";
  panel.input({id: "signal-duration", valueAsNumber: 1440, validity: {valid: true}});
  const submitting = panel.submit();
  await flush();
  const rows = [row, {...row, id: 41, ticker: "B", timestamp: "2026-12-01T21:15:07Z"}];
  const waiting = rows.map(item => ({...item, lbank_chart_pending: true}));
  const ready = rows.map(item => ({...item, lbank_chart_key: "lb1-" + item.id}));
  preview({rows: waiting, lbank_progress: {done: 0, total: 2}});
  assert.match(field("signals-status").textContent, /Checking LBank history \(0\/2\)/);
  const detail = field("signal-chart-0");
  preview({rows: [ready[0], waiting[1]], lbank_progress: {done: 1, total: 2}});
  assert.match(field("signal-lbank-profit-progress").textContent, /Preliminary.*1 of 2/);
  assert.deepEqual(fetched, ["lb1-42"]);
  assert.equal(localStore.size, 0);
  finished.resolve({rows: ready, runId: "21"});
  await submitting;
  assert.equal(panel.preloads.length, 1);
  assert.equal(panel.preloads[0].signal.aborted, false);
  assert.equal(field("signal-chart-0"), detail);
  assert.deepEqual(fetched, ["lb1-42", "lb1-41"]);
  assert.equal(field("signal-lbank-profit-progress").textContent, "");
  assert.equal(field("signal-lbank-profit-history").hidden, true);
  assert.ok(localStore.size);
  const reopened = await openPanel(true, new Map(), assert.fail, undefined, undefined,
    {repository: "owner/repo", localStore, preloadLbank: async () => {}});
  assert.match(reopened.main.innerHTML, /id="signal-duration"[^>]+value="1440"/);
});

test("a hosted reload renders the saved table while checking for a newer run", async () => {
  const {schema} = await openPanel(false, new Map());
  const check = deferred(), localStore = new Map(), repository = "owner/repo";
  const saved = {runId: "21", query: {count: 1, schema, lbank_through_ms: 86400500}, rows: [row]};
  await openPanel(true, new Map(), assert.fail, undefined, undefined, {localStore, repository, latestSignals: async () => saved});
  const panel = await openPanel(true, new Map(), assert.fail, undefined, undefined, {localStore, repository,
    latestSignals: async current => {
      assert.equal(current, "21");
      return check.promise;
    }});
  assert.equal(panel.preloads[0].rows[0].id, row.id);
  assert.equal(panel.document.getElementById("signal-lbank-profit-history").hidden, true);
  check.resolve(null);
  await flush();
  assert.equal(panel.preloads.length, 1);
  const other = await openPanel(true, new Map(), assert.fail, undefined, undefined, {localStore, repository: "owner/other"});
  assert.equal(other.preloads.length, 0);
});

test("a short hosted archive restores immediately and keeps both feeds current", async () => {
  const {schema} = await openPanel(false, new Map());
  const saved = {runId: "91", query: {count: 300, exchange: "Upbit", schema, lbank_through_ms: 1200500}, rows: [row, {...row, action: "Delisting"}]};
  let params;
  const panel = await openPanel(true, new Map(), async path => {
    params = new URL(path, "https://wirelog.test").searchParams;
    return {rows: []};
  }, undefined, undefined, {latestSignals: async () => saved});
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "300";
  const pending = panel.submit();
  assert.match(field("signals-status").textContent, /Found 2 of 300.*Checking for new posts/);
  await pending;
  assert.deepEqual(Object.fromEntries(params), {count: "300", lbank_through_ms: "1200500", exchange: "Upbit", cached_count: "2",
    after_listing: "42", after_delisting: "42", oldest: row.timestamp, base_run: "91"});
});

test("an empty cached query checks for new matches without starting over", async () => {
  const requests = [];
  const panel = await openPanel(true, new Map(), async path => {
    requests.push(new URL(path, "https://wirelog.test").searchParams);
    if (requests.length === 1) return {rows: [], empty_after: {listing: 40}, runId: "20"};
    return {rows: [row], runId: "21"};
  });
  const field = id => panel.document.getElementById(id);
  field("signal-count").value = "300";
  await panel.submit();
  const pending = panel.submit();
  assert.match(field("signals-status").textContent, /Found 0 of 300.*Checking for new posts/);
  await pending;
  assert.deepEqual(Object.fromEntries(requests[1]), {count: "300", lbank_through_ms: "1200500", action: "Listing", after_listing: "40"});
  assert.match(field("signals-results").innerHTML, /NewListingsFeed\/42/);
});

test("missing fields and outdated table schemas discard the entire cached lookup before retry", async () => {
  const localStore = new Map(), paths = [];
  const panel = await openPanel(false, new Map(), async path => {
    paths.push(path);
    return {rows: [row]};
  }, undefined, undefined, {localStore});
  panel.document.getElementById("signal-count").value = "1";
  await panel.submit();
  const key = [...localStore.keys()].find(key => key.startsWith("wirelog.listingSignals."));
  for (const change of [entry => delete entry.rows[0].currency, entry => entry.version = "old"]) {
    const entry = JSON.parse(localStore.get(key));
    change(entry);
    localStore.set(key, JSON.stringify(entry));
    await panel.submit();
    assert.equal(JSON.parse(localStore.get(key)).rows[0].currency, row.currency);
  }
  assert.deepEqual(paths, Array(3).fill("/api/signals?count=1&action=Listing&lbank_through_ms=1200500"));
});
