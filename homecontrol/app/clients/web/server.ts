import { timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { History } from "../../core/home-assistant/history.ts";
import { makeReport } from "./report.ts";

const day = 86_400_000;
const assets = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
].map(([path, [file, contentType]]) => [path, {
  payload: readFileSync(new URL(file, import.meta.url)), contentType,
}]));
const validDate = (value: string | null) => value && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  ? Date.parse(value) : NaN;

/** HA_SWITCHED_LIGHTS: entity IDs of lights a wall switch cuts, separated by commas or spaces. */
export function switchedFromEnv(value = process.env.HA_SWITCHED_LIGHTS ?? "") {
  return value.split(/[\s,]+/).filter(id => /^[a-z_]+\.[a-z0-9_]+$/.test(id));
}

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8" }).end(JSON.stringify(value));
}

export function reportServer(history: History, token: string | null,
  { maxDays = 30, clock = Date.now, switched = switchedFromEnv() }: { maxDays?: number; clock?: () => number; switched?: readonly string[] } = {}) {
  if (token !== null && (token.length < 24 || /[\r\n]/.test(token))) throw new Error("The report password must be at least 24 characters");
  const ingress = token === null;
  const credentials = ingress ? [] : [Buffer.from("Basic " + Buffer.from("report:" + token).toString("base64")), Buffer.from("Bearer " + token)];
  return createServer({ requestTimeout: 10_000, headersTimeout: 5_000, maxHeaderSize: 8192 }, (req, res) => {
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    const framePolicy = ingress ? "'self'" : "'none'";
    res.setHeader("content-security-policy", "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors " + framePolicy + "; base-uri 'none'; form-action 'self'");
    if (!req.url?.startsWith("/") || req.url.startsWith("//") || req.url.includes("\\")) {
      return json(res, 400, { error: "Invalid report path." });
    }
    let prefix = "";
    if (ingress) {
      // Trust the Supervisor's TCP address, never a forwarded header.
      if (req.socket.remoteAddress !== "172.30.32.2") return json(res, 403, { error: "Open this report through Home Assistant." });
      const path = req.headers["x-ingress-path"];
      if (typeof path !== "string" || !/^\/api\/hassio_ingress\/[a-zA-Z0-9_-]+\/?$/.test(path)) {
        return json(res, 400, { error: "Missing or invalid Home Assistant Ingress path." });
      }
      prefix = path.replace(/\/$/, "");
    } else {
      const host = req.headers.host;
      if (!host || !/^(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i.test(host)) {
        return json(res, 400, { error: "Use the local report URL." });
      }
      const provided = Buffer.from(req.headers.authorization ?? "");
      if (!credentials.some(expected => expected.length === provided.length && timingSafeEqual(expected, provided))) {
        res.setHeader("www-authenticate", 'Basic realm="HomeControl report", charset="UTF-8"');
        return json(res, 401, { error: "Sign in to the local report." });
      }
    }
    if (req.method !== "GET") {
      res.setHeader("allow", "GET");
      return json(res, 405, { error: "The report accepts GET requests." });
    }

    const url = new URL(req.url, "http://127.0.0.1");
    const asset = assets.get(url.pathname);
    if (asset) {
      const payload = ingress && url.pathname === "/"
        ? asset.payload.toString("utf8").replace(/(href|src)="\//g, '$1="' + prefix + "/")
        : asset.payload;
      return res.writeHead(200, { "content-type": asset.contentType }).end(payload);
    }
    if (url.pathname !== "/v1/availability-report") return json(res, 404, { error: "Page not found." });

    const now = clock();
    const query = url.searchParams;
    const keys = ["sourceId", "from", "to", "deviceId", "entityId", "markerAt"];
    if (keys.some(key => query.getAll(key).length > 1)) return json(res, 400, { error: "Repeated report parameters." });
    const source = query.get("sourceId") ?? history.sourceId;
    const deviceId = query.get("deviceId") ?? undefined;
    const entityId = query.get("entityId") ?? undefined;
    const to = query.has("to") ? validDate(query.get("to")) : Math.floor(now / 1000) * 1000;
    const from = query.has("from") ? validDate(query.get("from")) : to - Math.min(maxDays, 7) * day;
    const marker = query.has("markerAt") ? validDate(query.get("markerAt")) : undefined;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to - from < 1000 || to - from > maxDays * day ||
        to > now || from < 0 || (deviceId !== undefined && entityId !== undefined) ||
        (marker !== undefined && (!Number.isFinite(marker) || marker <= from || marker >= to))) {
      return json(res, 400, { error: "Choose a valid report window and a change time within it." });
    }
    if (source !== history.sourceId) return json(res, 404, { error: "Source not found." });
    try {
      const report = makeReport(history, from, to, { now, deviceId, entityId, marker, switched });
      return report ? json(res, 200, report) : json(res, 404, { error: "Device or entity not found." });
    } catch {
      return json(res, 503, { error: "History is temporarily unavailable. Check that the recorder is running." });
    }
  });
}

function main() {
  const tokenFile = process.env.REPORT_TOKEN_FILE;
  if (!tokenFile) throw new Error("Set REPORT_TOKEN_FILE to a private report password file");
  const port = Number(process.env.REPORT_PORT ?? 8787);
  const days = Number(process.env.HA_RETENTION_DAYS ?? 30);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid REPORT_PORT");
  if (!Number.isInteger(days) || days < 1 || days > 3650) throw new Error("Invalid HA_RETENTION_DAYS");
  const path = process.env.HA_DATABASE ?? join(homedir(), ".local", "share", "homecontrol", "home-assistant.sqlite");
  const history = new History(path, days, undefined, { readOnly: true });
  const server = reportServer(history, readFileSync(tokenFile, "utf8").trim());
  server.on("close", () => history.close());
  server.listen(port, "127.0.0.1", () => console.log("Open http://127.0.0.1:" + port));
  process.once("SIGINT", () => server.close());
  process.once("SIGTERM", () => server.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
