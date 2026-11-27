import type { Device, Input } from "../../prototypes/diagnostic-ts/src/diagnostic.ts";
import type { Availability, Event, History } from "./history.ts";

const whole = (time: number) => Math.floor(time / 1000) * 1000;
const iso = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");

type Group = {
  members: Map<string, Event>;
  samples: Device["samples"];
  gaps: NonNullable<Device["gaps"]>;
  state: Availability;
  gapFrom: number | null;
  stateBefore?: boolean;
};

function aggregate(members: Map<string, Event>): Availability {
  let unknown = members.size === 0;
  for (const event of members.values()) {
    if (event.availability === "available") return "available";
    if (event.availability === "unknown") unknown = true;
  }
  return unknown ? "unknown" : "unavailable";
}

export function fixture(history: History, start: number, end: number): Input {
  if (!Number.isFinite(start) || !Number.isFinite(end)) throw new Error("Invalid export time");
  return fixtureFromHistory(history.read(whole(start), whole(end)), start, end);
}

export function fixtureFromHistory(history: ReturnType<History["read"]>, start: number, end: number): Input {
  if (!Number.isFinite(start) || !Number.isFinite(end) || whole(end) <= whole(start)) {
    throw new Error("Export requires an increasing time window of at least one second");
  }
  const to = whole(end);
  const { from, events, confirmed } = history;
  const windowStart = Math.ceil(from / 1000) * 1000;
  if (windowStart >= to) {
    return { description: "Home Assistant availability history", windowStart: iso(whole(start)), now: iso(to), timeZone: "UTC", devices: [] };
  }
  const through = Math.min(to, confirmed === null ? windowStart : whole(confirmed));
  const groups = new Map<string, Group>();
  const membership = new Map<string, string>();

  function group(id: string): Group {
    let existing = groups.get(id);
    if (!existing) {
      existing = { members: new Map(), samples: [], gaps: [], state: "unknown", gapFrom: windowStart };
      groups.set(id, existing);
    }
    return existing;
  }

  for (let index = 0; index < events.length;) {
    const at = whole(events[index].at);
    if (at >= to || at > through) break;
    const touched = new Map<Group, boolean>();
    while (index < events.length && whole(events[index].at) === at) {
      const item = events[index++];
      const id = item.deviceId ?? item.entityId;
      const oldId = membership.get(item.entityId);
      if (oldId !== undefined && oldId !== id) {
        const old = group(oldId);
        old.members.delete(item.entityId);
        touched.set(old, false);
      }
      membership.set(item.entityId, id);
      const current = group(id);
      current.members.set(item.entityId, item);
      const observedChange = item.origin === "state_change" && (oldId === undefined || oldId === id);
      touched.set(current, observedChange || (touched.get(current) ?? false));
    }
    for (const [item, observedChange] of touched) {
      const next = aggregate(item.members);
      const previous = item.state;
      item.state = next;
      if (at < windowStart) {
        item.stateBefore = next === "unknown" ? undefined : next === "available";
        item.gapFrom = next === "unknown" ? windowStart : null;
      } else if (next !== previous) {
        if (next === "unknown") {
          item.gapFrom = at;
        } else {
          if (item.gapFrom !== null && item.gapFrom < at) item.gaps.push({ start: iso(item.gapFrom), end: iso(at) });
          item.gapFrom = null;
          item.samples.push({ date: iso(at), online: next === "available", isChange: observedChange && previous !== "unknown" });
        }
      }
    }
  }

  const devices: Device[] = [];
  for (const [id, item] of groups) {
    const gapStart = item.gapFrom ?? through;
    if (gapStart < to) item.gaps.push({ start: iso(Math.max(windowStart, gapStart)), end: iso(to) });
    if (item.gaps.reduce((sum, gap) => sum + Date.parse(gap.end) - Date.parse(gap.start), 0) >= to - windowStart) continue;
    const bridges = new Set([...item.members.values()].map(event => event.bridgeId).filter(Boolean));
    const bridge = bridges.size === 1 ? [...bridges][0] : null;
    devices.push({ id, stateBefore: item.stateBefore, onlineNow: item.state === "available", samples: item.samples,
      ...(bridge && bridge !== id ? { bridge } : {}), ...(item.gaps.length ? { gaps: item.gaps } : {}) });
  }
  const included = new Set(devices.map(device => device.id));
  for (const device of devices) if (device.bridge && !included.has(device.bridge)) delete device.bridge;
  devices.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  return { description: "Home Assistant availability history", windowStart: iso(windowStart), now: iso(to), timeZone: "UTC", devices };
}
