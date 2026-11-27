import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Availability = "available" | "unavailable" | "unknown";
export type Mapping = { deviceId: string | null; bridgeId: string | null; label: string | null };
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

export const noMapping: Mapping = { deviceId: null, bridgeId: null, label: null };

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
        deviceId TEXT, bridgeId TEXT, label TEXT, mappingAt INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS events_entity_at ON events(entityId, at, id);
      CREATE INDEX IF NOT EXISTS events_at ON events(at, id);
    `);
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
      INSERT INTO events(entityId,at,receivedAt,sourceAt,origin,availability,deviceId,bridgeId,label,mappingAt)
      VALUES(?,?,?,?,?,?,?,?,?,?)
    `).run(event.entityId, event.at, event.receivedAt, event.sourceAt, event.origin,
      event.availability, event.deviceId, event.bridgeId, event.label, event.mappingAt);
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
          previous.origin === "coverage_gap" || previous.deviceId !== observation.deviceId ||
          previous.bridgeId !== observation.bridgeId || previous.label !== observation.label) {
        const mappingAt = previous && previous.deviceId === observation.deviceId && previous.bridgeId === observation.bridgeId &&
          previous.label === observation.label ? previous.mappingAt : observation.receivedAt;
        this.append({ ...observation, at, mappingAt, origin: "state_change" });
      }
      this.confirm(observation.receivedAt);
    });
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
