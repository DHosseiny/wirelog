const test = require("node:test");
const assert = require("node:assert/strict");

const settings = {repository: "example/wirelog", runId: "123", token: "test-token"};
const file = "https://api.github.com/repos/example/wirelog/contents/candles/123.json";
const content = Buffer.from('{"coin":"BTC"}');

test("publishes a new chart at the archive branch root in the workflow repository", async () => {
  const {publish} = await import("../candle-viewer/publish-candles.mjs");
  const calls = [];
  await publish(content, settings, async (url, options) => {
    calls.push(url);
    assert.equal(options.headers.Authorization, "Bearer test-token");
    if (!options.method) return new Response(null, {status: 404});
    assert.equal(options.method, "PUT");
    assert.deepEqual(JSON.parse(options.body), {
      message: "Save Wirelog chart 123", branch: "archive", content: content.toString("base64"),
    });
    return new Response(null, {status: 201});
  });
  assert.deepEqual(calls, [file + "?ref=archive", file]);
});

test("retries a conflicting chart update with the current archive blob", async () => {
  const {publish} = await import("../candle-viewer/publish-candles.mjs");
  const revisions = [];
  await publish(content, settings, async (url, options) => {
    if (!options.method) {
      assert.equal(url, file + "?ref=archive");
      return Response.json({sha: revisions.length ? "changed" : "original"});
    }
    assert.equal(url, file);
    const body = JSON.parse(options.body);
    assert.equal(body.branch, "archive");
    revisions.push(body.sha);
    return new Response(null, {status: revisions.length === 1 ? 409 : 200});
  });
  assert.deepEqual(revisions, ["original", "changed"]);
});

test("writes signals to their own archive and rejects unexpected collection names", async () => {
  const {publish} = await import("../candle-viewer/publish-candles.mjs");
  const request = {...settings, collection: "signals"};
  const content = Buffer.from('{"rows":[]}');
  await publish(content, request, async (url, options) => {
    assert.equal(url, file.replace("/candles/", "/signals/") + (options.method ? "" : "?ref=archive"));
    if (!options.method) return new Response(null, {status: 404});
    assert.deepEqual(JSON.parse(options.body), {
      message: "Save Wirelog signals 123", branch: "archive", content: content.toString("base64"),
    });
    return new Response(null, {status: 201});
  });
  await assert.rejects(publish(content, {...request, collection: "jobs"}, assert.fail), /Invalid lookup archive/);
});
