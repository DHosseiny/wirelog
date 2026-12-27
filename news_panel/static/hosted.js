"use strict";

// Only the Pages build loads this adapter. Credentials live in this tab's memory.
window.wirelogHosted = (() => {
  let config, cachedRows;
  const lookups = new Map();
  const lookupTypes = {
    candles: {name: "candle", field: "candles", result: "a chart", timeout: 600_000},
    signals: {name: "signals", field: "rows", result: "a signals table", timeout: 7_500_000},
  };
  const pending = new Map();
  const openStates = new Set(["queued", "fetching", "export_queued", "exporting"]);
  const numericId = id => /^[1-9]\d*$/.test(id);
  const validId = id => numericId(id) || /^[a-f0-9]{32}$/.test(id);
  const workflow = "actions/workflows/collect.yml";

  function credential() {
    const token = window.wirelogAccess?.credential();
    if (!token) throw new Error("Sign in with GitHub to open Wirelog.");
    return token;
  }
  async function github(path, {method = "GET", data, raw = false, signal} = {}) {
    const headers = {
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2026-03-10",
      Authorization: `Bearer ${credential()}`,
    };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    const url = `https://api.github.com/repos/${config.repository}/${path}`;
    const options = {
      method, headers, body: JSON.stringify(data), cache: "no-store", credentials: "omit", redirect: "error",
      referrerPolicy: "no-referrer", signal,
    };
    let response = await fetch(url, options);
    if (method === "GET" && response.status === 403 && response.headers.get("X-RateLimit-Remaining") !== "0"
        && !response.headers.has("Retry-After")) {
      // The archive and workflow status are public. A signed-in collaborator
      // with only Metadata permission can still read these public resources.
      delete headers.Authorization;
      response = await fetch(url, options);
    }
    if (!response.ok) {
      if (response.status === 401) disconnect();
      const body = await response.json().catch(() => ({}));
      const detail = response.status === 401 ? "Your GitHub session expired. Sign in again." : body?.message;
      const needsWrite = method === "POST" && response.status === 403
        && response.headers.get("X-RateLimit-Remaining") !== "0" && !response.headers.has("Retry-After")
        && !/rate limit/i.test(detail || "");
      const hint = needsWrite ? " Running jobs requires write access to the Wirelog repository and Actions write permission for the Wirelog GitHub App." : "";
      const error = new Error(`GitHub returned ${response.status}. ${detail || "The request failed."}${hint}`);
      error.status = response.status;
      throw error;
    }
    return response;
  }
  async function archive(path, allowMissing = false, signal) {
    try {
      return await github(`contents/${path}?ref=archive`, {raw: true, signal});
    } catch (error) {
      if (allowMissing && error.status === 404) return null;
      throw error;
    }
  }
  function disconnect() {
    for (const controller of lookups.values()) controller.abort();
    cachedRows = null; pending.clear();
    window.wirelogAccess?.disconnect();
  }
  async function initialize() {
    credential();
    const response = await fetch("./wirelog.json", {cache: "no-store"});
    if (!response.ok) throw new Error("Could not load the published panel configuration.");
    config = await response.json();
    if (!/^[a-z\d-]+\/[a-z\d_.-]+$/i.test(config.repository)) {
      throw new Error("Invalid GitHub repository configuration.");
    }
    return {...config, google: {}};
  }
  function overlayRun(run, saved) {
    const id = String(run.id);
    const job = saved || pending.get(id) || {id, created: Date.parse(run.created_at), filters: {}, ready: 0};
    if (run.status !== "completed") {
      if (saved && openStates.has(saved.status)) return saved;
      return {...job, status: job.ready ? "exporting" : run.status === "in_progress" ? "fetching" : "queued", reason: ""};
    }
    if (saved && !openStates.has(saved.status)) return saved;
    const reason = run.conclusion === "success" ? "The workflow finished without a final archive entry."
      : `GitHub Actions reported ${run.conclusion || "a failure"} before saving a final job status.`;
    return {...job, status: run.conclusion === "cancelled" ? "interrupted" : "failed", reason};
  }
  async function list(offset, limit) {
    const [index, recent] = await Promise.all([
      archive("index.json", true),
      github(workflow + "/runs?event=workflow_dispatch&branch=main&per_page=100"),
    ]);
    const jobs = new Map((index ? await index.json() : []).map(job => [String(job.id), job]));
    for (const [id, job] of pending) if (!jobs.has(id)) jobs.set(id, job);
    for (const run of (await recent.json()).workflow_runs) {
      const id = String(run.id);
      jobs.set(id, overlayRun(run, jobs.get(id)));
    }
    const sorted = [...jobs.values()].sort((a, b) => b.created - a.created);
    return {jobs: sorted.slice(offset, offset + limit), total: sorted.length};
  }
  async function detail(id) {
    const response = await archive(`jobs/${id}/job.json`, true);
    const job = response ? await response.json() : null;
    if (!numericId(id)) {
      if (job) return job;
      throw new Error("Job was not found in your archive.");
    }
    if (job && !openStates.has(job.status) && !pending.has(id)) return job;
    try {
      const run = await (await github(`actions/runs/${id}`)).json();
      if (run.status === "completed" && job && !openStates.has(job.status)) pending.delete(id);
      return overlayRun(run, job);
    } catch (error) {
      if (job && error.status === 404) return job;
      throw error;
    }
  }
  async function dispatchRun(workflowPath, spec, missingIdMessage, signal) {
    const response = await github(workflowPath + "/dispatches", {
      method: "POST", data: {ref: "main", inputs: {request: JSON.stringify(spec)}}, signal,
    });
    const run = await response.json().catch(() => null);
    const id = String(run?.workflow_run_id);
    if (!numericId(id)) throw new Error(missingIdMessage);
    return id;
  }
  async function dispatch(spec) {
    const id = await dispatchRun(workflow, spec, "GitHub accepted the job. Open Job history to check its status.");
    pending.set(id, {...spec, id, created: Date.now(), status: "queued", ready: 0});
    return {id};
  }
  function cancelCandles() { lookups.get("candles")?.abort(); }
  function nextPoll(signal) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, 5000);
      function cancel() { clearTimeout(timer); reject(signal.reason); }
      signal.addEventListener("abort", cancel, {once: true});
    });
  }
  async function lookup(kind, spec, callerSignal) {
    lookups.get(kind)?.abort();
    const controller = new AbortController();
    lookups.set(kind, controller);
    const type = lookupTypes[kind];
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error(`Timed out waiting for the GitHub ${type.name} lookup.`)), type.timeout);
    try {
      signal.throwIfAborted();
      const id = await dispatchRun(`actions/workflows/${kind}.yml`, spec, `GitHub accepted the ${type.name} lookup but returned no run ID.`, signal);
      // GitHub can briefly return 404 for the status of an accepted run.
      let consecutiveMisses = 0;
      for (;;) {
        let run;
        try {
          run = await (await github(`actions/runs/${id}`, {signal})).json();
        } catch (error) {
          if (error.status !== 404 || consecutiveMisses >= 6) throw error;
          consecutiveMisses++;
          await nextPoll(signal);
          continue;
        }
        consecutiveMisses = 0;
        if (run.status === "completed") {
          const file = await archive(`${kind}/${id}.json`, true, signal);
          const result = file && await file.json();
          if (typeof result?.error === "string") throw new Error(result.error);
          if (run.conclusion !== "success") throw new Error(`The GitHub ${type.name} lookup ended with ${run.conclusion || "a failure"}.`);
          if (!Array.isArray(result?.[type.field])) throw new Error(`The ${type.name} lookup finished without ${type.result} in the archive.`);
          return kind === "signals" ? {...result, runId: id} : result;
        }
        await nextPoll(signal);
      }
    } finally {
      clearTimeout(timer);
      if (lookups.get(kind) === controller) lookups.delete(kind);
    }
  }
  function candles(query, callerSignal) {
    return lookup("candles", {coin: query.get("coin"), at: query.get("at"),
      interval: query.get("interval") || "1m", sourceMode: query.get("sourceMode") || "multiple"}, callerSignal);
  }
  async function signalChart(key, signal) {
    if (typeof key !== "string" || !/^[a-z0-9-]{1,120}$/.test(key)) throw new Error("Invalid signal chart key.");
    return (await archive(`signal-charts/${key}.json`, false, signal)).json();
  }
  async function latestSignals(currentRunId) {
    let response;
    try {
      response = await github("git/trees/archive:signals");
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
    // Archive filenames are workflow run IDs. Some runs saved a feed error instead of rows.
    const {tree} = await response.json();
    const files = tree.filter(entry => entry.type === "blob" && /^[1-9]\d*\.json$/.test(entry.path))
      .sort((a, b) => b.path.length - a.path.length || b.path.localeCompare(a.path));
    for (const {path} of files) {
      const runId = path.slice(0, -5);
      if (runId === currentRunId) return null;
      const file = await archive(`signals/${path}`, true);
      const result = file && await file.json();
      if (!Array.isArray(result?.rows)) continue;
      if (!result.query?.base_run) return {...result, runId};
      // Reassemble additions from both ends of the cached history.
      const pages = [result.rows];
      let query = result.query, count = query.count;
      const seen = new Set([runId]);
      while (query.base_run) {
        const base = query.base_run;
        if (!numericId(base) || seen.has(base)) break;
        seen.add(base);
        const previous = await archive(`signals/${base}.json`, true);
        const page = previous && await previous.json();
        if (!Array.isArray(page?.rows) || !page.query ||
            (page.query.include_missing_charts ?? true) !== (query.include_missing_charts ?? true) ||
            ["schema", "exchange", "market", "action", "ticker_count", "ticker_limit"].some(key => page.query[key] !== query[key])) break;
        pages.push(page.rows);
        if (!result.query.cached_count) count += page.rows.length;
        query = page.query;
      }
      if (!query.base_run) return {...result, rows: pages.reverse().flat(), query: {...result.query, count}, runId};
    }
    return null;
  }
  async function request(path, data, schema) {
    credential();
    const url = new URL(path, location.origin);
    if (url.pathname === "/api/signals" && data === undefined) {
      const count = Number(url.searchParams.get("count") ?? 20);
      if (!Number.isSafeInteger(count) || count < 1) throw new Error("Enter a positive whole number of signals.");
      const exchange = url.searchParams.get("exchange");
      if (exchange && !config.signal_exchanges.includes(exchange)) throw new Error("Choose a supported exchange.");
      const market = url.searchParams.get("market");
      if (market && (exchange !== "Coinbase" || market !== "Roadmap")) throw new Error("Choose a supported Coinbase market.");
      const action = url.searchParams.get("action");
      if (action && !["Listing", "Delisting"].includes(action)) throw new Error("Choose a supported signal type.");
      const tickerCount = url.searchParams.get("ticker_count");
      if (tickerCount && !["single", "multi"].includes(tickerCount)) throw new Error("Choose a supported ticker count.");
      const tickerLimit = url.searchParams.get("ticker_limit");
      if (tickerLimit !== null && !["first_two", "all"].includes(tickerLimit) && !numericId(tickerLimit)) {
        throw new Error("Choose a ticker position, 1 & 2, or All.");
      }
      const includeMissingCharts = url.searchParams.get("include_missing_charts");
      if (includeMissingCharts !== null && !["true", "false"].includes(includeMissingCharts)) {
        throw new Error("Choose whether to include signals without CryptoListing.ws charts.");
      }
      const spec = {count};
      const through = url.searchParams.get("lbank_through_ms");
      if (through !== null) {
        if (!numericId(through) || Number(through) > 172800000) throw new Error("Invalid LBank history duration.");
        spec.lbank_through_ms = Number(through);
      }
      if (exchange) spec.exchange = exchange;
      if (market) spec.market = market;
      if (action) spec.action = action;
      if (tickerCount) spec.ticker_count = tickerCount;
      if (tickerLimit) spec.ticker_limit = numericId(tickerLimit) ? Number(tickerLimit) : tickerLimit;
      if (includeMissingCharts === "false") spec.include_missing_charts = false;
      if (schema) spec.schema = schema;
      if (url.searchParams.has("oldest")) spec.oldest = url.searchParams.get("oldest");
      for (const name of ["before_listing", "before_delisting", "before_coin_listing",
                          "after_listing", "after_delisting", "after_coin_listing", "cached_count", "base_run"]) {
        const value = url.searchParams.get(name);
        if (value === null) continue;
        if (!numericId(value)) throw new Error("Invalid signal history cursor.");
        spec[name] = name === "base_run" ? value : Number(value);
      }
      return lookup("signals", spec);
    }
    if (url.pathname === "/api/jobs") {
      if (data !== undefined) return dispatch(data);
      return list(Number(url.searchParams.get("offset") || 0), Number(url.searchParams.get("limit") || 25));
    }
    const [, api, jobs, id, action] = url.pathname.split("/");
    if (api !== "api" || jobs !== "jobs" || !validId(id)) throw new Error("Invalid job address.");
    if (!action) return detail(id);
    if (action === "rows") {
      if (!cachedRows || cachedRows.id !== id) {
        cachedRows = {id, rows: await (await archive(`jobs/${id}/rows.json`)).json()};
      }
      const offset = Number(url.searchParams.get("offset") || 0), limit = Number(url.searchParams.get("limit") || 25);
      return {total: cachedRows.rows.length, rows: cachedRows.rows.slice(offset, offset + limit)};
    }
    if (action === "rerun") {
      const old = await detail(id);
      const selection = old.start_date ? {start_date: old.start_date, end_date: old.end_date} : {target: old.target};
      return dispatch({...selection, filters: old.filters});
    }
    if (action === "export" && numericId(id)) {
      const old = await detail(id);
      await github(`actions/runs/${id}/rerun-failed-jobs`, {method: "POST"});
      pending.set(id, {...old, status: "export_queued"});
      return {id};
    }
    throw new Error("This operation is unavailable for this job.");
  }
  async function download(id, channel) {
    if (!validId(id) || !config.sources.some(s => s.id === channel)) throw new Error("Invalid raw file.");
    const blob = await (await archive(`jobs/${id}/raw/${channel}.txt`)).blob();
    const href = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = href; link.download = `${channel}.txt`;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10_000);
  }
  return {initialize, request, disconnect, download, candles, cancelCandles, latestSignals, signalChart};
})();
