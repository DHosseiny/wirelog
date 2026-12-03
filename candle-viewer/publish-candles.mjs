import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export async function publish(content, { repository, runId, token, collection = "candles" }, fetcher = fetch) {
  if (!/^[\w-]+\/(?!\.{1,2}$)[\w.-]+$/.test(repository ?? "") || !/^[1-9]\d*$/.test(runId ?? "") || !token) {
    throw new Error("Missing GitHub archive settings.");
  }
  if (collection !== "candles" && collection !== "signals") throw new Error("Invalid lookup archive.");
  const label = collection === "signals" ? "signals" : "chart";
  const api = `https://api.github.com/repos/${repository}`;
  const headers = {
    Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`,
    "Content-Type": "application/json", "X-GitHub-Api-Version": "2022-11-28",
  };
  const github = (path, options = {}) => fetcher(api + path, {
    headers, redirect: "error", signal: AbortSignal.timeout(30_000), ...options,
  });
  const path = `/contents/${collection}/${runId}.json`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const previous = await github(path + "?ref=archive");
    if (!previous.ok && previous.status !== 404) throw new Error(`Could not read the ${label} archive (HTTP ${previous.status}).`);
    const sha = previous.ok ? (await previous.json()).sha : undefined;
    const response = await github(path, {
      method: "PUT",
      body: JSON.stringify({ message: `Save Wirelog ${label} ${runId}`, branch: "archive", sha, content: content.toString("base64") }),
    });
    if (response.ok) return;
    if (![409, 422].includes(response.status) || attempt === 3) {
      throw new Error(`Could not save the ${label} (HTTP ${response.status}).`);
    }
    // Another chart or news report can advance the archive branch during a write.
    await delay(250 * 2 ** attempt);
  }
}

if (import.meta.main) {
  await publish(await readFile(process.argv[2]), {
    repository: process.env.GITHUB_REPOSITORY, runId: process.env.GITHUB_RUN_ID,
    token: process.env.GITHUB_TOKEN, collection: process.argv[3],
  });
}
