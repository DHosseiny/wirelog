import { calculateVolumeProfile } from "./volume-profile.js";

const highColor = "#48bb9a";
const lowColor = "#ee7982";
const pocColor = "#e7cd84";

const rowFont = "bold 10px sans-serif";
const compactVolume = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 3 });
function volumeLabel(value) {
  if (value > 0 && (value < 0.001 || value >= 1e15)) return Number(value.toPrecision(3)).toExponential();
  return compactVolume.format(value);
}

function placeRowLabels(ctx, row, left, split, end, labelRight) {
  const parts = [[row.up, left, split, "↑"], [row.down, split, end, "↓"]].filter(([volume]) => volume > 0);
  const labels = parts.map(([volume, x1, x2, arrow]) => {
    const text = volumeLabel(volume);
    const start = Math.max(0, x1);
    const stop = Math.min(labelRight, x2);
    return { text, arrow, x: (start + stop) / 2, fits: stop - start >= ctx.measureText(text).width + 4 };
  });
  if (labels.every(label => label.fits)) return labels;

  // Keep the split legible beside thin bars. Fall back to the row total near a pane edge.
  const pair = labels.map(label => label.arrow + label.text).join(" ");
  for (const text of [pair, "Σ" + volumeLabel(row.total)]) {
    const width = ctx.measureText(text).width;
    if (end + 3 + width <= labelRight) return [{ text, x: end + 3 + width / 2 }];
    if (Math.min(end, labelRight) - Math.max(0, left) >= width + 4) {
      return [{ text, x: Math.max(0, left) + 2 + width / 2 }];
    }
    const beforeBar = Math.min(left - 3, labelRight);
    if (beforeBar >= width) return [{ text, x: beforeBar - width / 2 }];
  }
  return [];
}

// Draw in the candle series' pane so time and price transforms follow zoom, pan and resize.
class ProfileOverlay {
  constructor(chart, series) {
    this.scale = chart.timeScale();
    this.series = series;
    this.areaLines = [];
    const foreground = { draw: target => this.drawForeground(target) };
    this.views = [
      { zOrder: () => "bottom", renderer: () => this.range ? this : null },
      { zOrder: () => "top", renderer: () => this.profile ? foreground : null },
    ];
  }

  attached({ requestUpdate }) { this.requestUpdate = requestUpdate; }
  paneViews() { return this.views; }

  setRange(range, profile) {
    this.range = range;
    this.profile = profile;
    const levels = [];
    if (profile) {
      const { valueAreaHigh: high, valueAreaLow: low } = profile;
      if (high === low) levels.push({ title: "VAH / VAL", price: high, color: pocColor });
      else levels.push({ title: "VAH", price: high, color: highColor }, { title: "VAL", price: low, color: lowColor });
    }
    while (this.areaLines.length > levels.length) this.series.removePriceLine(this.areaLines.pop());
    levels.forEach((level, index) => {
      if (this.areaLines[index]) this.areaLines[index].applyOptions(level);
      else this.areaLines.push(this.series.createPriceLine({
        ...level, lineVisible: false, axisLabelVisible: true,
      }));
    });
    this.requestUpdate();
  }

  drawLevels(ctx, paneWidth, left, right) {
    const { valueAreaHigh, valueAreaLow, poc } = this.profile;
    // Native price lines round their stroke to whole device pixels. Keep their
    // axis labels, and draw the lines at 1.5 CSS pixels at every pixel density.
    ctx.save();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([]);
    const stroke = (price, color, start, end) => {
      const y = this.series.priceToCoordinate(price);
      if (y == null) return;
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.moveTo(start, y);
      ctx.lineTo(end, y);
      ctx.stroke();
    };
    const flat = valueAreaHigh === valueAreaLow;
    stroke(valueAreaHigh, highColor, 0, flat ? paneWidth / 2 : paneWidth);
    stroke(valueAreaLow, lowColor, flat ? paneWidth / 2 : 0, paneWidth);
    stroke(poc, pocColor, left, right);
    ctx.restore();
  }

  draw(target) {
    this.labelRows = [];
    this.labelBounds = null;
    const [start, end] = this.range;
    const startX = this.scale.timeToCoordinate(start);
    const endX = this.scale.timeToCoordinate(end);
    if (startX == null || endX == null) return;
    const halfBar = this.scale.options().barSpacing / 2;
    const left = startX - halfBar;
    const right = endX + halfBar;
    const width = right - left;
    const profile = this.profile;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      ctx.fillStyle = "rgba(136, 166, 196, 0.045)";
      ctx.fillRect(left, 0, width, mediaSize.height);
      ctx.fillStyle = "rgba(150, 178, 205, 0.5)";
      for (const x of [left, right]) ctx.fillRect(x, 0, 1, mediaSize.height);
      if (!profile) return;

      this.labelBounds = { left, right };
      ctx.font = rowFont;
      // The chart draws the VA titles inside the right edge of the price pane.
      const axisTitle = profile.valueAreaHigh === profile.valueAreaLow ? "VAH / VAL" : "VAH";
      const labelRight = mediaSize.width - ctx.measureText(axisTitle).width - 16;
      const volumeScale = width * 0.38 / profile.maxVolume;
      for (const [index, row] of profile.rows.entries()) {
        if (row.total <= 0) continue;
        const top = this.series.priceToCoordinate(row.high);
        const bottom = this.series.priceToCoordinate(row.low);
        if (top == null || bottom == null) continue;
        const height = Math.max(1, Math.abs(bottom - top) - 0.5);
        const y = Math.min(top, bottom);
        const inValueArea = index >= profile.valueAreaLowIndex && index <= profile.valueAreaHighIndex;
        ctx.globalAlpha = inValueArea ? 0.78 : 0.37;
        ctx.fillStyle = "#63b8d3";
        ctx.fillRect(left, y, row.up * volumeScale, height);
        ctx.fillStyle = "#ab8fcd";
        ctx.fillRect(left + row.up * volumeScale, y, row.down * volumeScale, height);
        const center = (top + bottom) / 2;
        if (center < 5 || center > mediaSize.height - 5) continue;
        const end = left + row.total * volumeScale;
        if (end <= 0 || left >= mediaSize.width) continue;
        const labels = placeRowLabels(ctx, row, left, left + row.up * volumeScale, end, labelRight);
        if (labels.length) this.labelRows.push({ center, top: y, bottom: Math.max(top, bottom), labels });
      }
    });
  }

  drawForeground(target) {
    if (!this.labelBounds) return;
    const { left, right } = this.labelBounds;
    target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
      this.drawLevels(ctx, mediaSize.width, left, right);
      ctx.font = rowFont;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.lineWidth = 2.5;
      ctx.lineJoin = "round";
      ctx.strokeStyle = "#171b20";
      ctx.fillStyle = "#f4f6f8";
      const pointer = this.hoverPoint;
      const hovered = pointer && pointer.x >= left && pointer.x <= right
        ? this.labelRows.find(row => pointer.y >= row.top && pointer.y <= row.bottom) : null;
      let previous = -Infinity;
      for (const row of this.labelRows) {
        if (row !== hovered && (Math.abs(row.center - previous) < 11 ||
            (hovered && Math.abs(row.center - hovered.center) < 11))) continue;
        for (const { text, x } of row.labels) {
          ctx.strokeText(text, x, row.center);
          ctx.fillText(text, x, row.center);
        }
        previous = row.center;
      }
    });
  }
}

export function createProfileTool(chart, series, doc) {
  const element = id => doc.getElementById(id);
  const from = element("profile-from");
  const to = element("profile-to");
  const rows = element("profile-rows");
  const overlay = new ProfileOverlay(chart, series);
  series.attachPrimitive(overlay);
  let times = [];
  let candles;
  let range;
  let drawing = false;
  let first;
  let preview;
  const fmt = new Intl.NumberFormat("en-US", { maximumSignificantDigits: 10 });

  function draw(start, end) {
    const bounds = [Math.min(start, end), Math.max(start, end)];
    const profile = calculateVolumeProfile(candles.values(), ...bounds, Number(rows.value));
    overlay.setRange(bounds, profile);
    return profile;
  }

  function update() {
    let status = "";
    let profile;
    if (drawing) {
      status = first == null ? "Choose the first candle on the price chart or in From." : "Choose the last candle on the price chart or in To.";
      if (first == null) overlay.setRange(null);
      else draw(first, preview ?? first);
    } else if (range) {
      profile = draw(...range);
      const slots = times.indexOf(range[1]) - times.indexOf(range[0]) + 1;
      status = profile
        ? `POC ${fmt.format(profile.poc)}  ·  VAL ${fmt.format(profile.valueAreaLow)}  ·  VAH ${fmt.format(profile.valueAreaHigh)}  ·  Volume ${fmt.format(profile.totalVolume)}  ·  ${profile.volumeCandleCount}/${slots} candles with volume`
        : "No positive volume in this range.";
    } else overlay.setRange(null);

    element("profile-draw-label").textContent = drawing ? "Cancel selection" : range ? "Redraw profile" : "Fixed range volume profile";
    element("profile-draw").setAttribute("aria-pressed", String(drawing));
    element("profile-fields").hidden = !drawing && !range;
    element("profile-clear").hidden = drawing || !range;
    element("profile-status").textContent = status;
    element("profile-key").hidden = !profile;
    from.value = String((drawing ? first : range?.[0]) ?? "");
    to.value = String((drawing ? null : range?.[1]) ?? "");
    to.disabled = drawing && first == null;
  }

  function commit(start, end) {
    range = [Math.min(start, end), Math.max(start, end)];
    drawing = false;
    update();
  }

  function toggleDrawing() {
    drawing = !drawing;
    first = preview = undefined;
    update();
  }

  element("profile-draw").addEventListener("click", toggleDrawing);
  element("profile-clear").addEventListener("click", () => { range = undefined; update(); element("profile-draw").focus(); });
  rows.addEventListener("change", update);
  from.addEventListener("change", () => {
    if (drawing) { first = Number(from.value); preview = undefined; update(); }
    else commit(Number(from.value), range[1]);
  });
  to.addEventListener("change", () => commit(drawing ? first : range[0], Number(to.value)));
  doc.addEventListener("keydown", event => {
    if (drawing && event.key === "Escape") { toggleDrawing(); element("profile-draw").focus(); }
  });
  // The chart suppresses the second of two quick clicks. Track taps directly
  // so nearby clicks, a one-candle range and a fast two-point pick all work.
  const host = chart.chartElement();
  let pointerStart;
  host.addEventListener("pointerdown", event => {
    pointerStart = drawing && event.isPrimary && event.button === 0 ? event : null;
  });
  host.addEventListener("pointercancel", () => { pointerStart = null; });
  host.addEventListener("pointerup", event => {
    const start = pointerStart;
    pointerStart = null;
    if (!drawing || !start || start.pointerId !== event.pointerId ||
        Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > 5) return;
    const pane = chart.panes()[0].getHTMLElement()?.getBoundingClientRect();
    if (!pane) return;
    const x = event.clientX - pane.left - chart.priceScale("left").width();
    const y = event.clientY - pane.top;
    const size = chart.paneSize(0);
    if (x < 0 || x >= size.width || y < 0 || y >= size.height) return;
    const time = chart.timeScale().coordinateToTime(x);
    if (!times.includes(time)) return;
    if (first != null) commit(first, time);
    else { first = time; update(); }
  });
  chart.subscribeCrosshairMove(({ time, paneIndex, point }) => {
    overlay.hoverPoint = paneIndex === 0 ? point : null;
    if (!drawing || first == null) return;
    const next = paneIndex === 0 && times.includes(time) ? time : first;
    if (preview !== next) { preview = next; draw(first, next); }
  });

  return {
    reset(windowTimes, displayedCandles, timeLabel) {
      candles = displayedCandles;
      times = windowTimes;
      drawing = false;
      range = first = preview = undefined;
      element("profile-tool").hidden = !candles.size;
      for (const select of [from, to]) {
        const placeholder = doc.createElement("option");
        placeholder.value = "";
        placeholder.textContent = "Select time";
        placeholder.disabled = true;
        select.replaceChildren(placeholder, ...times.map(time => {
          const option = doc.createElement("option");
          option.value = String(time);
          option.textContent = timeLabel(time);
          return option;
        }));
      }
      update();
    },
  };
}
