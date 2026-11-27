import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { endpoint } from "./config.ts";
import { record } from "./connector.ts";
import { fixture } from "./export.ts";
import { History } from "./history.ts";

type StartReport = (history: History) => Promise<() => Promise<void>>;

export async function main(startReport?: StartReport) {
  process.umask(0o077);
  const [command, from, to] = process.argv.slice(2);
  const retention = Number(process.env.HA_RETENTION_DAYS ?? 30);
  if (!Number.isInteger(retention) || retention < 1 || retention > 3650) {
    throw new Error("HA_RETENTION_DAYS must be an integer from 1 to 3650");
  }
  let path = process.env.HA_DATABASE;
  if (!path) {
    const directory = join(homedir(), ".local", "share", "homecontrol");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    path = join(directory, "home-assistant.sqlite");
  }
  if (command === "export") {
    const since = Date.parse(from);
    const until = Date.parse(to);
    const history = new History(path, retention);
    try { console.log(JSON.stringify(fixture(history, since, until), null, 2)); } finally { history.close(); }
    return;
  }
  if (command !== "record") throw new Error("Usage: main.ts record | export <from> <to>");
  const { url, token } = endpoint(process.env, path => readFileSync(path, "utf8"));
  const history = new History(path, retention, url.href);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let stopReport: (() => Promise<void>) | undefined;
  try {
    stopReport = await startReport?.(history);
    await record({ url, token, history, signal: controller.signal, onReady: () => console.error("Home Assistant recording") });
  } finally {
    process.removeListener("SIGTERM", stop);
    process.removeListener("SIGINT", stop);
    try { await stopReport?.(); } finally { history.close(); }
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => {
  console.error(error instanceof Error ? error.message : "Home Assistant recorder failed");
  process.exitCode = 1;
});
