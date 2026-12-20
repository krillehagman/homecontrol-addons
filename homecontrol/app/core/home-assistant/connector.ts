import { setTimeout as sleep } from "node:timers/promises";
import { addonLabels, type History, type Mapping, type Observation, noMapping } from "./history.ts";
import { identityOf } from "./markers.ts";

type State = { entity_id: string; state: string; last_updated?: string;
  attributes?: { friendly_name?: string; device_class?: string; unit_of_measurement?: string } };
type Entity = { entity_id: string; device_id?: string; name?: string; original_name?: string; labels?: unknown };
type Device = { id: string; via_device_id?: string; name?: string | null; name_by_user?: string | null;
  area_id?: string | null; sw_version?: string | null; labels?: unknown };
type StateEvent = {
  event_type: string;
  time_fired?: string;
  data: { entity_id?: string; new_state?: State | null };
};
type Message = {
  id?: number;
  type: string;
  success?: boolean;
  result?: unknown;
  event?: StateEvent;
};
type Options = {
  url: URL;
  token: string;
  history: History;
  signal: AbortSignal;
  socket?: (url: URL) => WebSocket;
  clock?: () => number;
  heartbeatMs?: number;
  deadlineMs?: number;
  onReady?: () => void;
};
const subscriptions = ["state_changed", "entity_registry_updated", "device_registry_updated"] as const;

export function websocketUrl(value: string, allowInsecure = false): URL {
  const url = new URL(value);
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || !["http:", "https:", "ws:", "wss:"].includes(url.protocol)) {
    throw new Error("HA_URL must be a Home Assistant base URL without credentials, query or fragment");
  }
  if (url.protocol === "http:" || url.protocol === "ws:") {
    if (!loopback && !allowInsecure) throw new Error("A remote Home Assistant endpoint requires TLS");
    url.protocol = "ws:";
  } else {
    url.protocol = "wss:";
  }
  url.pathname = url.pathname.replace(/\/+$/, "") + "/api/websocket";
  return url;
}

function stamp(value?: string): number | null {
  const result = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(result) ? result : null;
}

export async function session(options: Options): Promise<void> {
  const { url, token, history, signal, clock = Date.now, heartbeatMs = 15_000, deadlineMs = 10_000 } = options;
  if (signal.aborted) return;

  await new Promise<void>((resolve, reject) => {
    const socket = options.socket?.(url) ?? new WebSocket(url);
    let phase: "challenge" | "auth" | "sync" | "live" = "challenge";
    let done = false;
    let sequence = 0;
    let boundary = 0;
    let subscriptionId = 0;
    let pendingPing: number | undefined;
    let deadline: ReturnType<typeof setTimeout>;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let registryDirty = false;
    const entities = new Map<string, Entity>();
    const devices = new Map<string, Device>();
    let entitiesLoaded = false;
    let devicesLoaded = false;
    const snapshotTimes = new Map<string, number>();
    const connectivitySensors = new Set<string>();
    const buffered: { event: StateEvent; receivedAt: number }[] = [];
    const replies = new Map<number, (message: Message) => void>();

    function finish(error?: unknown) {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      socket.close();
      if (error) reject(error);
      else resolve();
    }
    function stop() { finish(); }
    function arm() {
      clearTimeout(deadline);
      deadline = setTimeout(() => finish(), deadlineMs);
    }
    function subscribe(eventType: typeof subscriptions[number], next: (message: Message) => void) {
      const id = ++sequence;
      replies.set(id, next);
      socket.send(JSON.stringify({ id, type: "subscribe_events", event_type: eventType }));
      return id;
    }
    function read(type: "get_states" | "config/entity_registry/list" | "config/device_registry/list",
        next: (message: Message) => void) {
      const id = ++sequence;
      replies.set(id, next);
      socket.send(JSON.stringify({ id, type }));
    }
    function ping() {
      if (pendingPing !== undefined) return;
      pendingPing = ++sequence;
      socket.send(JSON.stringify({ id: pendingPing, type: "ping" }));
      arm();
    }
    // A device's connectivity binary_sensor says whether the device itself is reachable: cloud integrations such as
    // Tado keep every entity available and report a radiator valve dropping off there (#214). Off is offline.
    // An entity stays one for the session, even in a state without attributes.
    function connectivity(id: string, state: State | null): 0 | 1 {
      if (!id.startsWith("binary_sensor.") || !entities.get(id)?.device_id) return 0;
      if (state?.attributes?.device_class === "connectivity") connectivitySensors.add(id);
      return connectivitySensors.has(id) ? 1 : 0;
    }
    function observe(id: string, state: State | null, receivedAt: number, sourceAt: number | null): Observation {
      const entity = entities.get(id);
      const deviceId = entity?.device_id || null;
      const mapping: Mapping = {
        ...noMapping,
        deviceId,
        bridgeId: deviceId ? devices.get(deviceId)?.via_device_id || null : null,
        label: entity?.name || state?.attributes?.friendly_name || entity?.original_name || null,
        connectivity: connectivity(id, state),
      };
      const availability = state?.state === "unavailable" || (mapping.connectivity && state?.state === "off") ? "unavailable" :
        state && typeof state.state === "string" && state.state !== "unknown" ? "available" : "unknown";
      return { ...mapping, entityId: id, availability, receivedAt, sourceAt };
    }
    function applyState(event: StateEvent, receivedAt: number, replay = false) {
      const id = event.data.entity_id;
      if (typeof id !== "string") return;
      const state = event.data.new_state ?? null;
      const sourceAt = stamp(event.time_fired);
      const updated = stamp(state?.last_updated) ?? sourceAt;
      const snapshotTime = snapshotTimes.get(id);
      if (replay && (snapshotTime === undefined || updated === null || updated <= snapshotTime)) return;
      if (updated !== null && snapshotTime !== undefined && updated < snapshotTime) return;
      const at = Math.max(boundary, sourceAt !== null && sourceAt <= receivedAt ? sourceAt : receivedAt);
      history.change(observe(id, state, receivedAt, sourceAt), at);
      battery(id, state, at);
    }
    // A device's battery level, for the automatic "batteries changed" marker (#213).
    function battery(id: string, state: State | null, at: number) {
      const deviceId = entities.get(id)?.device_id;
      const level = Number(state?.state);
      if (!deviceId || state?.attributes?.device_class !== "battery" || state.attributes.unit_of_measurement !== "%" ||
          state.state === "" || !Number.isFinite(level)) return;
      history.fact(deviceId, "battery", String(Math.round(level)), at);
    }
    // Firmware, name and area, and which devices are there: a change in them is a natural before and after (#213).
    function deviceFacts(at: number) {
      for (const device of devices.values()) {
        history.fact(device.id, "present", "1", at);
        const identity = identityOf(device);
        if (identity) history.fact(device.id, "identity", identity, at);
        if (device.sw_version) history.fact(device.id, "sw_version", device.sw_version, at);
      }
      for (const id of history.presentDevices()) if (!devices.has(id)) history.fact(id, "present", "0", at);
    }
    // The add-on's Home Assistant labels (#215), as the registries have them now. Adding or removing a label is a
    // registry update, which starts a fresh synchronization, so the change applies without a restart. A registry
    // that couldn't be read keeps the labels last seen.
    function labels() {
      const ours = (labels: unknown) => Array.isArray(labels) ?
        labels.filter((label): label is string => typeof label === "string" && addonLabels.includes(label)) : [];
      if (entitiesLoaded) history.setLabels("entity",
        [...entities.values()].flatMap(entity => ours(entity.labels).map(label => ({ id: entity.entity_id, label }))));
      if (devicesLoaded) history.setLabels("device",
        [...devices.values()].flatMap(device => ours(device.labels).map(label => ({ id: device.id, label }))));
    }
    function snapshot(message: Message) {
      if (!message.success || !Array.isArray(message.result) || registryDirty) return finish();
      const records = message.result as State[];
      if (records.some(item => !item || typeof item.entity_id !== "string" || typeof item.state !== "string")) return finish();

      // Reconcile queued events with the snapshot using HA's state timestamps.
      // The snapshot remains the baseline when a buffered event cannot prove it is newer.
      boundary = clock();
      for (const item of records) {
        const updated = stamp(item.last_updated);
        if (updated !== null) snapshotTimes.set(item.entity_id, updated);
      }
      history.snapshot(records.map(item => observe(item.entity_id, item, boundary, stamp(item.last_updated))), boundary);
      // An empty device list is a registry that didn't load, not every device gone.
      if (devices.size) deviceFacts(boundary);
      for (const item of records) battery(item.entity_id, item, boundary);
      labels();
      for (const { event, receivedAt } of buffered) applyState(event, receivedAt, true);
      buffered.length = 0;
      clearTimeout(deadline);
      phase = "live";
      heartbeat = setInterval(() => {
        try { ping(); } catch (error) { finish(error); }
      }, heartbeatMs);
      options.onReady?.();
    }
    function synchronize(index = 0) {
      if (index < subscriptions.length) {
        const id = subscribe(subscriptions[index], reply => {
          if (index === 0 && !reply.success) return finish();
          synchronize(index + 1);
        });
        if (index === 0) subscriptionId = id;
      } else {
        read("config/entity_registry/list", reply => {
          if (reply.success && Array.isArray(reply.result)) {
            for (const entry of reply.result as Entity[]) if (entry && typeof entry.entity_id === "string") entities.set(entry.entity_id, entry);
            entitiesLoaded = true;
          }
          read("config/device_registry/list", reply => {
            if (reply.success && Array.isArray(reply.result)) {
              for (const entry of reply.result as Device[]) if (entry && typeof entry.id === "string") devices.set(entry.id, entry);
              devicesLoaded = true;
            }
            read("get_states", snapshot);
          });
        });
      }
    }
    socket.addEventListener("message", event => {
      if (done) return;
      try {
        if (typeof event.data !== "string") return finish();
        const message = JSON.parse(event.data) as Message;
        if (phase === "challenge" && message.type === "auth_required") {
          phase = "auth";
          socket.send(JSON.stringify({ type: "auth", access_token: token }));
          return;
        }
        if (phase === "auth" && message.type === "auth_invalid") return finish(new Error("Home Assistant rejected the token"));
        if (phase === "auth" && message.type === "auth_ok") {
          phase = "sync";
          synchronize();
          return;
        }
        if (message.type === "result" && message.id !== undefined) {
          const callback = replies.get(message.id);
          replies.delete(message.id);
          callback?.(message);
        } else if (message.type === "pong" && pendingPing !== undefined && message.id === pendingPing) {
          pendingPing = undefined;
          clearTimeout(deadline);
          history.heartbeat(clock());
        } else if (message.type === "event" && message.event) {
          const event = message.event;
          if (event.event_type === "entity_registry_updated" || event.event_type === "device_registry_updated") {
            if (phase === "live") return finish();
            registryDirty = true;
          }
          if (message.id !== subscriptionId || event.event_type !== "state_changed") return;
          const receivedAt = clock();
          if (phase === "sync") {
            if (buffered.length >= 10_000) return finish();
            buffered.push({ event, receivedAt });
          } else if (phase === "live") {
            applyState(event, receivedAt);
          }
        }
      } catch (error) {
        finish(error);
      }
    });
    socket.addEventListener("close", stop, { once: true });
    socket.addEventListener("error", stop, { once: true });
    signal.addEventListener("abort", stop, { once: true });
    arm();
  });
}

export async function record(options: Options): Promise<void> {
  const { history, signal, clock = Date.now } = options;
  history.gap(clock());
  let delay = 1_000;
  while (!signal.aborted) {
    try {
      await session({ ...options, onReady: () => { delay = 1_000; options.onReady?.(); } });
    } finally {
      history.gap(clock());
    }
    if (signal.aborted) break;
    await sleep(delay, undefined, { signal }).catch(error => {
      if (!signal.aborted) throw error;
    });
    delay = Math.min(delay * 2, 30_000);
  }
}
