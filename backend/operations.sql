CREATE TABLE IF NOT EXISTS accounts (
    name TEXT PRIMARY KEY, role TEXT NOT NULL, digest TEXT UNIQUE NOT NULL, otp BLOB,
    last_step INTEGER DEFAULT -1, scope TEXT REFERENCES routers(uuid) ON DELETE CASCADE ON UPDATE CASCADE,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS logins (
    digest TEXT PRIMARY KEY, name TEXT REFERENCES accounts(name) ON DELETE CASCADE,
    expires INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS clients (
    id INTEGER PRIMARY KEY, name TEXT NOT NULL, contact TEXT, address TEXT,
    provider TEXT, installed TEXT, until_date TEXT, tags TEXT, notes TEXT
);
CREATE TABLE IF NOT EXISTS equipment (
    router_id INTEGER PRIMARY KEY REFERENCES routers(id) ON DELETE CASCADE,
    client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
    consent INTEGER DEFAULT 0, approved INTEGER DEFAULT 0, lite INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS cases (
    id INTEGER PRIMARY KEY, client_id INTEGER REFERENCES clients(id) ON DELETE CASCADE,
    router_name TEXT, actor TEXT, stamp INTEGER, note TEXT
);
CREATE TABLE IF NOT EXISTS samples (
    router_id INTEGER REFERENCES routers(id) ON DELETE CASCADE,
    stamp INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY(router_id,stamp)
);
CREATE TABLE IF NOT EXISTS reports (
    id INTEGER PRIMARY KEY, router_id INTEGER REFERENCES routers(id) ON DELETE CASCADE,
    stamp INTEGER, actor TEXT, report TEXT
);
CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT, router_id INTEGER REFERENCES routers(id) ON DELETE CASCADE,
    stamp INTEGER, actor TEXT, reason TEXT, payload BLOB, source_uuid TEXT
);
CREATE TABLE IF NOT EXISTS releases_queue (
    id INTEGER PRIMARY KEY AUTOINCREMENT, router_id INTEGER REFERENCES routers(id) ON DELETE CASCADE,
    stamp INTEGER, actor TEXT, version TEXT, tag TEXT, status TEXT, detail TEXT, changed INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS one_job ON releases_queue(router_id)
    WHERE status IN ('queued','installing','verifying');
CREATE TABLE IF NOT EXISTS support_owners (
    session_id INTEGER PRIMARY KEY REFERENCES support_sessions(id) ON DELETE CASCADE,
    actor TEXT, deadline INTEGER
);

-- Only the receiving server populates this list, before starting its API.
CREATE TABLE IF NOT EXISTS migration_devices (
    router_id INTEGER PRIMARY KEY REFERENCES routers(id) ON DELETE CASCADE,
    received_at TEXT
);

CREATE TABLE IF NOT EXISTS desk_rules(id INTEGER PRIMARY KEY, config TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS desk_alerts(
 id INTEGER PRIMARY KEY AUTOINCREMENT, router_id INTEGER NOT NULL REFERENCES routers(id) ON DELETE CASCADE,
 kind TEXT NOT NULL, label TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER, actor TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS current_alert ON desk_alerts(router_id,kind) WHERE ended IS NULL;
CREATE TABLE IF NOT EXISTS desk_mute(router_id INTEGER PRIMARY KEY REFERENCES routers(id) ON DELETE CASCADE, until_time INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS router_changes(id INTEGER PRIMARY KEY,router_id INTEGER NOT NULL REFERENCES routers(id) ON DELETE CASCADE,stamp INTEGER NOT NULL, detail TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS router_changes_date ON router_changes(router_id,stamp);
CREATE TABLE IF NOT EXISTS temporary_uploads(router_id INTEGER REFERENCES routers(id) ON DELETE CASCADE, name TEXT,stamp INTEGER,PRIMARY KEY(router_id,name));
CREATE INDEX IF NOT EXISTS client_cases_id ON cases(client_id,id);

CREATE INDEX IF NOT EXISTS backup_failures ON event_logs(router_uuid,id) WHERE category='backup';
