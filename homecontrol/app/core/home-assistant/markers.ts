// Automatic "Did the fix help?" markers (#213): the same rules as the apps' HomeDiagnostics/AutoMarkers.swift, over
// what the recorder keeps of each Home Assistant device (its firmware, name and area, battery level, presence).

export type FactKind = "sw_version" | "identity" | "battery" | "present";
export type Fact = { deviceId: string; at: number; kind: FactKind; value: string };
export type MarkerKind = "firmware" | "readded" | "battery";
export type AutoMarker = { deviceId: string; at: number; kind: MarkerKind; from: string | null; to: string | null;
  previousDeviceId: string | null; automatic: true };

const day = 86_400_000;
/** A gone device whose name and area come back under a new id within this long was paired again. */
export const readdWindow = 7 * day;
/** Under 90 % this long before a jump counts: some sensors report 50 % and 100 % in turn for an hour at night. */
export const batteryLowFor = 3 * day;

/** Readings of 90 % or more after `batteryLowFor` under 90 %, with 50 % or less within the day before or just before. */
export function batteryJumps(readings: { at: number; level: number }[]) {
  const jumps: { at: number; from: number; to: number }[] = [];
  let belowSince: number | null = null;
  let low: { at: number; level: number } | null = null;
  let previous: number | null = null;
  for (const reading of [...readings].sort((a, b) => a.at - b.at)) {
    if (reading.level >= 90) {
      if (belowSince !== null && reading.at - belowSince >= batteryLowFor && low &&
          (reading.at - low.at <= day || low.at === previous)) jumps.push({ at: reading.at, from: low.level, to: reading.level });
      belowSince = null;
      low = null;
    } else {
      belowSince ??= reading.at;
      if (reading.level <= 50) low = reading;
    }
    previous = reading.at;
  }
  return jumps;
}

const dayKey = (deviceId: string, at: number) => deviceId + "|" + new Date(at).toISOString().slice(0, 10);

/** Every automatic marker the facts show, oldest first: at most one per device per day, none on first sighting. */
export function autoMarkers(facts: Fact[]): AutoMarker[] {
  const sorted = [...facts].sort((a, b) => a.at - b.at);
  const found: AutoMarker[] = [];
  const marker = (deviceId: string, at: number, kind: MarkerKind, from: string | null = null, to: string | null = null,
    previousDeviceId: string | null = null) => found.push({ deviceId, at, kind, from, to, previousDeviceId, automatic: true });

  const firmware = new Map<string, string>();
  const identity = new Map<string, string>();
  const goneAt = new Map<string, number>();
  for (const fact of sorted) {
    if (fact.kind === "sw_version") {
      const before = firmware.get(fact.deviceId);
      if (before && fact.value && before !== fact.value) marker(fact.deviceId, fact.at, "firmware", before, fact.value);
      if (fact.value) firmware.set(fact.deviceId, fact.value);
    } else if (fact.kind === "present") {
      if (fact.value === "0") goneAt.set(fact.deviceId, fact.at);
      else goneAt.delete(fact.deviceId);
    } else if (fact.kind === "identity") {
      const first = !identity.has(fact.deviceId);
      identity.set(fact.deviceId, fact.value);
      if (!first || !fact.value) continue;
      // A twin with the same name and area that went within the window: the most recent one.
      const twin = [...goneAt].filter(([id, at]) => id !== fact.deviceId && identity.get(id) === fact.value &&
        fact.at - at <= readdWindow).sort((a, b) => b[1] - a[1])[0];
      if (twin) {
        marker(fact.deviceId, fact.at, "readded", null, null, twin[0]);
        goneAt.delete(twin[0]);
      }
    }
  }
  const battery = new Map<string, { at: number; level: number }[]>();
  for (const fact of sorted) if (fact.kind === "battery") {
    const level = Number(fact.value);
    if (Number.isFinite(level)) battery.set(fact.deviceId, [...(battery.get(fact.deviceId) ?? []), { at: fact.at, level }]);
  }
  for (const [deviceId, readings] of battery) {
    for (const jump of batteryJumps(readings)) marker(deviceId, jump.at, "battery", String(jump.from), String(jump.to));
  }
  const seen = new Set<string>();
  return found.sort((a, b) => a.at - b.at).filter(item => {
    const key = dayKey(item.deviceId, item.at);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The name and area a device is recognised by when it's paired again. */
export function identityOf(device: { name?: string | null; name_by_user?: string | null; area_id?: string | null }) {
  const name = (device.name_by_user || device.name || "").trim().toLocaleLowerCase();
  return name ? name + "\u0001" + (device.area_id ?? "") : "";
}
