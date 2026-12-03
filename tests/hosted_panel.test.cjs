const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../news_panel/static/hosted.js"), "utf8");
const config = {repository: "owner/panel", sources: [{id: "tree"}]};
const json = (body, status = 200) => Response.json(body, {status});

function panel(mock) {
  const context = {
    window: {}, URL, location: {origin: "https://owner.github.io"},
    fetch: async (url, options) => {
      if (url === "./wirelog.json") return json(config);
      const parsed = new URL(url);
      assert.equal(parsed.origin, "https://api.github.com");
      assert.ok(parsed.pathname.startsWith("/repos/owner/panel/"));
      if (parsed.pathname.includes("/contents/")) assert.equal(parsed.search, "?ref=archive");
      assert.equal(options.redirect, "error");
      if (options.headers.Authorization) assert.equal(options.headers.Authorization, "Bearer test-value");
      else assert.equal(options.method, "GET");
      if (url.endsWith("/actions/workflows/collect.yml")) return json({});
      return mock(url, options);
    },
  };
  vm.runInNewContext(source, context);
  return context.window.wirelogHosted;
}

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
  await assert.rejects(app.request("/api/jobs", spec), /Connect GitHub/);
  await app.connect("test-value");
  assert.equal((await app.request("/api/jobs", spec)).id, "123");
  const queued = await app.request("/api/jobs/123");
  assert.equal(queued.start_date, spec.start_date);
  assert.equal(queued.status, "queued");
  app.disconnect();
  assert.equal((await app.request("/api/jobs/123")).status, "queued");
  await assert.rejects(app.request("/api/jobs", spec), /Connect GitHub/);
});

test("reads migrated history, failures and paginated rows without a GitHub token", async () => {
  const old = {id: "1".repeat(32), created: 1, filters: {}, status: "completed"};
  const newer = {id: "234", created: 2, filters: {}, status: "fetching"};
  let rowRequests = 0;
  const app = panel((url, options) => {
    assert.equal(options.headers.Authorization, undefined);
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
  await app.initialize(); await app.connect("test-value");
  assert.equal((await app.request("/api/jobs/234/export", {})).id, "234");
  const job = await app.request("/api/jobs/234");
  assert.equal(job.sheet_id, saved.sheet_id);
  assert.equal(job.status, "exporting");
  assert.ok(paths.every(url => !url.includes("/dispatches")));
});
