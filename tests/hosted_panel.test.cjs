const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../news_panel/static/hosted.js"), "utf8");
const config = {repository: "owner/panel", sources: [{id: "tree"}], signal_exchanges: ["Coinbase", "Upbit"]};
const json = (body, status = 200) => Response.json(body, {status});

function panel(mock, signedIn = true) {
  let token = signedIn ? "test-value" : "";
  const context = {
    window: {wirelogAccess: {credential: () => token, disconnect: () => { token = ""; }}},
    URL, AbortController, setTimeout, clearTimeout, location: {origin: "https://owner.github.io"},
    fetch: async (url, options) => {
      assert.equal(token, "test-value", "A locked adapter must not fetch public or authenticated resources");
      if (url === "./wirelog.json") return json(config);
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://api.github.com");
      assert.ok(parsed.pathname.startsWith("/repos/owner/panel/"));
      if (parsed.pathname.includes("/contents/")) assert.equal(parsed.search, "?ref=archive");
      assert.equal(options.redirect, "error");
      if (options.headers.Authorization) assert.equal(options.headers.Authorization, "Bearer test-value");
      else assert.equal(options.method, "GET");
      return mock(url, options);
    },
  };
  vm.runInNewContext(source, context);
  return context.window.wirelogHosted;
}

test("the locked adapter rejects both reads and writes before a fetch", async () => {
  const app = panel(() => assert.fail("Gate should have rejected the operation"), false);
  await assert.rejects(app.initialize(), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/jobs"), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/jobs", {target: 10}), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/signals?count=1"), /Sign in with GitHub/);
  await assert.rejects(app.latestSignals(), /Sign in with GitHub/);
  await assert.rejects(app.signalChart("listing-3599"), /Sign in with GitHub/);
});

test("dispatches the Coinbase market filter and reads its separate chart from the archive", async () => {
  const {signal} = new AbortController();
  const spec = {count: 1, exchange: "Coinbase", market: "Roadmap", action: "Listing", ticker_count: "single", schema: "v4"};
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      assert.deepEqual(JSON.parse(JSON.parse(options.body).inputs.request), spec);
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    if (url.includes("contents/signals/123.json")) return json({rows: [{chart_key: "listing-3599"}]});
    assert.ok(url.includes("contents/signal-charts/listing-3599.json"));
    assert.equal(options.signal, signal);
    assert.equal(options.headers.Accept, "application/vnd.github.raw+json");
    return json({venueLabel: "LBank Spot"});
  });
  await app.initialize();
  await assert.rejects(app.request("/api/signals?exchange=Upbit&market=Roadmap"), /supported Coinbase market/);
  await assert.rejects(app.request("/api/signals?exchange=Coinbase&market=Spot"), /supported Coinbase market/);
  const result = await app.request("/api/signals?count=1&exchange=Coinbase&market=Roadmap&action=Listing&ticker_count=single",
    undefined, "v4");
  assert.deepEqual(await app.signalChart(result.rows[0].chart_key, signal), {venueLabel: "LBank Spot"});
  for (const key of ["", "../index", "abc?ref=main", "a".repeat(121), null]) {
    await assert.rejects(app.signalChart(key, signal), /Invalid signal chart key/);
  }
});

test("hosted lookups validate and forward independent Coin Listing cursors", async () => {
  const requests = [];
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      requests.push(JSON.parse(JSON.parse(options.body).inputs.request));
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    return json({rows: []});
  });
  await app.initialize();
  await assert.rejects(app.request("/api/signals?before_coin_listing=0"), /history cursor/);
  await assert.rejects(app.request("/api/signals?after_coin_listing=1.5"), /history cursor/);
  for (const bad of ["0", "1.5", "172800001", "-1", "NaN"]) {
    await assert.rejects(app.request("/api/signals?lbank_through_ms=" + bad), /LBank history duration/);
  }
  await app.request("/api/signals?count=193&lbank_through_ms=86400500");
  assert.deepEqual(requests.shift(), {count: 193, lbank_through_ms: 86400500});
  await app.request("/api/signals?count=3&before_listing=42&before_coin_listing=12380&after_coin_listing=12393");
  assert.deepEqual(requests, [{count: 3, before_listing: 42, before_coin_listing: 12380, after_coin_listing: 12393}]);
});

test("hosted ticker positions are validated and sent with each lookup", async () => {
  const limits = [];
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      limits.push(JSON.parse(JSON.parse(options.body).inputs.request).ticker_limit);
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    return json({rows: []});
  });
  await app.initialize();
  for (const invalid of ["0", "1.5", "-1", "unknown", "1,2,3"]) {
    await assert.rejects(app.request(`/api/signals?ticker_limit=${invalid}`), /ticker position/);
  }
  for (const limit of ["2", "first_two", "all"]) await app.request(`/api/signals?ticker_limit=${limit}`);
  assert.deepEqual(limits, [2, "first_two", "all"]);
});

test("hosted lookups generate missing charts by default and forward an explicit opt-out", async () => {
  const requests = [];
  const app = panel((url, options) => {
    if (url.endsWith("signals.yml/dispatches")) {
      requests.push(JSON.parse(JSON.parse(options.body).inputs.request));
      return json({workflow_run_id: 123});
    }
    if (url.endsWith("actions/runs/123")) return json({status: "completed", conclusion: "success"});
    return json({rows: []});
  });
  await app.initialize();
  const path = "/api/signals?exchange=Upbit";
  await assert.rejects(app.request(path + "&include_missing_charts=invalid"), /CryptoListing\.ws/);
  await app.request(path);
  await app.request(path + "&include_missing_charts=true");
  await app.request(path + "&include_missing_charts=false");
  const spec = {count: 20, exchange: "Upbit"};
  assert.deepEqual(requests, [spec, spec, {...spec, include_missing_charts: false}]);
});

for (const filter of [{market: "Roadmap"}, {ticker_limit: 2}, {include_missing_charts: false}]) {
  test(`keeps ${Object.keys(filter)[0]} history separate when restoring a cached run`, async () => {
    const app = panel(url => {
      const query = {count: 2, exchange: "Coinbase", schema: "v4"};
      if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "11.json"}]});
      if (url.includes("11.json")) return json({rows: [3], query: {...query, ...filter, base_run: "10"}});
      return json({rows: [4], query});
    });
    await app.initialize();
    assert.equal(await app.latestSignals(), null);
  });
}

test("reads the newest archived signals table by run ID and skips saved failures", async () => {
  const reads = [];
  const app = panel((url, options) => {
    assert.equal(options.method, "GET");
    const path = new URL(url).pathname.split("/panel/")[1];
    if (path === "git/trees/archive:signals") {
      return json({tree: ["9.json", "11.json", "10.json", "README.md"].map(path => ({type: "blob", path}))});
    }
    reads.push(path);
    if (path === "contents/signals/11.json") return json({error: "Feed unavailable"});
    assert.equal(path, "contents/signals/10.json");
    return json({rows: []});
  });
  await app.initialize();
  const saved = await app.latestSignals();
  assert.deepEqual(saved.rows, []);
  assert.equal(saved.runId, "10");
  assert.equal(await app.latestSignals(saved.runId), null);
  assert.deepEqual(reads, ["contents/signals/11.json", "contents/signals/10.json", "contents/signals/11.json"]);
});

test("reopens the full table when the latest hosted run only collected older rows", async () => {
  const app = panel(url => {
    const query = {exchange: "Upbit", schema: "v3"};
    if (url.includes("git/trees/")) return json({tree: [{type: "blob", path: "11.json"}]});
    if (url.includes("11.json")) return json({rows: [3], query: {...query, count: 2, base_run: "10"}});
    if (url.includes("10.json")) return json({rows: [4], query: {...query, count: 1, base_run: "9"}});
    return json({rows: [6, 5], query: {...query, count: 2}});
  });
  await app.initialize();
  const saved = await app.latestSignals();
  assert.deepEqual(Array.from(saved.rows), [6, 5, 4, 3]);
  assert.equal(saved.query.count, 5);
});

test("a missing signals archive opens as an empty history", async () => {
  const app = panel(() => json({}, 404));
  await app.initialize();
  assert.equal(await app.latestSignals(), null);
});

test("authenticated dispatch uses the actual run ID and preserves the date-range selection", async () => {
  const spec = {start_date: "2026-11-27", end_date: "2026-11-29", filters: {tree: ["crypto"]}};
  const app = panel((url, options) => {
    if (url.endsWith("/dispatches")) {
      assert.deepEqual(JSON.parse(options.body), {ref: "main", inputs: {request: JSON.stringify(spec)}});
      return json({workflow_run_id: 123});
    }
    if (url.includes("/contents/")) return json({}, 404);
    if (url.endsWith("/actions/runs/123")) return json({id: 123, status: "queued"});
    throw new Error(url);
  });
  await app.initialize();
  assert.equal((await app.request("/api/jobs", spec)).id, "123");
  const queued = await app.request("/api/jobs/123");
  assert.equal(queued.start_date, spec.start_date);
  assert.equal(queued.status, "queued");
  app.disconnect();
  await assert.rejects(app.request("/api/jobs/123"), /Sign in with GitHub/);
  await assert.rejects(app.request("/api/jobs", spec), /Sign in with GitHub/);
});

test("a connected collaborator can read migrated history, failures and paginated rows", async () => {
  const old = {id: "1".repeat(32), created: 1, filters: {}, status: "completed"};
  const newer = {id: "234", created: 2, filters: {}, status: "fetching"};
  let rowRequests = 0;
  const app = panel((url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-value");
    if (url.includes("/contents/index.json")) return json([old, newer]);
    if (url.includes(`/contents/jobs/${old.id}/job.json`)) return json(old);
    if (url.includes("/collect.yml/runs")) return json({workflow_runs: [{id: 234, status: "completed", conclusion: "timed_out"}]});
    if (url.includes("/rows.json")) {
      rowRequests++;
      assert.equal(options.headers.Accept, "application/vnd.github.raw+json");
      return json([["first"], ["second"]]);
    }
    throw new Error(url);
  });
  await app.initialize();
  assert.equal((await app.request(`/api/jobs/${old.id}`)).id, old.id);
  const history = await app.request("/api/jobs?limit=1&offset=0");
  assert.equal(history.total, 2);
  assert.equal(history.jobs[0].status, "failed");
  assert.match(history.jobs[0].reason, /timed_out/);
  for (const [offset, expected] of ["first", "second"].entries()) {
    const result = await app.request(`/api/jobs/${old.id}/rows?limit=1&offset=${offset}`);
    assert.equal(result.rows[0][0], expected);
  }
  assert.equal(rowRequests, 1);
  app.disconnect();
  await assert.rejects(app.request(`/api/jobs/${old.id}/rows?limit=1`), /Sign in with GitHub/);
});

test("a metadata-only collaborator can retry a denied public read without credentials", async () => {
  const job = {id: "a".repeat(32), status: "completed"};
  const attempts = [];
  const app = panel((url, options) => {
    assert.ok(url.includes(`/contents/jobs/${job.id}/job.json`));
    attempts.push(options.headers.Authorization);
    return options.headers.Authorization ? json({message: "Insufficient permission"}, 403) : json(job);
  });
  await app.initialize();
  assert.equal((await app.request(`/api/jobs/${job.id}`)).id, job.id);
  assert.deepEqual(attempts, ["Bearer test-value", undefined]);
  app.disconnect();
  await assert.rejects(app.request(`/api/jobs/${job.id}`), /Sign in with GitHub/);
  assert.equal(attempts.length, 2);
});

test("a denied workflow dispatch is never retried without credentials", async () => {
  let calls = 0;
  const app = panel((url, options) => {
    assert.ok(url.endsWith("/dispatches"));
    assert.equal(options.method, "POST");
    assert.equal(options.headers.Authorization, "Bearer test-value");
    calls++;
    return json({message: "Insufficient permission"}, 403);
  });
  await app.initialize();
  await assert.rejects(app.request("/api/jobs", {target: 1}), /GitHub returned 403.*Actions write permission/);
  assert.equal(calls, 1);
});

test("an expired GitHub credential relocks the site and subsequent reads are rejected", async () => {
  let calls = 0;
  const app = panel((_url, options) => {
    assert.equal(options.headers.Authorization, "Bearer test-value");
    calls++;
    return json({message: "Bad credentials"}, 401);
  });
  await app.initialize();
  const detail = `/api/jobs/${"b".repeat(32)}`;
  await assert.rejects(app.request(detail), /session expired/);
  await assert.rejects(app.request(detail), /Sign in with GitHub/);
  await assert.rejects(app.initialize(), /Sign in with GitHub/);
  assert.equal(calls, 1);
});

test("export retry reruns the same workflow and preserves its archived job", async () => {
  const saved = {id: "234", created: 1, filters: {tree: ["crypto"]}, status: "failed", ready: 1, sheet_id: "original-sheet"};
  const paths = [];
  const app = panel((url, options) => {
    paths.push(url);
    if (url.includes("/contents/jobs/234/job.json")) return json(saved);
    if (url.endsWith("/actions/runs/234/rerun-failed-jobs")) {
      assert.equal(options.method, "POST");
      return new Response(null, {status: 201});
    }
    if (url.endsWith("/actions/runs/234")) return json({id: 234, status: "queued"});
    throw new Error(url);
  });
  await app.initialize();
  assert.equal((await app.request("/api/jobs/234/export", {})).id, "234");
  const job = await app.request("/api/jobs/234");
  assert.equal(job.sheet_id, saved.sheet_id);
  assert.equal(job.status, "exporting");
  assert.ok(paths.every(url => !url.includes("/dispatches")));
});
