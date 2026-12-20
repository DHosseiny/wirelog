const test = require("node:test");
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const {join} = require("node:path");
const vm = require("node:vm");

const script = readFileSync(join(__dirname, "../news_panel/static/app.js"), "utf8");
const headers = ["Post text", "Post timestamp", "Post source channel", "Post link", "Post source link",
  "isImportant", "Post ID", "Original publisher", "Asset tickers"];

async function jobTable(rows, hosted) {
  const fields = {};
  const document = {
    querySelector: () => ({}), querySelectorAll: () => [], addEventListener() {},
    getElementById: id => fields[id] ??= {classList: {toggle() {}}, parentElement: {}},
    body: {classList: {toggle() {}}},
  };
  const config = {date_range: true, google: {}, sources: [], headers};
  const request = async path => {
    if (path === "/api/config") return config;
    if (path === "/static/odaily-filters.json") return null;
    if (path === "/api/jobs/123") return {id: "123", created: 1, filters: {}, ready: true, status: "completed"};
    assert.equal(path, "/api/jobs/123/rows?offset=0&limit=25");
    return {rows, total: rows.length};
  };
  const window = {addEventListener() {}};
  if (hosted) window.wirelogHosted = {initialize: async () => config, cancelCandles() {}, request};
  await vm.runInNewContext(script, {document, window, location: {hash: "#job/123"}, URL, URLSearchParams,
    fetch: async path => Response.json(await request(path)), clearTimeout, setTimeout: () => 0});
  const html = fields.results.innerHTML;
  assert.match(html, /<th>Post timestamp \(UTC\+03:30\)<\/th><th>Time interval<\/th><th>Post source channel<\/th>/);
  assert.equal((html.match(/<th>/g) || []).length, 10);
  const body = html.match(/<tbody>(.*?)<\/tbody>/s)[1];
  return [...body.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, row]) =>
    [...row.matchAll(/<td>(.*?)<\/td>/gs)].map(match => match[1]));
}

const row = (post, link) => ["Story", post, "Tree News", "https://tree.news/news/story-42", link, false, "42", "News", "BTC"];
const intervals = cells => cells.map(c => c[2].replace(/<[^>]+>/g, ""));

for (const hosted of [false, true]) {
  test(`${hosted ? "hosted" : "local"} shows why a repost was kept without altering the message`, async () => {
    const story = row("2026-12-03T10:28:13.180Z", "https://www.odaily.news/en/newsflash/123");
    const cells = await jobTable([story, [...story, null, null, "Repost kept because <original> is missing."]], hosted);
    assert.doesNotMatch(cells[0][0], /repost-note/);
    assert.match(cells[1][0], /repost-note.*Repost kept because &lt;original&gt; is missing\./);
    assert.ok(cells[1][0].endsWith(cells[0][0]));
    assert.deepEqual(cells[1].slice(1), cells[0].slice(1));
  });

  test(`${hosted ? "hosted" : "local"} job history preserves milliseconds and switches to minutes at 60 seconds`, async () => {
    const source = Date.parse("2026-12-03T10:28:13.180Z");
    const rows = [0, 494, 59999, 60000, 125000, 3600001, -2000].map(delta =>
      [...row(new Date(source + delta).toISOString(), "https://example.org/article"), source]);
    const cells = await jobTable(rows, hosted);
    assert.deepEqual(intervals(cells), ["0s", "0.494s", "59.999s", "1m 0s", "2m 5s", "60m 0.001s", "2s"]);
    assert.equal(cells[0].length, 10);
    assert.match(cells[0][2], /Source published 2026-12-03T13:58:13.180\+03:30/);
    assert.match(cells[0][4], /href="https:\/\/tree.news\/news\/story-42"/);
    assert.match(cells[0][5], /href="https:\/\/example.org\/article"/);
    assert.deepEqual(cells[0].slice(6), ["false", "42", "News", "BTC"]);
  });
}

test("archived posts use only recognized source link formats and absolute timestamps", async () => {
  const post = "2026-12-03T13:58:13.674+03:30";
  const x = "https://x.com/TheBlockCo/status/2128436132937601061?s=46#";
  const cells = await jobTable([
    row(post, x), [...row(post, x), 0],
    row(post, "https://mobile.twitter.com/i/web/status/2128436132937601061"),
    row("2026-12-03T03:01:07.666Z", "https://discord.com/channels/838986635756044328/968900833108455464/1577882084876357645"),
    row("2026-12-03T00:20:15.008Z", "https://truthsocial.com/@user/117719512711697655"),
    row(1796288410120, "https://tree.news/preview_article?id=1796288408870"),
    row(post, ""), row(post, "not a URL"), row(post, x.replace("x.com", "x.com.example.org")),
    row(post, "https://x.com/user/status/123"), row("invalid", x), [...row(post, ""), 1e30],
  ], true);
  assert.deepEqual(intervals(cells), ["0.494s", "0.494s", "0.494s", "1m 3s", "2s", "1.25s", "—", "—", "—", "—", "—", "—"]);
});
