import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Fact, FactKind } from "./markers.ts";

export type Availability = "available" | "unavailable" | "unknown";
/**
 * `connectivity` is 1 for a device's connectivity binary_sensor (#214): cloud integrations such as Tado report a
 * device going offline there (off) while its other entities stay available, so the device is judged by it.
 */
export type Mapping = { deviceId: string | null; bridgeId: string | null; label: string | null; connectivity: 0 | 1 };
export type Observation = Mapping & {
  entityId: string;
  sourceAt: number | null;
  receivedAt: number;
  availability: Availability;
};
export type Event = Observation & {
  id: number;
  at: number;
  origin: "snapshot" | "state_change" | "coverage_gap";
  mappingAt: number | null;
};

export const noMapping: Mapping = { deviceId: null, bridgeId: null, label: null, connectivity: 0 };

const sameMapping = (a: Mapping, b: Mapping) => a.deviceId === b.deviceId && a.bridgeId === b.bridgeId &&
  a.label === b.label && (a.connectivity ?? 0) === (b.connectivity ?? 0);

/**
 * A device's availability from its entities' latest events. A device with a connectivity sensor is judged by that
 * sensor alone; any other device is available while any of its entities is.
 */
export function aggregate(members: Iterable<Pick<Event, "availability" | "connectivity">>): Availability {
  const all = [...members];
  const sensors = all.filter(event => event.connectivity);
  const judged = sensors.length ? sensors : all;
  let unknown = judged.length === 0;
  for (const event of judged) {
    if (event.availability === "available") return "available";
    if (event.availability === "unknown") unknown = true;
  }
  return unknown ? "unknown" : "unavailable";
}

/**
 * Home Assistant labels that configure the add-on (#215), by label ID: Home Assistant makes the ID from the name, so
 * a label named "homecontrol_wall_switch" or "HomeControl wall switch" both work. On a device or on an entity.
 */
export const wallSwitchLabel = "homecontrol_wall_switch";
export const ignoreLabel = "homecontrol_ignore";
export const addonLabels: readonly string[] = [wallSwitchLabel, ignoreLabel];
export type LabelScope = "device" | "entity";
export type Labelled = { scope: LabelScope; id: string; label: string };

export class History {
  readonly sourceId: string;
  private db: DatabaseSync;
  private retention: number;

  constructor(path: string, retentionDays: number, endpoint?: string, { readOnly = false } = {}) {
    this.retention = retentionDays * 86_400_000;
    this.db = new DatabaseSync(path, { readOnly });
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (readOnly) {
      try {
        const source = this.db.prepare("SELECT id FROM source WHERE slot=1").get() as { id: string } | undefined;
        if (!source) throw new Error("Start the Home Assistant recorder first");
        this.sourceId = source.id;
      } catch (error) {
        this.db.close();
        throw error;
      }
      return;
    }
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS source (
        slot INTEGER PRIMARY KEY CHECK (slot=1), id TEXT NOT NULL,
        endpoint TEXT, confirmed INTEGER, prunedBefore INTEGER, connected INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, entityId TEXT NOT NULL,
        at INTEGER NOT NULL, receivedAt INTEGER NOT NULL, sourceAt INTEGER,
        origin TEXT NOT NULL, availability TEXT NOT NULL,
        deviceId TEXT, bridgeId TEXT, label TEXT, mappingAt INTEGER, connectivity INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_entity_at ON events(entityId, at, id);
      CREATE INDEX IF NOT EXISTS events_at ON events(at, id);
      CREATE TABLE IF NOT EXISTS facts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, deviceId TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS facts_device ON facts(deviceId, kind, at, id);
      CREATE TABLE IF NOT EXISTS labels (
        scope TEXT NOT NULL, id TEXT NOT NULL, label TEXT NOT NULL, PRIMARY KEY (scope, id, label)
      ) STRICT;
    `);
    const columns = this.db.prepare("PRAGMA table_info(events)").all() as { name: string }[];
    if (!columns.some(column => column.name === "connectivity")) {
      this.db.exec("ALTER TABLE events ADD COLUMN connectivity INTEGER NOT NULL DEFAULT 0");
    }
    this.db.prepare("INSERT OR IGNORE INTO source(slot,id,endpoint) VALUES(1,?,?)").run(randomUUID(), endpoint ?? null);
    const source = this.db.prepare("SELECT id, endpoint FROM source WHERE slot=1").get() as { id: string; endpoint: string | null };
    if (endpoint && source.endpoint && source.endpoint !== endpoint) {
      this.db.close();
      throw new Error("The database already belongs to another Home Assistant endpoint");
    }
    if (endpoint && !source.endpoint) this.db.prepare("UPDATE source SET endpoint=? WHERE slot=1").run(endpoint);
    this.sourceId = source.id;
  }

  close() { this.db.close(); }

  private transaction(work: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private latest(entityId: string): Event | undefined {
    return this.db.prepare("SELECT * FROM events WHERE entityId=? ORDER BY at DESC,id DESC LIMIT 1").get(entityId) as Event | undefined;
  }

  private current(): Event[] {
    return this.db.prepare(`
      SELECT e.* FROM events e JOIN (
        SELECT entityId, max(id) id FROM events GROUP BY entityId
      ) latest ON e.id=latest.id
    `).all() as Event[];
  }

  private append(event: Omit<Event, "id">) {
    this.db.prepare(`
      INSERT INTO events(entityId,at,receivedAt,sourceAt,origin,availability,deviceId,bridgeId,label,mappingAt,connectivity)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `).run(event.entityId, event.at, event.receivedAt, event.sourceAt, event.origin,
      event.availability, event.deviceId, event.bridgeId, event.label, event.mappingAt, event.connectivity ? 1 : 0);
  }

  private confirm(at: number) {
    this.db.prepare("UPDATE source SET confirmed=max(coalesce(confirmed,?),?), connected=1 WHERE slot=1").run(at, at);
  }

  snapshot(observations: Observation[], at: number) {
    this.transaction(() => {
      const seen = new Set(observations.map(item => item.entityId));
      for (const previous of this.current()) {
        if (!seen.has(previous.entityId) && previous.origin !== "coverage_gap") {
          this.append({ ...previous, at: Math.max(at, previous.at), receivedAt: at,
            sourceAt: null, availability: "unknown", origin: "coverage_gap" });
        }
      }
      for (const observation of observations) {
        this.append({ ...observation, at: Math.max(at, this.latest(observation.entityId)?.at ?? at),
          mappingAt: at, origin: "snapshot" });
      }
      this.confirm(at);
      this.prune(at);
    });
  }

  change(observation: Observation, at: number) {
    this.transaction(() => {
      const previous = this.latest(observation.entityId);
      if (previous && at < previous.at) return;
      if (!previous || previous.availability !== observation.availability ||
          previous.origin === "coverage_gap" || !sameMapping(previous, observation)) {
        const mappingAt = previous && sameMapping(previous, observation) ? previous.mappingAt : observation.receivedAt;
        this.append({ ...observation, at, mappingAt, origin: "state_change" });
      }
      this.confirm(observation.receivedAt);
    });
  }

  /** What's known of a device (firmware, name and area, battery, whether it's there), kept only when it changes. */
  fact(deviceId: string, kind: FactKind, value: string, at: number) {
    const latest = this.db.prepare("SELECT value FROM facts WHERE deviceId=? AND kind=? ORDER BY at DESC,id DESC LIMIT 1")
      .get(deviceId, kind) as { value: string } | undefined;
    if (latest?.value === value) return;
    this.db.prepare("INSERT INTO facts(deviceId,at,kind,value) VALUES(?,?,?,?)").run(deviceId, at, kind, value);
  }

  /** The devices last known to be there. */
  presentDevices(): string[] {
    return (this.db.prepare(`
      SELECT f.deviceId FROM facts f JOIN (SELECT deviceId, max(id) id FROM facts WHERE kind='present' GROUP BY deviceId) latest
      ON f.id=latest.id WHERE f.value='1'
    `).all() as { deviceId: string }[]).map(row => row.deviceId);
  }

  /** Every fact kept, oldest first. A database from before facts were kept has none. */
  facts(): Fact[] {
    try {
      return this.db.prepare("SELECT deviceId,at,kind,value FROM facts ORDER BY at,id").all() as Fact[];
    } catch {
      return [];
    }
  }

  /** Replace which devices or entities carry the add-on's labels, as Home Assistant's registry has them now. */
  setLabels(scope: LabelScope, rows: { id: string; label: string }[]) {
    this.transaction(() => {
      this.db.prepare("DELETE FROM labels WHERE scope=?").run(scope);
      const insert = this.db.prepare("INSERT OR IGNORE INTO labels(scope,id,label) VALUES(?,?,?)");
      for (const row of rows) if (addonLabels.includes(row.label)) insert.run(scope, row.id, row.label);
    });
  }

  /** The devices and entities that carry the add-on's labels. A database from before labels were kept has none. */
  labels(): Labelled[] {
    try {
      return this.db.prepare("SELECT scope,id,label FROM labels ORDER BY scope,id,label").all() as Labelled[];
    } catch {
      return [];
    }
  }

  heartbeat(at: number) {
    this.transaction(() => {
      this.confirm(at);
      this.prune(at);
    });
  }

  gap(receivedAt: number) {
    this.transaction(() => {
      const source = this.db.prepare("SELECT confirmed,connected FROM source WHERE slot=1").get() as {
        confirmed: number | null; connected: number;
      };
      if (!source.connected || source.confirmed === null) return;
      for (const previous of this.current()) {
        if (previous.origin === "coverage_gap") continue;
        this.append({ ...previous, at: Math.max(source.confirmed, previous.at), receivedAt, sourceAt: null,
          availability: "unknown", origin: "coverage_gap" });
      }
      this.db.exec("UPDATE source SET connected=0 WHERE slot=1");
    });
  }

  private prune(at: number) {
    const cutoff = at - this.retention;
    this.db.prepare("UPDATE source SET prunedBefore=max(coalesce(prunedBefore,?),?) WHERE slot=1").run(cutoff, cutoff);
    this.db.prepare(`
      DELETE FROM events WHERE at < ? AND id NOT IN (
        SELECT max(id) FROM events WHERE at < ? GROUP BY entityId
      )
    `).run(cutoff, cutoff);
    this.db.prepare(`
      DELETE FROM facts WHERE at < ? AND id NOT IN (SELECT max(id) FROM facts WHERE at < ? GROUP BY deviceId, kind)
    `).run(cutoff, cutoff);
  }

  read(from: number, to: number): { from: number; events: Event[]; confirmed: number | null; connected: boolean } {
    this.db.exec("BEGIN");
    try {
      const { confirmed, prunedBefore, connected } = this.db.prepare("SELECT confirmed,prunedBefore,connected FROM source WHERE slot=1").get() as {
        confirmed: number | null; prunedBefore: number | null; connected: number;
      };
      const start = Math.max(from, (confirmed ?? to) - this.retention, prunedBefore ?? from);
      const events = this.db.prepare(`
        SELECT * FROM events WHERE (at >= ? AND at < ?) OR id IN (
          SELECT max(id) FROM events WHERE at < ? GROUP BY entityId
        ) ORDER BY at,id
      `).all(start, to, start) as Event[];
      this.db.exec("COMMIT");
      return { from: start, events, confirmed, connected: connected === 1 };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
}
