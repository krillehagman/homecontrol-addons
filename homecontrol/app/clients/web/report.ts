import { fixtureFromHistory } from "../../core/home-assistant/export.ts";
import type { Availability, Event, History } from "../../core/home-assistant/history.ts";
import { diagnose, type Device, type Output } from "../../prototypes/diagnostic-ts/src/diagnostic.ts";

const day = 86_400_000;
const iso = (time: number) => new Date(time).toISOString().replace(".000Z", "Z");
const whole = (time: number) => Math.floor(time / 1000) * 1000;
const key = (event: Event) => event.deviceId ?? event.entityId;
type Interval = { start: number; end: number; availability: Availability };
type Result = Output["devices"][number];

function timeline(from: number, to: number, device?: Device, result?: Result): Interval[] {
  if (!device || !result) return [{ start: from, end: to, availability: "unknown" }];
  const gaps = (device.gaps ?? []).map(gap => ({ start: Date.parse(gap.start), end: Date.parse(gap.end) }));
  const coveredFrom = Date.parse(result.coveredFrom);
  if (coveredFrom > from) gaps.unshift({ start: from, end: coveredFrom });
  const outages = result.outages.map(item => ({ start: Date.parse(item.start), end: Date.parse(item.end) }));
  const boundaries = [...new Set([from, to, ...[...gaps, ...outages].flatMap(item => [item.start, item.end])])]
    .filter(time => time >= from && time <= to).sort((a, b) => a - b);
  let gapIndex = 0;
  let outageIndex = 0;
  const intervals: Interval[] = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const start = boundaries[i], end = boundaries[i + 1];
    while (gaps[gapIndex]?.end <= start) gapIndex++;
    while (outages[outageIndex]?.end <= start) outageIndex++;
    const availability = gaps[gapIndex]?.start <= start ? "unknown" :
      outages[outageIndex]?.start <= start ? "unavailable" : "available";
    const previous = intervals.at(-1);
    if (previous?.availability === availability) previous.end = end;
    else intervals.push({ start, end, availability });
  }
  return intervals;
}

function known(intervals: Interval[], from: number, to: number) {
  return intervals.reduce((sum, item) => item.availability === "unknown" ? sum :
    sum + Math.max(0, Math.min(item.end, to) - Math.max(item.start, from)), 0) / 1000;
}

function comparison(intervals: Interval[], marker: number, from: number, to: number, outcome?: Result["fixOutcome"]) {
  const beforeStart = Math.max(from, marker - 14 * day);
  const afterEnd = Math.min(to, marker + 14 * day);
  const before = { from: iso(beforeStart), to: iso(marker), knownSeconds: known(intervals, beforeStart, marker),
    availabilityFraction: outcome?.before ?? null };
  const after = { from: iso(marker), to: iso(afterEnd), knownSeconds: known(intervals, marker, afterEnd),
    availabilityFraction: outcome?.after ?? null };
  return { status: outcome ? "compared" : "insufficient_evidence", markerAt: iso(marker), before, after,
    reason: outcome ? null : "The comparison needs more than one day of known history before the change and at least one day after it." };
}

function nextStep(kind: unknown) {
  switch (kind) {
    case "offlineNow": return "Check the device’s power and whether it can still reach its hub.";
    case "withBridge": return "Check the bridge’s power and network history around the same times.";
    case "withOthers": return "Compare the shared times with router or hub interruptions.";
    case "lowBattery": return "Check the battery, then compare availability after servicing it.";
    case "sameHours": return "Look for scheduled activity or interference around those hours.";
    case "weakSignal": return "Check placement and range, then mark the time of any change.";
    default: return "Collect more history and compare outage times with changes in the home.";
  }
}

function groupEvents(events: Event[]) {
  const groups = new Map<string, Event[]>();
  for (const event of events) {
    const id = key(event);
    if (!groups.has(id)) groups.set(id, []);
    groups.get(id)!.push(event);
  }
  return groups;
}

export function makeReport(history: History, from: number, to: number, opts: {
  now?: number; deviceId?: string; entityId?: string; marker?: number;
} = {}) {
  const now = opts.now ?? Date.now();
  from = whole(from);
  to = whole(to);
  const recorded = history.read(from, to);
  const input = fixtureFromHistory(recorded, from, to);
  const marker = opts.marker === undefined ? undefined : whole(opts.marker);
  for (const device of input.devices) {
    if (marker !== undefined) device.fix = { date: iso(marker), note: "" };
    // A trailing gap cannot establish that an outage continued to the end of the window.
    if (device.gaps?.some(gap => Date.parse(gap.end) === to)) device.onlineNow = true;
  }
  // Diagnose the source as a whole before selecting a device so shared causes stay visible.
  const findings = diagnose(input);
  const results = new Map(findings.devices.map(item => [item.id, item]));
  const fixtures = new Map(input.devices.map(item => [item.id, item]));
  const groups = groupEvents(recorded.events);
  const current = history.read(whole(now), now + 1);
  const currentByEntity = new Map(current.events.map(event => [event.entityId, event]));
  const currentGroups = groupEvents([...currentByEntity.values()]);
  const ids = new Set([...fixtures.keys(), ...[...groups].filter(([, events]) => events.some(event => event.at >= from && event.at < to)).map(([id]) => id)]);
  const selected = opts.deviceId ?? (opts.entityId === undefined ? undefined :
    keyForEntity(opts.entityId, recorded.events, currentByEntity));
  if ((opts.deviceId !== undefined || opts.entityId !== undefined) &&
      (selected === undefined || (!groups.has(selected) && !currentGroups.has(selected)))) return null;
  if (selected !== undefined) ids.add(selected);
  const fresh = current.connected && current.confirmed !== null && now - current.confirmed <= 30_000;

  const devices = [...ids].filter(id => selected === undefined || id === selected).map(id => {
    const events = groups.get(id) ?? [];
    const latest = currentGroups.get(id) ?? [];
    const members = new Map([...events, ...latest].map(event => [event.entityId, event]));
    const entities = [...members.values()].map(event => ({ sourceId: history.sourceId, entityId: event.entityId,
      label: event.label || event.entityId })).sort((a, b) => a.entityId.localeCompare(b.entityId));
    const sourceFixture = fixtures.get(id);
    const result = results.get(id);
    const intervals = timeline(from, to, sourceFixture, result);
    const nonAvailable = intervals.filter(item => item.availability !== "available");
    const evidence = new Set<number>();
    let cursor = 0;
    const display = intervals.map(interval => {
      while (cursor < events.length && whole(events[cursor].at) < interval.start) cursor++;
      const eventIds: number[] = [];
      if (cursor > 0) eventIds.push(events[cursor - 1].id);
      for (let at = cursor; at < events.length && whole(events[at].at) <= interval.end; at++) eventIds.push(events[at].id);
      if (interval.availability === "unavailable") eventIds.forEach(eventId => evidence.add(eventId));
      return { from: iso(interval.start), to: iso(interval.end), availability: interval.availability,
        memberEntityIds: entities.map(entity => entity.entityId), evidenceEventIds: eventIds };
    });
    const availability: Availability = !fresh || latest.length === 0 ? "unknown" :
      latest.some(event => event.availability === "available") ? "available" :
        latest.every(event => event.availability === "unavailable") ? "unavailable" : "unknown";
    return { id, deviceId: [...members.values()].some(event => event.deviceId === id) ? id : null,
      bridgeDeviceId: sourceFixture?.bridge ?? null, entities,
      current: { availability, freshness: fresh && latest.some(event => event.origin !== "coverage_gap") ? "fresh" : "stale",
        lastConfirmedAt: latest.length && current.confirmed !== null ? iso(current.confirmed) : null },
      coverage: { knownSeconds: known(intervals, from, to),
        gaps: nonAvailable.filter(item => item.availability === "unknown").map(item => ({ from: iso(item.start), to: iso(item.end) })) },
      timeline: display,
      finding: result ? { result, evidenceEventIds: [...evidence], nextStep: nextStep(result.cause.kind) } : null,
      comparison: marker === undefined ? null : comparison(intervals, marker, from, to, result?.fixOutcome),
    };
  });
  devices.sort((a, b) => (a.finding?.result.onlineFraction ?? Infinity) - (b.finding?.result.onlineFraction ?? Infinity) ||
    (b.finding?.result.dropouts ?? 0) - (a.finding?.result.dropouts ?? 0) || a.id.localeCompare(b.id));
  const covered = devices.flatMap(item => item.timeline.filter(segment => segment.availability !== "unknown")
    .map(segment => [Date.parse(segment.from), Date.parse(segment.to)] as const)).sort((a, b) => a[0] - b[0]);
  let through = from;
  let knownSeconds = 0;
  for (const [start, end] of covered) {
    knownSeconds += Math.max(0, end - Math.max(through, start)) / 1000;
    through = Math.max(through, end);
  }
  return { sourceId: history.sourceId, generatedAt: iso(now), window: { from: iso(from), to: iso(to) },
    coverage: { knownSeconds }, devices, shared: findings.shared };
}

function keyForEntity(id: string, events: Event[], current: Map<string, Event>) {
  const event = current.get(id) ?? events.findLast(item => item.entityId === id);
  return event && key(event);
}
