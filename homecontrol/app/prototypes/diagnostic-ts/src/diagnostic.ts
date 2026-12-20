export type Sample = { date: string; online: boolean; isChange?: boolean | null };
export type Battery = { date: string; level: number };
export type Device = {
  id: string; bridge?: string | null; stateBefore?: boolean | null; onlineNow: boolean;
  samples: Sample[]; battery?: Battery[] | null; fix?: { date: string; note: string } | null;
  gaps?: Interval[] | null;
  /** A light, or a plug that powers one: only those are asked "is it on a wall switch?" (#166). */
  light?: boolean | null;
};
export type Input = { description: string; now: string; windowStart: string; timeZone: string; devices: Device[] };
type Interval = { start: string; end: string; partial?: boolean | null };
type Cause = { kind: string; seconds?: number; level?: number; fromHour?: number; toHour?: number };
type FixOutcome = { before: number; after: number; dropoutsBefore: number; dropoutsAfter: number; days: number };
type DeviceResult = {
  id: string; onlineFraction: number; dropouts: number; longestOutageSeconds: number;
  coveredFrom: string; outages: Interval[]; cause: Cause; fixOutcome?: FixOutcome; knownSeconds?: number;
  wallSwitch?: { fromHour: number; toHour: number };
};
export type Output = { devices: DeviceResult[]; shared: { date: string; ids: string[] }[] };

const seconds = (value: string): number => {
  const result = Date.parse(value);
  if (!Number.isFinite(result)) throw new Error("Invalid ISO-8601 date: " + value);
  return result / 1000;
};
const iso = (value: number): string => new Date(Math.round(value) * 1000).toISOString().replace(".000Z", "Z");
const round = (value: number): number => Math.floor(value * 10000 + 0.5) / 10000;
const pct = (value: number): number => Math.floor(value + 0.5);
const intersectSeconds = (a: { start: number; end: number }, b: { start: number; end: number }): number =>
  Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));

function stats(device: Device, windowStart: number, now: number) {
  const samples = device.samples.map(s => ({ at: seconds(s.date), online: s.online, isChange: s.isChange ?? true }));
  let state: boolean | null | undefined = device.stateBefore;
  let cursor = windowStart;
  if (state == null) {
    if (samples.length) {
      cursor = Math.max(windowStart, samples[0].at);
      state = samples[0].online;
    } else state = device.onlineNow;
  }
  const coveredFrom = cursor;
  let online = 0;
  const dropoutDates: number[] = [];
  let outageStart: number | null = state === false ? cursor : null;
  let longest = 0;
  for (const sample of samples) {
    if (sample.at < cursor) continue;
    if (state === true) online += sample.at - cursor;
    if (state === true && !sample.online) {
      if (sample.isChange) dropoutDates.push(sample.at);
      outageStart = sample.at;
    } else if (state === false && sample.online && outageStart !== null) {
      longest = Math.max(longest, sample.at - outageStart);
      outageStart = null;
    }
    state = sample.online;
    cursor = sample.at;
  }
  if (state === true) online += now - cursor;
  if (outageStart !== null) longest = Math.max(longest, now - outageStart);
  const covered = now - coveredFrom;
  const onlineFraction = covered > 0 ? Math.min(1, online / covered) : (device.onlineNow ? 1 : 0);
  return { onlineFraction, dropouts: dropoutDates.length, dropoutDates, longest, coveredFrom };
}

function clippedGaps(device: Device, windowStart: number, now: number) {
  return (device.gaps ?? []).map(gap => ({ start: Math.max(seconds(gap.start), windowStart), end: Math.min(seconds(gap.end), now) }))
    .filter(gap => gap.end > gap.start).sort((a, b) => a.start - b.start);
}

function subtract(interval: { start: number; end: number }, gaps: { start: number; end: number }[]) {
  let pieces = [interval];
  for (const gap of gaps) {
    pieces = pieces.flatMap(piece => {
      const start = Math.max(piece.start, gap.start), end = Math.min(piece.end, gap.end);
      if (end <= start) return [piece];
      const rest: { start: number; end: number }[] = [];
      if (start > piece.start) rest.push({ start: piece.start, end: start });
      if (end < piece.end) rest.push({ start: end, end: piece.end });
      return rest;
    });
  }
  return pieces.sort((a, b) => a.start - b.start);
}

function withGapAnalysis(device: Device, windowStart: number, now: number) {
  const gaps = clippedGaps(device, windowStart, now);
  const firstAfterGap = new Set<number>();
  const samples = (device.samples ?? []).filter(sample => !gaps.some(gap => {
    const at = seconds(sample.date); return gap.start <= at && at < gap.end;
  })).map(sample => ({ ...sample }));
  for (const gap of gaps) {
    const next = samples.find(sample => seconds(sample.date) >= gap.end);
    if (next) firstAfterGap.add(seconds(next.date));
  }
  for (const sample of samples) if (firstAfterGap.has(seconds(sample.date))) sample.isChange = false;
  const normalized: Device = { ...device, samples };
  const result = stats(normalized, windowStart, now);
  const observedOutages = outages(normalized, windowStart, now);
  const partialStarts = new Set<number>();
  const pieces = observedOutages.flatMap(outage => {
    const visible = subtract(outage, gaps);
    const cut = visible.length !== 1 || visible[0]?.start !== outage.start || visible[0]?.end !== outage.end
      || firstAfterGap.has(outage.start);
    return visible.map(piece => {
      if (cut) partialStarts.add(piece.start);
      return piece;
    });
  });
  const covered = { start: result.coveredFrom, end: Math.max(result.coveredFrom, now) };
  const knownSeconds = subtract(covered, gaps).reduce((sum, part) => sum + part.end - part.start, 0);
  const offlineSeconds = pieces.reduce((sum, outage) => sum + Math.max(0, Math.min(outage.end, covered.end) - Math.max(outage.start, covered.start)), 0);
  result.onlineFraction = knownSeconds > 0 ? Math.max(0, Math.min(1, 1 - offlineSeconds / knownSeconds)) : (device.onlineNow ? 1 : 0);
  result.longest = Math.max(0, ...pieces.map(piece => piece.end - piece.start));
  return { stats: result, outages: pieces, partialStarts, gaps, knownSeconds };
}

function outages(device: Device, windowStart: number, now: number) {
  const samples = device.samples.map(s => ({ at: seconds(s.date), online: s.online }));
  let state = device.stateBefore ?? samples[0]?.online ?? device.onlineNow;
  let start: number | null = state ? null : (device.stateBefore == null ? samples[0]?.at ?? windowStart : windowStart);
  const result: { start: number; end: number }[] = [];
  for (const sample of samples) {
    if (sample.at < windowStart) continue;
    if (state && !sample.online) start = sample.at;
    else if (!state && sample.online && start !== null) {
      if (sample.at > start) result.push({ start, end: sample.at });
      start = null;
    }
    state = sample.online;
  }
  if (!state && start !== null && now > start) result.push({ start, end: now });
  return result;
}

function sharedDropouts(dropouts: { id: string; at: number }[]) {
  const clusters: { at: number; ids: string[] }[] = [];
  for (const item of [...dropouts].sort((a, b) => a.at - b.at)) {
    const last = clusters[clusters.length - 1];
    if (last && item.at - last.at <= 180) {
      if (!last.ids.includes(item.id)) last.ids.push(item.id);
    } else clusters.push({ at: item.at, ids: [item.id] });
  }
  return clusters.filter(c => c.ids.length >= 2);
}

function hourAt(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).formatToParts(new Date(timestamp * 1000));
  return Number(parts.find(p => p.type === "hour")?.value);
}
function localParts(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "numeric",
    minute: "numeric", second: "numeric", hourCycle: "h23" }).formatToParts(new Date(timestamp * 1000));
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? "0";
  return { day: get("year") + "-" + get("month") + "-" + get("day"),
    seconds: Number(get("hour")) * 3600 + Number(get("minute")) * 60 + Number(get("second")) };
}

/**
 * A light that goes out at about the same time most days and comes back by itself, while its bridge and the rest of
 * the home stay up, is likely on a wall switch (#166): on at least 4 of the last 7 days, starting and ending within an
 * hour of each other. Only asked, never applied. Same rule as HomeDiagnostics' WallSwitch.suggest.
 */
export function wallSwitch(outages: { start: number; end: number }[], bridgeOutages: { start: number; end: number }[],
  sharedDates: number[], now: number, timeZone: string): { fromHour: number; toHour: number } | undefined {
  const candidates = outages.filter(o => o.start >= now - 7 * 86400 && o.end < now &&
    !bridgeOutages.some(b => b.start <= o.start + 180 && b.end >= o.start - 180) &&
    !sharedDates.some(d => Math.abs(d - o.start) <= 180))
    .map(o => ({ start: localParts(o.start, timeZone), end: localParts(o.end, timeZone) }));
  const delta = (a: number, b: number) => ((a - b + 129600) % 86400) - 43200;
  let best: { anchor: typeof candidates[number]; matching: typeof candidates; days: number } | undefined;
  for (const anchor of candidates) {
    const matching = candidates.filter(c => Math.abs(delta(c.start.seconds, anchor.start.seconds)) <= 3600 &&
      Math.abs(delta(c.end.seconds, anchor.end.seconds)) <= 3600);
    const days = new Set(matching.map(c => c.start.day)).size;
    if (!best || days > best.days) best = { anchor, matching, days };
  }
  if (!best || best.days < 4) return undefined;
  const median = (values: number[]) => values.sort((a, b) => a - b)[Math.floor((values.length - 1) / 2)];
  const start = (best.anchor.start.seconds + median(best.matching.map(c => delta(c.start.seconds, best!.anchor.start.seconds))) + 86400) % 86400;
  const end = (best.anchor.end.seconds + median(best.matching.map(c => delta(c.end.seconds, best!.anchor.end.seconds))) + 86400) % 86400;
  return { fromHour: Math.floor(start / 3600), toHour: Math.ceil(end / 3600) % 24 };
}

function cause(device: Device, deviceOutages: { start: number; end: number }[], sharedDates: number[], bridgeOutages: { start: number; end: number }[], now: number, timeZone: string): Cause {
  if (!device.onlineNow && deviceOutages.length && now - deviceOutages[deviceOutages.length - 1].start >= 6 * 3600) {
    return { kind: "offlineNow", seconds: pct(now - deviceOutages[deviceOutages.length - 1].start) };
  }
  if (deviceOutages.length < 3) return { kind: "unclear" };
  const count = deviceOutages.length;
  const most = (n: number) => n >= count * 0.6;
  const withBridge = deviceOutages.filter(o => bridgeOutages.some(b => b.start <= o.start + 180 && b.end >= o.start - 180)).length;
  if (most(withBridge)) return { kind: "withBridge" };
  const shared = deviceOutages.filter(o => sharedDates.some(d => Math.abs(d - o.start) <= 180)).length;
  if (most(shared)) return { kind: "withOthers" };
  const battery = (device.battery ?? []).map(b => ({ at: seconds(b.date), level: b.level }));
  if (battery.length) {
    const levels = deviceOutages.flatMap(o => {
      const eligible = battery.filter(b => b.at <= o.start);
      return eligible.length ? [eligible[eligible.length - 1].level] : [];
    });
    if (levels.length >= 3 && most(levels.filter(level => level <= 20).length)) return { kind: "lowBattery", level: 20 };
  }
  const hours = deviceOutages.map(o => hourAt(o.start, timeZone));
  for (let start = 0; start < 24; start++) {
    const inWindow = hours.filter(h => (h - start + 24) % 24 < 4).length;
    if (inWindow >= count * 0.7 && count >= 4) return { kind: "sameHours", fromHour: start, toHour: (start + 4) % 24 };
  }
  const short = deviceOutages.filter(o => o.end - o.start < 15 * 60).length;
  if (count >= 5 && most(short)) return { kind: "weakSignal" };
  return { kind: "unclear" };
}
function fixOutcome(fix: NonNullable<Device["fix"]>, dropoutDates: number[], deviceOutages: { start: number; end: number }[], recordedFrom: number, now: number,
  gaps: { start: number; end: number }[] = []): FixOutcome | undefined {
  const at = seconds(fix.date), afterEnd = Math.min(now, at + 14 * 86400);
  const beforeStart = Math.max(recordedFrom, at - 14 * 86400);
  const knownIn = (interval: { start: number; end: number }) => subtract(interval, gaps).reduce((sum, part) => sum + part.end - part.start, 0);
  const before = { start: beforeStart, end: at }, after = { start: at, end: afterEnd };
  const knownBefore = knownIn(before), knownAfter = knownIn(after);
  if (knownAfter < 86400 || knownBefore <= 86400) return undefined;
  const rate = (interval: { start: number; end: number }, known: number) => {
    const n = dropoutDates.filter(date => date >= interval.start && date < interval.end && !gaps.some(gap => gap.end === date)).length;
    return pct(n * 14 * 86400 / known);
  };
  const onlineFraction = (interval: { start: number; end: number }) => {
    const duration = knownIn(interval);
    if (duration <= 0) return 1;
    const offline = deviceOutages.reduce((sum, o) => sum + intersectSeconds(o, interval), 0);
    return Math.max(0, 1 - offline / duration);
  };
  return { before: round(onlineFraction(before)), after: round(onlineFraction(after)), dropoutsBefore: rate(before, knownBefore), dropoutsAfter: rate(after, knownAfter), days: round((after.end - after.start) / 86400) };
}
function causeOutput(c: Cause) {
  const out: Record<string, string | number> = { kind: c.kind };
  if (c.seconds !== undefined) out.seconds = c.seconds;
  if (c.level !== undefined) out.level = c.level;
  if (c.fromHour !== undefined) out.fromHour = c.fromHour;
  if (c.toHour !== undefined) out.toHour = c.toHour;
  return out;
}
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sorted(v)]));
  return value;
}
export function canonicalJson(value: unknown) { return JSON.stringify(sorted(value), null, 2) + "\n"; }

export function diagnose(input: Input): Output {
  const now = seconds(input.now), windowStart = seconds(input.windowStart);
  const outageMap = new Map<string, { start: number; end: number; partial?: boolean }[]>();
  const statMap = new Map<string, ReturnType<typeof stats>>();
  const gapMap = new Map<string, ReturnType<typeof withGapAnalysis>>();
  for (const device of input.devices) {
    const gapResult = withGapAnalysis(device, windowStart, now);
    gapMap.set(device.id, gapResult);
    statMap.set(device.id, gapResult.stats);
    outageMap.set(device.id, gapResult.outages.map(outage => ({ ...outage, ...(gapResult.partialStarts.has(outage.start) ? { partial: true } : {}) })));
  }
  const dropoutRecords = input.devices.flatMap(device => (statMap.get(device.id)?.dropoutDates ?? []).map(at => ({ id: device.id, at })));
  const shared = sharedDropouts(dropoutRecords);
  const sharedDates = new Map<string, number[]>();
  for (const cluster of shared.filter(c => c.ids.length >= 3)) for (const id of cluster.ids) sharedDates.set(id, [...(sharedDates.get(id) ?? []), cluster.at]);
  const result: DeviceResult[] = input.devices.flatMap(device => {
    const statsResult = statMap.get(device.id);
    const deviceOutages = outageMap.get(device.id);
    if (!statsResult || !deviceOutages) return [];
    const gapResult = gapMap.get(device.id)!;
    const fullOutages = deviceOutages.filter(outage => !outage.partial);
    const causeOutages = !device.onlineNow && deviceOutages.length && fullOutages.at(-1) !== deviceOutages.at(-1)
      ? [...fullOutages, deviceOutages.at(-1)!] : fullOutages;
    const bridge = device.bridge ? (outageMap.get(device.bridge) ?? []).filter(outage => !outage.partial) : [];
    const c = cause(device, causeOutages, sharedDates.get(device.id) ?? [], bridge, now, input.timeZone);
    const entry: DeviceResult = {
      id: device.id,
      onlineFraction: round(statsResult.onlineFraction),
      dropouts: statsResult.dropouts,
      longestOutageSeconds: pct(statsResult.longest),
      coveredFrom: iso(statsResult.coveredFrom),
      outages: deviceOutages.map(o => ({ start: iso(o.start), end: iso(o.end), ...(o.partial ? { partial: true } : {}) })),
      cause: causeOutput(c),
    };
    if (device.fix) {
      const outcome = fixOutcome(device.fix, statsResult.dropoutDates, deviceOutages, statsResult.coveredFrom, now, gapResult.gaps);
      if (outcome) entry.fixOutcome = outcome;
    }
    if (gapResult.gaps.length) entry.knownSeconds = pct(gapResult.knownSeconds);
    if (device.light) {
      const suggestion = wallSwitch(fullOutages, bridge, sharedDates.get(device.id) ?? [], now, input.timeZone);
      if (suggestion) entry.wallSwitch = suggestion;
    }
    return [entry];
  });
  return { devices: result, shared: shared.map(c => ({ date: iso(c.at), ids: [...c.ids].sort() })) };
}

export function generateInput(deviceCount: number, days: number): Input {
  if (!Number.isInteger(deviceCount) || deviceCount < 1 || !Number.isInteger(days) || days < 1) throw new Error("device and day counts must be positive integers");
  const now = 1773576000;
  const start = now - days * 86400;
  const devices = Array.from({ length: deviceCount }, (_, n) => {
    const every = (n % 7 + 1) * 3 * 3600;
    const length = (n % 5 + 1) * 4 * 60;
    const samples: Sample[] = [];
    let t = start + n * 97;
    while (t + length < now) {
      samples.push({ date: iso(t), online: false });
      samples.push({ date: iso(t + length), online: true });
      t += every;
    }
    return { id: "device-" + n, bridge: n % 10 === 0 ? null : "device-" + Math.floor(n / 10) * 10, stateBefore: true, onlineNow: true, samples };
  });
  return { description: "Synthetic: " + deviceCount + " devices, " + days + " days", now: iso(now), windowStart: iso(start), timeZone: "UTC", devices };
}

