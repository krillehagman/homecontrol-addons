// Entry point inside the Home Assistant add-on: options come from /data/options.json, history lives in /data.
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { main } from "./core/home-assistant/main.ts";
import { reportServer } from "./clients/web/server.ts";

const data = process.env.ADDON_DATA ?? "/data";
let options: { retention_days?: unknown; switched_lights?: unknown } = {};
try {
  options = JSON.parse(readFileSync(data + "/options.json", "utf8"));
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("Could not read the add-on options");
}
process.env.HA_DATABASE ??= data + "/home-assistant.sqlite";
process.env.HA_RETENTION_DAYS ??= String(options.retention_days ?? 30);
if (Array.isArray(options.switched_lights)) process.env.HA_SWITCHED_LIGHTS ??= options.switched_lights.join(",");
if (process.argv.length <= 2) process.argv.push("record");
try {
  await main(async history => {
    const server = reportServer(history, null);
    server.listen(8099, "0.0.0.0");
    await once(server, "listening");
    return async () => {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    };
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : "Home Control add-on failed");
  process.exitCode = 1;
}
