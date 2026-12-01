import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";

fs.mkdirSync(path.dirname(config.dbPath), { recursive: true });

export const db = new DatabaseSync(config.dbPath);

db.exec(`
  PRAGMA foreign_keys = ON;
  PRAGMA journal_mode = WAL;

  CREATE TABLE IF NOT EXISTS events (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL,
    date        TEXT NOT NULL,           -- YYYY-MM-DD
    start_time  TEXT NOT NULL,           -- HH:MM (24h)
    end_time    TEXT,                    -- HH:MM (24h), optional
    address     TEXT NOT NULL,
    room_number TEXT,
    free_items  TEXT NOT NULL DEFAULT '[]', -- JSON array of strings
    description TEXT NOT NULL DEFAULT '',
    thumbnail   TEXT,                    -- filename inside the upload dir
    latitude    REAL,                    -- from the address, or sent by the client
    longitude   REAL,
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_events_date ON events (date, start_time);

  CREATE TABLE IF NOT EXISTS event_pictures (
    id         TEXT PRIMARY KEY,
    event_id   TEXT NOT NULL REFERENCES events (id) ON DELETE CASCADE,
    filename   TEXT NOT NULL,
    position   INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_event_pictures_event ON event_pictures (event_id, position);

  -- Logins (see auth.ts). An account is made the first time a username logs in.
  CREATE TABLE IF NOT EXISTS users (
    id            TEXT PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,  -- lowercase
    password_hash TEXT NOT NULL,         -- scrypt$<salt>$<hash>
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL,
    last_seen_at  TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,         -- sha256 of the cookie's token; the token itself isn't stored
    user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
`);

// Databases created before these columns existed get them added.
const eventColumns = new Set(
  (db.prepare("PRAGMA table_info(events)").all() as { name: string }[]).map((c) => c.name),
);
const addedColumns: [string, string][] = [
  ["latitude", "REAL"],
  ["longitude", "REAL"],
  ["instagram_account", "TEXT"], // Instagram username the event came from, if any
  ["instagram_post_url", "TEXT"], // that post's permalink
  // The user who added the event (null: added before logins existed, or by the scraper). When the
  // user is deleted (auth.ts: once none of their events is upcoming), their past events stay.
  ["owner_id", "TEXT REFERENCES users (id) ON DELETE SET NULL"],
  ["rsvp_url", "TEXT"], // where to RSVP / register, if anywhere
  ["source_url", "TEXT"], // a link to where the event was announced (any site), added by hand
  ["source_screenshot", "TEXT"], // filename (upload dir) of the screenshot it was added from
];
for (const [column, type] of addedColumns) {
  if (!eventColumns.has(column)) db.exec(`ALTER TABLE events ADD COLUMN ${column} ${type}`);
}
db.exec("CREATE INDEX IF NOT EXISTS idx_events_owner ON events (owner_id, date)");
// Briefly, events stored their Instagram post's timestamp; the post's URL replaced it.
if (eventColumns.has("instagram_posted_at")) db.exec("ALTER TABLE events DROP COLUMN instagram_posted_at");

/** Run `fn` inside a SQLite transaction (node:sqlite has no built-in helper). */
export function transaction<T>(fn: () => T): T {
  db.exec("BEGIN");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
