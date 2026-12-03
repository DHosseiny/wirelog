import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export async function publish(content, { owner, runId, token }, fetcher = fetch) {
  if (!/^[\w-]+$/.test(owner ?? "") || !/^[1-9]\d*$/.test(runId ?? "") || !token) {
    throw new Error("Missing GitHub archive settings.");
  }
  const api = `https://api.github.com/repos/${owner}/wirelog-archive`;
  const headers = {
    Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
    "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28",
  };
  const github = (path, options = {}) => fetcher(api + path, {
    headers, redirect: "error", signal: AbortSignal.timeout(30_000), ...options,
  });
  const repo = await github("");
  if (!repo.ok || (await repo.json()).private !== true) {
    throw new Error("The chart archive must be an accessible private repository.");
  }
  const path = `/contents/candles/${runId}.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const previous = await github(path + "?ref=main");
    if (!previous.ok && previous.status !== 404) throw new Error(`Could not read the chart archive (HTTP ${previous.status}).`);
    const sha = previous.ok ? (await previous.json()).sha : undefined;
    const response = await github(path, {
      method: "PUT",
      body: JSON.stringify({ message: `Save Wirelog chart ${runId}`, branch: "main", sha, content: content.toString("base64") }),
    });
    if (response.ok) return;
    if (![409, 422].includes(response.status) || attempt === 3) {
      throw new Error(`Could not save the chart (HTTP ${response.status}).`);
    }
    // Another chart or news report can advance the archive branch during a write.
    await delay(250 * 2 ** attempt);
  }
}

if (import.meta.main) {
  await publish(await readFile(process.argv[2]), {
    owner: process.env.GITHUB_REPOSITORY_OWNER, runId: process.env.GITHUB_RUN_ID,
    token: process.env.WIRELOG_ARCHIVE_TOKEN,
  });
}
