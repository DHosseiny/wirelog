"use strict";

// Only the Pages build loads this adapter. Credentials live in this tab's memory.
window.wirelogHosted = (() => {
  let config, cachedRows;
  const lookups = new Map();
  const lookupTypes = {
    candles: {name: "candle", field: "candles", result: "a chart", timeout: 600_000},
    signals: {name: "signals", field: "rows", result: "a signals table", timeout: 18_300_000},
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
  async function github(path, {method = "GET", data, raw = false, signal, etag} = {}) {
    const headers = {
      Accept: raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2026-03-10",
      Authorization: `Bearer ${credential()}`,
    };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    if (etag) headers["If-None-Match"] = etag;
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
    if (etag && response.status === 304) return null;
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
  async function archive(path, allowMissing = false, signal, etag) {
    try {
      return await github(`contents/${path}?ref=archive`, {raw: true, signal, etag});
    } catch (error) {
      if (allowMissing && error.status === 404) return null;
      throw error;
    }
  }
  // Completed lookups and price files are in the public archive. Use GitHub's
  // file host for these bulk reads, keeping the token on the API origin only.
  // The API is authoritative if a file hasn't propagated yet or the file host
  // is unavailable. Progress checkpoints still go directly to the API.
  async function signalFile(path, signal, optional = false) {
    signal.throwIfAborted();
    credential();
    const binary = path.endsWith(".gz");
    const url = `https://raw.githubusercontent.com/${config.repository}/archive/${path}`;
    const controller = new AbortController();
    const transfer = AbortSignal.any([signal, controller.signal]);
    let timer;
    function watch() {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), 15000);
    }
    try {
      watch();
      const response = await waitFor(fetch(url, {
        signal: transfer, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer",
        cache: binary ? "default" : "no-store",
      }), transfer);
      if (response.ok) {
        // A full-day history can take longer than a short attempt even while
        // bytes keep arriving. Only abandon a stalled stream or the hard cap.
        const file = new Response(response.body.pipeThrough(new TransformStream({
          transform(chunk, output) { watch(); output.enqueue(chunk); },
        }), {signal: transfer}));
        const data = await waitFor(binary ? file.arrayBuffer() : file.json(), transfer);
        credential();
        if (binary || !(data?.encours || data?.incomplete)) return data;
      }
    } catch {
      signal.throwIfAborted();
    } finally {
      clearTimeout(timer);
    }
    credential();
    // Bound a stalled API fallback separately from the entire base-run chain.
    const read = path.startsWith("signals/") ? downloadSignal(30000, signal) : signal;
    try {
      return await waitFor(archive(path, optional, read).then(file =>
        binary ? file?.arrayBuffer() : file?.json()), read);
    } catch (error) {
      if (error?.name !== "TimeoutError" || !path.startsWith("signals/")) throw error;
      throw new Error("The saved signals table took too long to download. Retry to reopen the completed lookup.");
    }
  }
  function disconnect() {
    for (const controller of lookups.values()) controller.abort();
    downloads?.abort();
    downloads = null;
    loadingPacks.clear();
    packs.clear();
    chartPacks.clear();
    requestedKeys = null;
    sharedDigests = null;
    stagedPackKeys = null;
    packIndex = null;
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
  function nextPoll(signal, delay = 5000) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const timer = setTimeout(() => { signal.removeEventListener("abort", cancel); resolve(); }, delay);
      function cancel() { clearTimeout(timer); reject(signal.reason); }
      signal.addEventListener("abort", cancel, {once: true});
    });
  }
  // A reload or a second tab should rejoin the same work instead of starting
  // another full-day collection. Only the exact request and run ID are saved.
  function runningSignals(spec) {
    const key = "wirelog.runningSignals." + config.repository;
    const query = JSON.stringify(spec);
    function read() {
      try {
        const saved = JSON.parse(localStorage.getItem(key));
        if (saved?.query === query && numericId(saved.id) &&
            Date.now() - saved.started < lookupTypes.signals.timeout) return saved.id;
      } catch { /* Optional storage. */ }
    }
    return {
      read,
      save(id) {
        try { localStorage.setItem(key, JSON.stringify({query, id, started: Date.now()})); } catch {}
      },
      finish(id) {
        try { if (read() === id) localStorage.removeItem(key); } catch {}
      },
    };
  }
  async function lookup(kind, spec, callerSignal, onProgress) {
    lookups.get(kind)?.abort();
    const controller = new AbortController();
    lookups.set(kind, controller);
    const type = lookupTypes[kind];
    const signal = callerSignal ? AbortSignal.any([controller.signal, callerSignal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(new Error(`Timed out waiting for the GitHub ${type.name} lookup.`)), type.timeout);
    try {
      signal.throwIfAborted();
      const active = kind === "signals" && runningSignals(spec);
      const existing = active && active.read();
      const id = existing || await dispatchRun(`actions/workflows/${kind}.yml`, spec, `GitHub accepted the ${type.name} lookup but returned no run ID.`, signal);
      if (active && !existing) active.save(id);
      let nextProgress = 0, lastDone = -1, polls = 0, progressTag;
      // GitHub can briefly return 404 for the status of an accepted run.
      let consecutiveMisses = 0;
      for (;;) {
        let run;
        try {
          run = await (await github(`actions/runs/${id}`, {signal})).json();
        } catch (error) {
          if (error.status !== 404 || consecutiveMisses >= 6) {
            if (active && error.status === 404) active.finish(id);
            throw error;
          }
          consecutiveMisses++;
          await nextPoll(signal);
          continue;
        }
        consecutiveMisses = 0;
        if (run.status === "completed") {
          // A finished workflow can be reopened if its result download stalls.
          const path = `${kind}/${id}.json`;
          const result = active ? await signalFile(path, downloadSignal(90000, signal), true)
            : await archiveJson(path, signal, true);
          if (active) active.finish(id);
          if (typeof result?.error === "string") throw new Error(result.error);
          if (run.conclusion !== "success") throw new Error(`The GitHub ${type.name} lookup ended with ${run.conclusion || "a failure"}.`);
          if (!Array.isArray(result?.[type.field])) throw new Error(`The ${type.name} lookup finished without ${type.result} in the archive.`);
          return kind === "signals" ? {...registerPacks(result), runId: id} : result;
        }
        if (active && typeof onProgress === "function" && Date.now() >= nextProgress) {
          nextProgress = Date.now() + 45000;
          // A checkpoint is optional. Its absence must never stop the final lookup.
          try {
            const read = downloadSignal(12000, signal);
            const file = await waitFor(archive(`signal-progress/${id}.json`, true, read, progressTag), read);
            const preview = file && await waitFor(file.json(), read);
            const progress = preview?.lbank_progress;
            signal.throwIfAborted();
            if (progress?.done > lastDone && progress.done < progress.total && Array.isArray(preview.rows)) {
              onProgress(registerPacks(preview));
              lastDone = progress.done;
              progressTag = file.headers.get("ETag");
            }
          } catch {
            signal.throwIfAborted();
          }
        }
        await nextPoll(signal, active && ++polls > 12 ? 15000 : 5000);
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
  const chartPacks = new Map(), packs = new Map(), loadingPacks = new Map();
  let packIndex, stagedPackKeys, downloads, requestedKeys, sharedDigests;
  function downloadSignal(ms, parent) {
    parent ??= (downloads ??= new AbortController()).signal;
    return AbortSignal.any([parent, AbortSignal.timeout(ms)]);
  }
  // Aborting a row must release its queue slot even while another row still
  // needs the download, or a response stream hasn't finished decoding.
  async function waitFor(request, signal) {
    let cancel;
    const stopped = new Promise((_, reject) => {
      cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, {once: true});
    });
    try { return await Promise.race([stopped, request]); }
    finally { signal.removeEventListener("abort", cancel); }
  }
  function archiveJson(path, signal, optional = false) {
    return waitFor(archive(path, optional, signal).then(file => file?.json()), signal);
  }
  function prepareChartPacks(rows) {
    // A table restored from its last query can open before latestSignals(),
    // which skips reading the result file when the run ID hasn't changed.
    // Stage missing references without fetching anything. A table restored
    // entirely from the browser's price cache will never need this index.
    if (typeof DecompressionStream === "undefined") return;
    const keys = rows.flatMap(row => [row.chart_key || row.published_chart_key, row.lbank_chart_key]);
    requestedKeys = new Set(keys.filter(Boolean));
    sharedDigests = null;
    if (packIndex) return;
    const missing = keys.filter(key => key && !chartPacks.has(key));
    stagedPackKeys = missing.length >= 16 ? new Set(missing) : null;
  }
  function loadPackIndex() {
    stagedPackKeys = null;
    const request = archiveJson("signal-packs/index.json", downloadSignal(8000), true)
      .then(index => {
        if (packIndex !== request) return;
        if (!index || typeof index !== "object" || Array.isArray(index)) {
          packIndex = null;
          return;
        }
        for (const [key, digest] of Object.entries(index)) {
          if (typeof digest === "string" && /^[a-f0-9]{64}$/.test(digest) && !chartPacks.has(key)) {
            chartPacks.set(key, digest);
          }
        }
        sharedDigests = null;
      }).catch(() => {
        // Use the canonical files now and retry the index on the next table.
        if (packIndex === request) packIndex = null;
      });
    packIndex = request;
  }
  function registerPacks(result) {
    sharedDigests = null;
    for (const [digest, keys] of Object.entries(result.chart_packs || {})) {
      if (!/^[a-f0-9]{64}$/.test(digest) || !Array.isArray(keys) || keys.length < 2) continue;
      for (const key of keys) chartPacks.set(key, digest);
    }
    return result;
  }
  // Filtered tables can need just one ticker in a large, unrelated group.
  // Count each price file once, including when multiple posts share a chart.
  function canShare(digest) {
    if (!requestedKeys || packs.has(digest) || loadingPacks.has(digest)) return true;
    if (!sharedDigests) {
      sharedDigests = new Set();
      const seen = new Set();
      for (const key of requestedKeys) {
        const group = chartPacks.get(key);
        if (!group) continue;
        if (seen.has(group)) sharedDigests.add(group);
        seen.add(group);
      }
    }
    return sharedDigests.has(digest);
  }
  async function unpack(digest, signal) {
    // Distinguish an interrupted transfer from a corrupt immutable file.
    const bytes = await signalFile(`signal-packs/${digest}.gz`, signal, true);
    if (!bytes) return null;
    signal.throwIfAborted();
    try {
      const stream = new Response(bytes).body.pipeThrough(new DecompressionStream("gzip"), {signal});
      return await new Response(stream).json();
    } catch {
      signal.throwIfAborted();
      return null;
    }
  }
  function sharedPack(digest) {
    if (loadingPacks.has(digest)) return loadingPacks.get(digest);
    // Reserve time for a canonical file within the caller's 90s attempt.
    const signal = downloadSignal(60000);
    const request = waitFor(unpack(digest, signal), signal).then(docs => {
      if (loadingPacks.get(digest) !== request) return;
      if (docs) {
        packs.set(digest, docs);
        if (packs.size > 5) packs.delete(packs.keys().next().value);
      } else {
        // A missing or corrupt pack should cost one failed request per group.
        for (const [member, group] of chartPacks) if (group === digest) chartPacks.delete(member);
      }
      return docs;
    }).finally(() => {
      if (loadingPacks.get(digest) === request) loadingPacks.delete(digest);
    });
    loadingPacks.set(digest, request);
    return request;
  }
  async function signalChart(key, signal = downloadSignal(90000)) {
    if (typeof key !== "string" || !/^[a-z0-9-]{1,120}$/.test(key)) throw new Error("Invalid signal chart key.");
    signal.throwIfAborted();
    credential();
    if (!chartPacks.has(key) && stagedPackKeys?.has(key)) loadPackIndex();
    if (!chartPacks.has(key) && packIndex) {
      await waitFor(packIndex, signal);
      signal.throwIfAborted();
      credential();
    }
    const digest = chartPacks.get(key);
    if (digest && typeof DecompressionStream !== "undefined" && canShare(digest)) {
      let docs = packs.get(digest);
      try {
        docs ??= await waitFor(sharedPack(digest), signal);
      } catch (error) {
        signal.throwIfAborted();
        if ([401, 403, 429].includes(error?.status)) throw error;
        // A failed transfer can be retried by the next reader of this pack.
      }
      if (docs) {
        signal.throwIfAborted();
        credential();
        const doc = docs[key];
        if (doc?.mk?.q > 0 && !doc.encours && !doc.incomplete) return structuredClone(doc);
        if (chartPacks.get(key) === digest) chartPacks.delete(key);
      }
    }
    return signalFile(`signal-charts/${key}.json`, signal);
  }
  async function latestSignals(currentRunId, cachedBase) {
    const signal = downloadSignal(120000);
    let tree;
    try {
      const read = downloadSignal(30000, signal);
      const response = await waitFor(github("git/trees/archive:signals", {signal: read}), read);
      tree = (await waitFor(response.json(), read)).tree;
    } catch (error) {
      if (error.status === 404) return null;
      throw error;
    }
    // Archive filenames are workflow run IDs. Some runs saved a feed error instead of rows.
    const files = tree.filter(entry => entry.type === "blob" && /^[1-9]\d*\.json$/.test(entry.path))
      .sort((a, b) => b.path.length - a.path.length || b.path.localeCompare(a.path));
    for (const {path} of files) {
      const runId = path.slice(0, -5);
      if (runId === currentRunId) return null;
      const result = await signalFile(`signals/${path}`, signal, true);
      if (!Array.isArray(result?.rows)) continue;
      registerPacks(result);
      if (!result.query?.base_run) return {...result, runId};
      // Reassemble additions from both ends of the cached history.
      const pages = [result.rows];
      let query = result.query, count = query.count;
      const seen = new Set([runId]);
      while (query.base_run) {
        const base = query.base_run;
        if (!numericId(base) || seen.has(base)) break;
        seen.add(base);
        const rows = result.query.cached_count && query.cached_count && cachedBase?.(query);
        if (Array.isArray(rows)) return {...result, rows: pages.concat([rows]).reverse().flat(), runId};
        const page = await signalFile(`signals/${base}.json`, signal, true);
        if (!Array.isArray(page?.rows) || !page.query ||
            (page.query.include_missing_charts ?? true) !== (query.include_missing_charts ?? true) ||
            ["schema", "exchange", "market", "action", "ticker_count", "ticker_limit"].some(key => page.query[key] !== query[key])) break;
        pages.push(page.rows);
        registerPacks(page);
        if (!result.query.cached_count) count += page.rows.length;
        query = page.query;
      }
      if (!query.base_run) return {...result, rows: pages.reverse().flat(), query: {...result.query, count}, runId};
    }
    return null;
  }
  async function request(path, data, schema, onProgress) {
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
      const retry = url.searchParams.get("lbank_retry");
      if (retry !== null) {
        if (!["only", "refresh"].includes(retry) || !spec.base_run || !spec.cached_count || !spec.lbank_through_ms || !schema) {
          throw new Error("Invalid LBank retry request.");
        }
        spec.lbank_retry = retry;
      }
      return lookup("signals", spec, undefined, onProgress);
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
  return {initialize, request, disconnect, download, candles, cancelCandles, latestSignals, signalChart, prepareChartPacks,
    chartScope: () => config?.repository};
})();
