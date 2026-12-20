import { fixtureFromHistory } from "../../core/home-assistant/export.ts";
import { type Availability, type Event, type History, aggregate, ignoreLabel, wallSwitchLabel } from "../../core/home-assistant/history.ts";
import { type AutoMarker, autoMarkers } from "../../core/home-assistant/markers.ts";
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
  /** Entity IDs of lights a wall switch cuts: their outages are the switch, not dropouts. */
  switched?: readonly string[];
} = {}) {
  const now = opts.now ?? Date.now();
  from = whole(from);
  to = whole(to);
  // Home Assistant labels (#215): `homecontrol_ignore` leaves a device, or one entity, out of the report altogether;
  // `homecontrol_wall_switch` marks it as cut by a wall switch, like the add-on's option. As Home Assistant has them now.
  const labelled = (label: string, scope: "device" | "entity") =>
    new Set(history.labels().filter(item => item.label === label && item.scope === scope).map(item => item.id));
  const ignoredDevices = labelled(ignoreLabel, "device");
  const ignoredEntities = labelled(ignoreLabel, "entity");
  const kept = (event: Event) => !ignoredEntities.has(event.entityId) && !(event.deviceId && ignoredDevices.has(event.deviceId));
  const read = history.read(from, to);
  const recorded = { ...read, events: read.events.filter(kept) };
  const input = fixtureFromHistory(recorded, from, to);
  // Lights are asked "is it on a wall switch?" when they go out at the same hours most days (#166).
  const lights = new Set(recorded.events.filter(event => event.entityId.startsWith("light.")).map(key));
  for (const device of input.devices) if (lights.has(device.id)) device.light = true;
  const marker = opts.marker === undefined ? undefined : whole(opts.marker);
  // Markers set by themselves (#213): firmware, paired again, batteries. Without a chosen time, a device is compared
  // around its latest one in the window.
  const automatic = new Map<string, AutoMarker[]>();
  for (const item of autoMarkers(history.facts())) {
    if (item.at < from || item.at >= to) continue;
    automatic.set(item.deviceId, [...(automatic.get(item.deviceId) ?? []), { ...item, at: whole(item.at) }]);
  }
  const fixAt = (id: string) => marker ?? automatic.get(id)?.at(-1)?.at;
  for (const device of input.devices) {
    const at = fixAt(device.id);
    if (at !== undefined) device.fix = { date: iso(at), note: "" };
    // A trailing gap cannot establish that an outage continued to the end of the window.
    if (device.gaps?.some(gap => Date.parse(gap.end) === to)) device.onlineNow = true;
  }
  const groups = groupEvents(recorded.events);
  // Lights a wall switch cuts are diagnosed on their own, so their outages join no shared dropout or bridge.
  const labelledEntities = labelled(wallSwitchLabel, "entity");
  const labelledDevices = labelled(wallSwitchLabel, "device");
  const switchedEntities = new Set([...opts.switched ?? [], ...labelledEntities]);
  const switchedKeys = new Set([...groups].filter(([id, events]) => labelledDevices.has(id) ||
    events.some(event => switchedEntities.has(event.entityId))).map(([id]) => id));
  const counted = input.devices.filter(device => !switchedKeys.has(device.id));
  const cut = input.devices.filter(device => switchedKeys.has(device.id)).map(({ bridge: _, ...device }) => device);
  // Diagnose the source as a whole before selecting a device so shared causes stay visible.
  const findings = diagnose({ ...input, devices: counted });
  const results = new Map([...findings.devices, ...(cut.length ? diagnose({ ...input, devices: cut }).devices : [])]
    .map(item => [item.id, item]));
  const fixtures = new Map(input.devices.map(item => [item.id, item]));
  const current = history.read(whole(now), now + 1);
  current.events = current.events.filter(kept);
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
    // A device with a connectivity sensor is judged by it alone (#214), as in the diagnostic's input.
    const availability: Availability = !fresh || latest.length === 0 ? "unknown" : aggregate(latest);
    const switchedOff = switchedKeys.has(id) || labelledDevices.has(id) ||
      [...members.keys()].some(entityId => switchedEntities.has(entityId));
    const byLabel = labelledDevices.has(id) || [...members.keys()].some(entityId => labelledEntities.has(entityId));
    return { id, deviceId: [...members.values()].some(event => event.deviceId === id) ? id : null, switchedOff,
      bridgeDeviceId: sourceFixture?.bridge ?? null, entities,
      current: { availability, freshness: fresh && latest.some(event => event.origin !== "coverage_gap") ? "fresh" : "stale",
        lastConfirmedAt: latest.length && current.confirmed !== null ? iso(current.confirmed) : null },
      coverage: { knownSeconds: known(intervals, from, to),
        gaps: nonAvailable.filter(item => item.availability === "unknown").map(item => ({ from: iso(item.start), to: iso(item.end) })) },
      timeline: display,
      bridgeLabel: null as string | null,
      behind: null as { deviceIds: string[]; outagesWithThem: number } | null,
      finding: result ? switchedOff ? { result, evidenceEventIds: [...evidence], cause: { kind: "switchedOff" }, countedDropouts: 0,
        nextStep: "Marked as cut by a wall switch " + (byLabel ? "with the homecontrol_wall_switch label" : "in the add-on’s options") +
          ". Its outages are the switch being off, so they are not counted." } :
        { result, evidenceEventIds: [...evidence], nextStep: nextStep(result.cause.kind),
          cause: result.cause as { kind: string }, countedDropouts: result.dropouts } : null,
      autoMarkers: (automatic.get(id) ?? []).map(item => ({ at: iso(item.at), kind: item.kind, from: item.from, to: item.to,
        previousDeviceId: item.previousDeviceId, automatic: true })),
      // A question for the user, never applied by itself; none once it's marked as switched.
      wallSwitch: !switchedOff && result?.wallSwitch ? result.wallSwitch : null,
      comparison: (() => {
        const at = fixAt(id);
        if (at === undefined) return null;
        const auto = marker === undefined ? automatic.get(id)?.at(-1) : undefined;
        return { ...comparison(intervals, at, from, to, result?.fixOutcome),
          automatic: auto ? { kind: auto.kind, from: auto.from, to: auto.to } : null };
      })(),
    };
  });
  devices.sort((a, b) => Number(a.switchedOff) - Number(b.switchedOff) ||
    (a.finding?.result.onlineFraction ?? Infinity) - (b.finding?.result.onlineFraction ?? Infinity) ||
    (b.finding?.result.dropouts ?? 0) - (a.finding?.result.dropouts ?? 0) || a.id.localeCompare(b.id));
  groupBehindBridges(devices, results, fixtures, groups);
  const covered = devices.flatMap(item => item.timeline.filter(segment => segment.availability !== "unknown")
    .map(segment => [Date.parse(segment.from), Date.parse(segment.to)] as const)).sort((a, b) => a[0] - b[0]);
  let through = from;
  let knownSeconds = 0;
  for (const [start, end] of covered) {
    knownSeconds += Math.max(0, end - Math.max(through, start)) / 1000;
    through = Math.max(through, end);
  }
  const confirmedDropouts = devices.reduce((sum, device) => sum + (device.finding?.countedDropouts ?? 0), 0);
  return { sourceId: history.sourceId, generatedAt: iso(now), window: { from: iso(from), to: iso(to) },
    coverage: { knownSeconds }, summary: { confirmedDropouts }, devices, shared: findings.shared };
}

type ReportDevice = { id: string; switchedOff: boolean; bridgeDeviceId: string | null; bridgeLabel: string | null;
  behind: { deviceIds: string[]; outagesWithThem: number } | null;
  finding: { result: Result; nextStep: string; cause: { kind: string }; countedDropouts: number } | null };

// A bridge outage takes every device behind it along. The diagnostic gives each of them `withBridge`, and the bridge
// `withOthers` (its own devices are the others). The report counts such an outage once, under the bridge, says so on
// the bridge, and puts the devices behind it right after it. The diagnostic result itself is left as it is.
function groupBehindBridges(devices: ReportDevice[], results: Map<string, Result>, fixtures: Map<string, Device>,
  groups: Map<string, Event[]>) {
  const near = 180_000;
  const outagesOf = (id: string) => (results.get(id)?.outages ?? []).filter(item => !item.partial)
    .map(item => ({ start: Date.parse(item.start), end: Date.parse(item.end) }));
  const overlaps = (outage: { start: number }, list: { start: number; end: number }[]) =>
    list.some(other => other.start <= outage.start + near && other.end >= outage.start - near);
  const label = (id: string) => groups.get(id)?.find(event => event.label)?.label ?? null;
  for (const device of devices) {
    const bridge = device.bridgeDeviceId;
    if (!bridge) continue;
    device.bridgeLabel = label(bridge);
    if (!device.finding || device.switchedOff) continue;
    const bridgeOutages = outagesOf(bridge);
    const withBridge = outagesOf(device.id).filter(outage => overlaps(outage, bridgeOutages)).length;
    device.finding.countedDropouts = Math.max(0, device.finding.result.dropouts - withBridge);
  }
  for (const device of devices) {
    const behind = [...fixtures.values()].filter(item => item.bridge === device.id && !devices.some(other =>
      other.id === item.id && other.switchedOff)).map(item => item.id).sort();
    if (!behind.length) continue;
    const own = outagesOf(device.id);
    const outagesWithThem = own.filter(outage => behind.some(id => overlaps(outage, outagesOf(id)))).length;
    device.behind = { deviceIds: behind, outagesWithThem };
    const finding = device.finding;
    if (finding && outagesWithThem > 0 && outagesWithThem >= own.length * 0.6 &&
        (finding.result.cause.kind === "withOthers" || finding.result.cause.kind === "unclear")) {
      finding.cause = { kind: "bridgeDown" };
      finding.nextStep = "Check this bridge’s power and network. The " + behind.length +
        (behind.length === 1 ? " device behind it" : " devices behind it") + " went offline with it" +
        (outagesWithThem === 1 ? "." : ", " + outagesWithThem + " times.");
    }
  }
  // Each bridge's devices follow it, in their own ranking order.
  const present = new Set(devices.map(device => device.id));
  const ordered: ReportDevice[] = [];
  const place = (device: ReportDevice) => {
    ordered.push(device);
    for (const child of devices) if (child.bridgeDeviceId === device.id && child.id !== device.id && !child.switchedOff) place(child);
  };
  // Lights cut at a wall switch stay at the end, even behind a bridge.
  for (const device of devices) if (!device.bridgeDeviceId || !present.has(device.bridgeDeviceId) || device.switchedOff) place(device);
  devices.splice(0, devices.length, ...ordered);
}

function keyForEntity(id: string, events: Event[], current: Map<string, Event>) {
  const event = current.get(id) ?? events.findLast(item => item.entityId === id);
  return event && key(event);
}
