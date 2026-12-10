import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import type { CandleWindow } from "../src/candle-viewer/candles.js";
const { createProfileTool } = await import(new URL("../../public/candle-viewer/profile-overlay.js", import.meta.url).href);
const priceToCoordinate = (price: number) => (13 - price) * 80;

class Element {
  textContent = "";
  className = "";
  value = "";
  checked = false;
  hidden = false;
  inert = false;
  href = "";
  hash = "";
  handlers = new Map<string, () => void>();
  submit?: (event: { preventDefault(): void }) => Promise<void>;
  children: Element[] = [];
  classList = { toggle() {} };
  append(...children: Element[]) { this.children.push(...children); }
  replaceChildren(...children: Element[]) { this.children = children; }
  setAttribute() {}
  focus() {}
  removeAttribute(name: string) { if (name === "href") this.href = ""; }
  addEventListener(event: string, handler: NonNullable<Element["submit"]>) {
    if (event === "submit") this.submit = handler;
    else this.handlers.set(event, () => { void handler({ preventDefault() {} }); });
  }
  requestSubmit() { void this.submit?.({ preventDefault() {} }); }
}

function loadUi(search = "", lookup?: (query: URLSearchParams) => Promise<unknown>) {
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  let plotted: Record<string, unknown>[] = [];
  let volumes: typeof plotted = [];
  const mfiLines = new Map<object, typeof plotted>();
  type Level = { price: number; title: string; color: string; axisLabelVisible?: boolean; lineVisible?: boolean };
  const priceLines = new Map<object, Level>();
  const axisLabels = () => Array.from(priceLines.values()).filter(level => level.axisLabelVisible).sort((a, b) => b.price - a.price);
  type ChartPrimitive = {
    attached(options: { requestUpdate(): void }): void;
    paneViews(): { renderer(): { draw(target: unknown): void } | null }[];
  };
  let profilePrimitive: ChartPrimitive;
  let markers: { time: number; text: string }[] = [];
  type ChartEvent = { time?: number; paneIndex: number };
  const crosshairMoves: ((event: ChartEvent) => void)[] = [];
  const pointerEvents = new Map<string, (event: object) => void>();
  let secondsVisible: boolean | undefined;
  let tickLabel: (time: number) => string;
  const context = createContext({
    URLSearchParams, AbortSignal, performance, setInterval, clearInterval,
    document: { location: { search }, getElementById: element, createElement: () => new Element(), addEventListener() {} },
    createProfileTool,
    wirelogCandleLookup: lookup,
    createChart: (_element: Element, options: { timeScale: { tickMarkFormatter: typeof tickLabel } }) => {
      tickLabel = options.timeScale.tickMarkFormatter;
      return {
        addSeries(_type: object, _options: object, paneIndex = 0) {
          return {
            applyOptions() {},
            createPriceLine(options: Level) {
              const level = { ...options };
              const line = { applyOptions(changes: Partial<Level>) { Object.assign(level, changes); } };
              if (paneIndex === 0) priceLines.set(line, level);
              return line;
            },
            removePriceLine(line: object) { priceLines.delete(line); },
            attachPrimitive(primitive: ChartPrimitive) {
              if (paneIndex === 0) profilePrimitive = primitive;
              primitive.attached({ requestUpdate() {} });
            },
            priceToCoordinate,
            setData(data: typeof plotted) {
              if (paneIndex === 1) volumes = data;
              else if (paneIndex === 2) mfiLines.set(this, data);
              else plotted = data;
            },
          };
        },
        removeSeries(line: object) { mfiLines.delete(line); },
        panes: () => [{ setStretchFactor() {}, getHTMLElement: () => ({ getBoundingClientRect: () => ({ left: 0, top: 0 }) }) }, {}, {}],
        chartElement: () => ({ addEventListener: (name: string, fn: (event: object) => void) => pointerEvents.set(name, fn) }),
        paneSize: () => ({ width: 40, height: 100 }),
        priceScale: () => ({ width: () => 0 }),
        subscribeCrosshairMove(callback: (event: ChartEvent) => void) { crosshairMoves.push(callback); },
        timeScale: () => ({
          options: () => ({ barSpacing: 20 }),
          timeToCoordinate: (t: number) => plotted.findIndex(bar => bar.time === t) * 20 + 10,
          coordinateToTime: (x: number) => plotted[x]?.time,
          fitContent() {},
          applyOptions(options: { secondsVisible: boolean }) { secondsVisible = options.secondsVisible; },
        }),
      };
    },
    createSeriesMarkers: () => ({ setMarkers(value: typeof markers) { markers = value; } }),
    createTextWatermark: () => ({ applyOptions() {} }),
    CandlestickSeries: {}, HistogramSeries: {}, LineSeries: {}, CrosshairMode: {}, LineStyle: {},
    ResizeObserver: class { observe() {} },
  });
  const source = readFileSync(new URL("../../public/candle-viewer/app.js", import.meta.url), "utf8");
  runInContext(source.replace(/^import[^\n]+\n/gm, ""), context);
  const quote = () => element("quote-bar").children.find(row => !row.inert)!;
  return { context, element, quote, plotted: () => plotted, volumes: () => volumes, mfiLines,
    levels: () => axisLabels().map(level => [level.title, level.price]),
    axisLabels, profileViews: () => profilePrimitive.paneViews(),
    hover: (time?: number) => crosshairMoves.forEach(move => move({ time, paneIndex: 0 })),
    click: (time: number, paneIndex = 0) => {
      const event = { clientX: plotted.findIndex(bar => bar.time === time), clientY: paneIndex * 100 + 50,
        pointerId: 1, isPrimary: true, button: 0 };
      pointerEvents.get("pointerdown")!(event);
      pointerEvents.get("pointerup")!(event);
    },
    tick: (time: number) => tickLabel(time), secondsVisible: () => secondsVisible, markers: () => markers };
}

test("fixed range profile uses displayed candles, supports reverse picks, and resets with the window", () => {
  const ui = loadUi();
  const target = 1_795_419_000;
  const bar = { time: target, open: "10", high: "12", low: "9", close: "11", volume: "10", complete: true };
  const reference = { venue: "Bybit", symbol: "BTCUSDT", url: "", candles: [
    { ...bar, volume: "999" }, { ...bar, time: target + 2, volume: "6" },
  ] };
  const data = { interval: "1s", coin: "BTC", market: "spot", symbol: "btc_usdt", multiplier: 1,
    from: target - 19, to: target + 20, targetTime: target, candles: [bar], reference };
  ui.context.data = data;
  ui.element("profile-rows").value = "24";
  runInContext("render(data)", ui.context);
  const action = (id: string, event = "click") => ui.element(id).handlers.get(event)!();
  const status = () => ui.element("profile-status").textContent;
  action("profile-draw");
  ui.click(target, 1);
  assert.match(status(), /first candle/);
  ui.click(target + 3);
  ui.hover(target + 1);
  assert.match(status(), /last candle/);
  ui.click(target);
  const selected = status();
  assert.match(selected, /POC .*Volume 16 .*2\/4 candles with volume/);
  assert.equal(ui.element("profile-from").value, String(target));
  assert.equal(ui.element("profile-to").value, String(target + 3));
  assert.deepEqual(ui.levels(), [["VAH", 11], ["POC", 9.0625], ["VAL", 9]]);
  action("profile-draw");
  ui.click(target + 1);
  action("profile-draw");
  assert.equal(status(), selected);
  assert.deepEqual(ui.levels(), [["VAH", 11], ["POC", 9.0625], ["VAL", 9]]);
  ui.element("profile-rows").value = "48";
  action("profile-rows", "change");
  assert.deepEqual(ui.levels(), [["VAH", 11.0625], ["POC", 9.03125], ["VAL", 9]]);
  action("profile-clear");
  assert.equal(status(), "");
  assert.deepEqual(ui.levels(), []);

  action("profile-draw");
  for (const id of ["profile-from", "profile-to"]) {
    ui.element(id).value = String(target + 1);
    action(id, "change");
  }
  assert.match(status(), /No positive volume/);
  assert.deepEqual(ui.levels(), []);

  const flat = { ...bar, low: "10", high: "10", close: "10" };
  ui.context.data = { ...data, candles: [flat], reference: undefined };
  runInContext("render(data)", ui.context);
  action("profile-draw");
  ui.click(target);
  ui.click(target);
  assert.deepEqual(ui.levels(), [["VAH / POC / VAL", 10]]);
  assert.equal(ui.axisLabels()[0]?.color, "#ffffff");
  ui.context.data = { ...data, candles: [], reference: undefined };
  runInContext("render(data)", ui.context);
  assert.equal(status(), "");
  assert.equal(ui.element("profile-tool").hidden, true);
  assert.deepEqual(ui.levels(), []);
});

test("profile draws solid 1.5px levels and displays the volumes in each direction", () => {
  const ui = loadUi();
  const target = 1_795_419_000;
  const up = { time: target, open: "9", high: "12", low: "9", close: "12", volume: "1200", complete: true };
  const down = { ...up, time: target + 1, open: "12", close: "9", volume: "600" };
  ui.context.data = { interval: "1s", coin: "BTC", market: "spot", symbol: "btc_usdt", multiplier: 1,
    from: target - 19, to: target + 20, targetTime: target, candles: [up, down] };
  ui.element("profile-rows").value = "12";
  runInContext("render(data)", ui.context);
  ui.element("profile-draw").handlers.get("click")!();
  ui.click(target - 10);
  ui.click(target + 10);
  assert.deepEqual(ui.axisLabels().map(level => [level.title, level.color, level.lineVisible]),
    [["VAH", "#48bb9a", false], ["POC", "#ffffff", false], ["VAL", "#ee7982", false]]);

  const strokes: { color: string; width: number; dash: number[]; points: number[][] }[] = [];
  const fills: { color: string; width: number }[] = [];
  const text: string[] = [];
  let points: number[][] = [];
  let dash: number[] = [];
  const context = {
    fillStyle: "", strokeStyle: "", lineWidth: 1,
    beginPath() { points = []; },
    moveTo(x: number, y: number) { points.push([x, y]); },
    lineTo(x: number, y: number) { points.push([x, y]); },
    save() {}, restore() {},
    fillRect(_x: number, _y: number, width: number) { fills.push({ color: this.fillStyle, width }); },
    setLineDash(value: number[]) { dash = value; },
    stroke() { strokes.push({ color: this.strokeStyle, width: this.lineWidth, dash, points }); },
    measureText(value: string) { return { width: value.length * 6 }; },
    fillText(value: string) { text.push(value); }, strokeText() {},
  };
  const scope = { context, mediaSize: { width: 800, height: 400 } };
  const targetCanvas = { useMediaCoordinateSpace(draw: (canvas: typeof scope) => void) { draw(scope); } };
  for (const view of ui.profileViews()) view.renderer()?.draw(targetCanvas);
  for (const { color, price } of ui.axisLabels()) {
    const y = priceToCoordinate(price);
    assert.deepEqual(strokes.find(stroke => stroke.color === color),
      { color, width: 1.5, dash: [], points: [[0, y], [scope.mediaSize.width, y]] });
  }
  const buyBars = fills.filter(fill => fill.color === "#4299ff");
  const sellBars = fills.filter(fill => fill.color === "#f58bb7");
  assert.equal(buyBars.length, 12);
  assert.equal(sellBars.length, 12);
  assert.ok(buyBars.every((buy, index) => buy.width > 0 && buy.width === 2 * sellBars[index]!.width));
  assert.ok(text.includes("100"), "each price band has 100 up volume");
  assert.ok(text.includes("50"), "each price band has 50 down volume");
});

test("signal links fill the form and load the ticker at the exact second once", async () => {
  const requests: URLSearchParams[] = [];
  const lookup = async (query: URLSearchParams) => { requests.push(query); throw new Error("Missing history"); };
  const ui = loadUi("?coin=1000CAT&at=2026-11-10T00%3A01%3A07&interval=10s", lookup);
  assert.equal(ui.element("date").value, "2026-11-10");
  assert.equal(ui.element("time").value, "00:01:07");
  assert.equal(ui.element("interval").value, "10s");
  assert.equal(ui.element("wirelog-home").hash, "signals");
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.get("coin"), "1000CAT");
  assert.equal(requests[0]!.get("at"), "2026-11-10T00:01:07");
  assert.equal(requests[0]!.get("interval"), "10s");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(ui.element("message").textContent, /Missing history/);
  loadUi("", lookup);
  const invalid = loadUi("?coin=BTC&at=2026-02-31T12:00:00&interval=10s", lookup);
  assert.match(invalid.element("message").textContent, /invalid/);
  assert.equal(requests.length, 1);
  const query = new URLSearchParams({ coin: "A\u0301भारत", at: "2026-11-10T00:01:07", interval: "10s" });
  const unicode = loadUi("?" + query, lookup);
  assert.equal(unicode.element("coin").value, "Áभारत");
  assert.equal(requests[1]!.get("coin"), "Áभारत");
  query.set("coin", "\u0345ABC");
  assert.match(loadUi("?" + query, lookup).element("message").textContent, /invalid/);
  assert.equal(requests.length, 2);
});

test("viewer shows signed open-to-close changes for gains, losses, flat and tiny prices", () => {
  const { context } = loadUi();
  for (const [open, close, text, className] of [
    ["0.012530", "0.017609", "+40.53%", "change-up"],
    ["0.017609", "0.012557", "-28.69%", "change-down"],
    ["12.300", "12.30", "0.00%", ""],
    ["0.000000001", "0.0000000011", "+10.00%", "change-up"],
  ]) {
    context.bar = { open, close };
    const result = runInContext("candleChange(bar)", context);
    assert.equal(result.text, text);
    assert.equal(result.className, className);
  }
  assert.equal(runInContext("candleChange(undefined).text", context), "—");
});

test("MFI line breaks at unavailable readings and agrees with the table and hover", () => {
  const ui = loadUi();
  const targetTime = 1789574040;
  const candles = [0, 60, 120, 180].map(offset => ({
    time: targetTime + offset, open: "2", high: "3", low: "1", close: "2", volume: "10", complete: true,
  }));
  const points = candles.map(({ time }, i) => ({ time, value: [0, null, 73.456, 100][i] }));
  const data = {
    interval: "1m", coin: "BTC", market: "spot", symbol: "btc_usdt", multiplier: 1,
    from: targetTime - 19 * 60, to: targetTime + 20 * 60, targetTime, candles, mfi: { period: 14, points },
  };
  ui.context.data = data;
  runInContext("render(data)", ui.context);
  const plottedValues = () => Array.from(ui.mfiLines.values(), line => Array.from(line, point => point.value));
  assert.deepEqual(plottedValues(), [[0], [73.456, 100]]);
  const rows = ui.element("candle-rows").children;
  assert.deepEqual(rows.slice(19, 23).map(row => row.children[7]?.textContent), ["0.00", "—", "73.46", "100.00"]);
  const hoverMfi = () => ui.quote().children[1]?.children.at(-1)?.children[0]?.textContent;
  assert.equal(hoverMfi(), "0.00");
  ui.hover(targetTime + 60);
  assert.equal(hoverMfi(), "—");
  ui.hover(targetTime + 120);
  assert.equal(hoverMfi(), "73.46");
  ui.context.data = { ...data, mfi: { period: 14, points: [] } };
  runInContext("render(data)", ui.context);
  assert.deepEqual(plottedValues(), [[]]);
  assert.equal(hoverMfi(), "—");
});

test("volume histogram uses displayed candles, preserving zeros, gaps and fallback sources", () => {
  const ui = loadUi();
  const targetTime = 1789574040;
  const bar = { time: targetTime, open: "2", high: "3", low: "1", close: "2", volume: "0", complete: true };
  const data = {
    interval: "1m", coin: "BTC", market: "spot", symbol: "btc_usdt", multiplier: 1,
    from: targetTime - 19 * 60, to: targetTime + 20 * 60, targetTime,
    candles: [bar, { ...bar, time: targetTime + 60, volume: null }],
    references: [{ provider: "Binance", venue: "Binance Futures", symbol: "BTCUSDT", url: "https://www.binance.com/en/futures/BTCUSDT",
      candles: [{ ...bar, volume: "99" }, { ...bar, time: targetTime + 120, volume: "3.125", volumeSource: "Binance Spot" }] }],
  };
  ui.context.data = data;
  runInContext("render(data)", ui.context);
  const volumes = ui.volumes();
  assert.equal(volumes.length, 40);
  assert.deepEqual(Array.from(volumes.slice(18, 22), point => point.value), [undefined, 0, undefined, 3.125]);
  assert.equal(volumes[21]?.time, targetTime + 120);
  const rows = ui.element("candle-rows").children;
  assert.deepEqual(rows.slice(18, 22).map(row => row.children[6]?.textContent), ["—", "0", "—", "3.125 · Binance Spot"]);
  const quoteVolume = () => ui.quote().children[1]?.children[5]?.children[0]?.textContent;
  assert.equal(quoteVolume(), "0");
  ui.hover(targetTime + 60);
  assert.equal(quoteVolume(), "—");
  ui.hover(targetTime + 120);
  assert.equal(quoteVolume(), "3.125 · Binance Spot");
  ui.context.data = { ...data, candles: [], references: [] };
  runInContext("render(data)", ui.context);
  assert.equal(ui.volumes().length, 0);
});

test("table and hover details agree while selected candles retain their directional wick colors", () => {
  const ui = loadUi();
  const targetTime = 1789574040;
  const data: CandleWindow = {
    coin: "BLUECHIP", market: "spot", symbol: "bluechip_usdt", multiplier: 1,
    interval: "1m", timeZone: "+03:30", targetTime, from: targetTime - 19 * 60, to: targetTime + 20 * 60,
    candles: [
      { time: targetTime, open: "0.012530", high: "0.019081", low: "0.012529", close: "0.017609", volume: "209673", complete: true },
      { time: targetTime + 60, open: "0.017609", high: "0.017609", low: "0.012451", close: "0.012557", volume: "185416", complete: true },
    ],
    missingMinutes: [], targetAvailable: true, fallbackReason: null, fetchedAt: "2026-11-13T00:00:00Z",
  };
  ui.context.data = data;
  runInContext("render(data)", ui.context);
  const rows = ui.element("candle-rows").children;
  assert.equal(rows.length, 40);
  assert.equal(rows[19]!.children[5]!.textContent, "+40.53%");
  assert.equal(rows[20]!.children[5]!.textContent, "-28.69%");
  assert.equal(rows[0]!.children[5]!.textContent, "—");
  const hoverChange = () => ui.quote().children[1]!.children[4]!.children[0]!;
  assert.equal(hoverChange().textContent, "+40.53%");
  ui.hover(targetTime + 60);
  assert.equal(hoverChange().textContent, "-28.69%");
  assert.equal(hoverChange().className, "change-down");
  const quoteRows = ui.element("quote-bar").children;
  assert.equal(quoteRows.length, 40);
  ui.hover(targetTime - 60);
  assert.equal(ui.quote().children[1]!.textContent, "No candle at this time");
  assert.equal(quoteRows.filter(row => !row.inert).length, 1);
  ui.hover();
  assert.equal(hoverChange().textContent, "+40.53%");
  assert.equal(ui.element("quote-bar").children, quoteRows);
  for (const plotted of ui.plotted()) {
    assert.equal(plotted.wickColor, undefined);
    assert.equal(plotted.borderColor, undefined);
  }
});

test("chart extends wicks to an out-of-range spot open without changing the table or quote", () => {
  const ui = loadUi();
  const targetTime = 1794183120;
  const data: CandleWindow = {
    coin: "ORBIO", market: "spot", symbol: "orbio_usdt", multiplier: 1,
    interval: "1m", timeZone: "+03:30", targetTime, from: targetTime - 19 * 60, to: targetTime + 20 * 60,
    candles: [
      { time: targetTime, open: "0.024811", high: "0.024809", low: "0.024807", close: "0.024807", volume: "4029.23", complete: true },
      { time: targetTime + 60, open: "0.030826", high: "0.030838", low: "0.030837", close: "0.030838", volume: "7703.92", complete: true },
    ],
    missingMinutes: [], targetAvailable: true, fallbackReason: "no-futures-candle", fetchedAt: "2026-11-10T00:00:00Z",
  };
  ui.context.data = data;
  runInContext("render(data)", ui.context);
  assert.equal(ui.plotted()[19]?.high, 0.024811);
  assert.equal(ui.plotted()[20]?.low, 0.030826);
  const rows = ui.element("candle-rows").children;
  assert.equal(rows[19]?.children[2]?.textContent, "0.024809");
  assert.equal(rows[20]?.children[3]?.textContent, "0.030837");
  assert.equal(ui.quote().children[1]!.children[1]?.children[0]?.textContent, "0.024809");
  assert.match(ui.element("message").textContent, /wicks were extended/);
});

test("one-second reference colors, venue labels, target and counts survive mixed and archive-only windows", () => {
  const ui = loadUi();
  const target = 1_795_000_000;
  const bar = { time: target, open: "10", high: "12", low: "9", close: "11", volume: "45", complete: true };
  const lbankBar = { ...bar, time: target - 1 };
  const reference = { venue: "Bybit", symbol: "BTCUSDT", url: "https://cryptolisting.ws/listing/example", candles: [
    bar, { ...bar, time: target + 1, close: "9" }, { ...lbankBar, close: "12" },
  ] };
  const data = {
    coin: "BTC", symbol: "btc_usdt", market: "spot", multiplier: 1, interval: "1s", targetTime: target,
    from: target - 19, to: target + 20, targetAvailable: false, candles: [lbankBar], reference,
    missingMinutes: Array.from({ length: 40 }, (_, i) => target - 19 + i).filter(t => t !== lbankBar.time),
    fallbackReason: null,
  };
  ui.context.data = data;
  runInContext("render(data)", ui.context);
  assert.equal(ui.plotted()[18]?.close, 11);
  assert.equal(ui.plotted()[18]?.color, undefined);
  assert.equal(ui.plotted()[19]?.color, "#69bff3");
  assert.equal(ui.plotted()[19]?.wickColor, "#69bff3");
  assert.equal(ui.plotted()[20]?.color, "#bc9dea");
  assert.equal(ui.markers()[0]?.text, "Selected · Bybit via CryptoListing.ws");
  assert.match(ui.quote().children[0]!.textContent, /Bybit via CryptoListing\.ws/);
  ui.hover(target - 1);
  assert.match(ui.quote().children[0]!.textContent, /LBank spot/);
  const rows = ui.element("candle-rows").children;
  assert.equal(rows[18]?.children[8]?.textContent, "LBank spot");
  assert.equal(rows[19]?.children[8]?.textContent, "Bybit via CryptoListing.ws");
  assert.equal(ui.element("source-heading").hidden, false);
  assert.equal(ui.element("source-legend").children[1]?.href, reference.url);
  assert.equal(ui.element("candle-count").textContent, "3 / 40 candles");
  assert.equal(ui.element("data-summary").textContent, "1 LBank · 2 reference · 37 missing");
  assert.doesNotMatch(ui.element("message").textContent, /selected interval may/);

  ui.context.data = { ...data, market: null, candles: [], symbol: "BTC_USDT", lbankUnavailable: true };
  runInContext("render(data)", ui.context);
  assert.equal(ui.element("chart").hidden, false);
  assert.equal(ui.element("empty-state").hidden, true);
  assert.equal(ui.element("lbank-key").hidden, true);
  assert.equal(ui.element("market-badge").textContent, "Bybit via CryptoListing.ws");
  assert.equal(ui.element("chart-title").textContent, "BTC/USDT");
  assert.match(ui.element("message").textContent, /LBank data could not be loaded/);
  assert.doesNotMatch(ui.element("message").textContent, /no trades/);

  ui.context.data = { ...data, reference: { ...reference, candles: [] } };
  runInContext("render(data)", ui.context);
  assert.match(ui.element("message").textContent, /no additional candles/);
  assert.equal(ui.element("source-legend").hidden, false);
  assert.equal(ui.element("source-legend").children[1]?.href, reference.url);
  assert.equal(ui.element("source-heading").hidden, true);
  assert.equal(ui.markers().length, 0);
  assert.equal(ui.element("candle-rows").children[19]?.children.at(-1)?.textContent, "Selected · Missing");
  ui.context.data = { ...data, reference: undefined };
  runInContext("render(data)", ui.context);
  assert.equal(ui.element("source-legend").hidden, true);
  assert.equal(ui.element("candle-rows").children[18]?.children.length, 9);
});

test("ten-second reference and partial candles identify the venue and available history", () => {
  const ui = loadUi();
  const target = 1_795_419_000;
  const bar = { time: target, open: "0.2078", high: "0.2079", low: "0.2034", close: "0.2034", volume: "19396.91", complete: true };
  ui.context.data = {
    interval: "10s", coin: "CYBER", market: "spot", symbol: "cyber_usdt", multiplier: 1,
    targetTime: target, from: target - 19 * 10, to: target + 20 * 10, candles: [bar],
    reference: { venue: "Bybit", symbol: "CYBERUSDT", url: "https://cryptolisting.ws/listing/example",
      candles: [bar, { ...bar, time: target + 10, partial: true }, { ...bar, time: target + 20, partial: true, complete: false }] },
  };
  runInContext("render(data)", ui.context);
  const rows = ui.element("candle-rows").children;
  assert.equal(rows[19]!.children.at(-1)!.textContent, "Selected · Closed");
  assert.equal(rows[19]!.children[8]!.textContent, "LBank spot");
  assert.equal(rows[20]!.children.at(-1)!.textContent, "Partial");
  assert.equal(rows[21]!.children.at(-1)!.textContent, "Partial · Forming");
  ui.hover(target + 10);
  assert.match(ui.quote().children[0]!.textContent, /11:00:10 · Bybit via CryptoListing\.ws · Partial/);
  assert.match(ui.element("message").textContent, /2 of 40 candles use reference prices from Bybit via CryptoListing\.ws/);
  assert.match(ui.element("message").textContent, /incomplete trade history/);
});

test("archive and direct Binance candles fill distinct slots and keep their venues and source links", () => {
  const ui = loadUi();
  const target = 1_795_419_000;
  const bar = { time: target, open: "10", high: "12", low: "9", close: "11", volume: "45", complete: true };
  const archive = { provider: "CryptoListing.ws", venue: "Binance Spot", symbol: "SKYUSDT",
    url: "https://cryptolisting.ws/listing/example", candles: [{ ...bar, time: target - 10 }] };
  const spot = { provider: "Binance", venue: "Binance Spot", symbol: "SKYUSDT",
    url: "https://www.binance.com/en/trade/SKY_USDT?type=spot", candles: [bar, { ...bar, time: target - 10, close: "9" }, { ...bar, time: target + 10 }] };
  const futures = { provider: "Binance", venue: "Binance Futures", symbol: "SKYUSDT",
    url: "https://www.binance.com/en/futures/SKYUSDT", candles: [
      { ...bar, time: target - 20, close: "9" }, { ...bar, close: "9" },
    ] };
  const data = { interval: "10s", coin: "SKY", market: "spot", symbol: "sky_usdt", multiplier: 1,
    targetTime: target, from: target - 19 * 10, to: target + 20 * 10, candles: [{ ...bar, time: target - 20 }],
    references: [archive, futures, spot], reference: archive };
  ui.context.data = data;
  runInContext("render(data)", ui.context);
  const rows = ui.element("candle-rows").children;
  assert.deepEqual(rows.slice(17, 21).map(row => row.children[8]?.textContent),
    ["LBank spot", "Binance Spot via CryptoListing.ws", "Binance Futures", "Binance Spot"]);
  assert.deepEqual(Array.from(ui.plotted().slice(17, 21), point => point.close), [11, 11, 9, 11]);
  assert.equal(ui.markers()[0]?.text, "Selected · Binance Futures");
  ui.hover(target + 10);
  assert.match(ui.quote().children[0]!.textContent, /Binance Spot/);
  assert.equal(ui.element("candle-count").textContent, "4 / 40 candles");
  assert.deepEqual(ui.element("source-legend").children.slice(1).map(link => link.href), [archive.url, futures.url, spot.url]);

  ui.context.data = { ...data, interval: "1m", market: null, candles: [], reference: undefined,
    from: target - 19 * 60, to: target + 20 * 60, references: [futures, { ...spot, url: "https://www.binance.com.example.org/" }] };
  runInContext("render(data)", ui.context);
  assert.equal(ui.element("market-badge").textContent, "Binance Futures");
  assert.equal(ui.element("candle-count").textContent, "1 / 40 candles");
  assert.equal(ui.element("candle-rows").children[19]?.children[8]?.textContent, "Binance Futures");
  assert.equal(ui.element("source-legend").children[2]?.href, "");
});

for (const { interval, seconds, utcTime, previousTime, selectedTime } of [
  { interval: "1s", seconds: 1, utcTime: "10:19:37", previousTime: "13:49:36", selectedTime: "13:49:37" },
  { interval: "10s", seconds: 10, utcTime: "10:19:37", previousTime: "13:49:27", selectedTime: "13:49:37" },
  { interval: "5m", seconds: 300, utcTime: "10:15:00", previousTime: "13:40", selectedTime: "13:45" },
  { interval: "15m", seconds: 900, utcTime: "10:15:00", previousTime: "13:30", selectedTime: "13:45" },
  { interval: "1h", seconds: 3600, utcTime: "10:00:00", previousTime: "12:30", selectedTime: "13:30" },
] as const) {
  test(`loading ${interval} renders 40 matching slots with the 20th candle selected`, async () => {
    const ui = loadUi();
    const targetTime = Date.parse(`2026-11-09T${utcTime}Z`) / 1000;
    const data: CandleWindow = {
      coin: "BTC", market: "futures", symbol: "BTCUSDT", multiplier: 1,
      interval, timeZone: "+03:30", targetTime, from: targetTime - 19 * seconds, to: targetTime + 20 * seconds,
      candles: [{ time: targetTime, open: "10", high: "12", low: "9", close: "11", volume: "25", complete: false }],
      missingMinutes: Array.from({ length: 40 }, (_, index) => targetTime + (index - 19) * seconds).filter(time => time !== targetTime),
      targetAvailable: true, fallbackReason: null, fetchedAt: "2026-11-09T10:19:00Z",
    };
    let request: string | undefined;
    ui.context.fetch = async (url: string) => {
      request = url;
      const multiple = new URL(url, "http://localhost").searchParams.get("sourceMode") === "multiple";
      return Response.json({ ...data, candles: data.candles.map(bar => ({
        ...bar, volume: multiple ? bar.volume : null, volumeSource: multiple ? "Binance Spot" : undefined,
      })) });
    };
    ui.element("coin").value = "BTC";
    ui.element("date").value = "2026-11-09";
    const inputTime = seconds < 60 ? "13:49:37" : "13:49";
    ui.element("time").value = inputTime;
    ui.element("interval").value = interval;
    for (const allowMultiple of [true, false]) {
      ui.element("allow-multiple-sources").checked = allowMultiple;
      await ui.element("search-form").submit!({ preventDefault() {} });
      assert.equal(request, `./api/candles?coin=BTC&at=2026-11-09T${encodeURIComponent(inputTime)}&interval=${interval}&sourceMode=${allowMultiple ? "multiple" : "single"}`);
      assert.equal(ui.volumes()[19]?.value, allowMultiple ? 25 : undefined);
      const volumeCell = ui.element("candle-rows").children[19]!.children[6]!;
      assert.equal(volumeCell.textContent, allowMultiple ? "25 · Binance Spot" : "—");
      assert.equal(volumeCell.className, allowMultiple ? "sourced-volume" : "");
    }
    assert.equal(ui.element("market-badge").textContent, "LBank futures");
    assert.equal(ui.element("timeframe-badge").textContent, interval);
    assert.ok(ui.element("chart-description").textContent.includes(selectedTime));
    assert.ok(ui.quote().children[0]!.textContent.includes(selectedTime));
    assert.equal(ui.tick(targetTime), selectedTime);
    assert.equal(ui.secondsVisible(), seconds < 60);
    assert.match(ui.element("message").textContent, /39 of 40 candles are missing/);
    assert.deepEqual(Array.from(ui.plotted(), bar => bar.time), Array.from({ length: 40 }, (_, index) => data.from + index * seconds));
    assert.equal(ui.plotted()[18]?.open, undefined);
    assert.equal(ui.plotted()[19]?.open, 10);
    const rows = ui.element("candle-rows").children;
    assert.equal(rows.length, 40);
    assert.ok(rows[18]!.children[0]!.textContent.includes(previousTime));
    assert.ok(rows[19]!.children[0]!.textContent.includes(selectedTime));
    assert.equal(rows[19]!.children.at(-1)!.textContent, "Selected · Forming");
    assert.equal(ui.element("window-range").textContent, `${rows[0]!.children[0]!.textContent} — ${rows[39]!.children[0]!.textContent}`);
  });
}
