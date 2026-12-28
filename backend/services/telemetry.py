"""Lossless history for live devices. No changes to the hot inventory queries."""

import json
import time
import zlib

HOUR = 3600
DAY = 24 * HOUR
NETWORK = {"ping", "loss", "jitter", "second", "dns_ms", "dns_ok"}


def compact(database, limit=64):
    now = int(time.time())
    cutoff = (now - DAY) // HOUR * HOUR
    with database.connect() as db:
        db.execute("DELETE FROM sample_archive WHERE stamp<?", (now - 31 * DAY - HOUR,))
        # Avoid scanning every sample on every cycle. At most one hour per
        # router per pass, starting with the oldest active backlog.
        candidates = db.execute("""
            SELECT id, (SELECT min(stamp) FROM samples WHERE router_id=r.id) first,
                   (SELECT stamp FROM samples WHERE router_id=r.id
                    ORDER BY stamp DESC LIMIT 1 OFFSET 19) keep
            FROM routers r WHERE first < ? AND first IS NOT NULL AND keep IS NOT NULL
            AND (first/3600+1)*3600 <= keep ORDER BY first LIMIT ?
        """, (cutoff, limit)).fetchall()
    for rid, first, _ in candidates:
        start = first // HOUR * HOUR
        end = start + HOUR
        with database.connect() as db:
            db.execute("BEGIN IMMEDIATE")
            rows = db.execute(
                "SELECT stamp,data FROM samples WHERE router_id=? AND stamp>=? AND stamp<? ORDER BY stamp",
                (rid, start, end),
            ).fetchall()
            if not rows:
                continue
            # Recheck the retained tail after acquiring the write lock.
            if not db.execute(
                "SELECT 1 FROM samples WHERE router_id=? AND stamp>=? LIMIT 1 OFFSET 19",
                (rid, end),
            ).fetchone():
                continue
            raw = json.dumps([tuple(row) for row in rows], separators=(",", ":")).encode()
            packed = zlib.compress(raw, 3)
            if zlib.decompress(packed) != raw:
                raise ValueError("Invalid telemetry archive")
            db.execute("INSERT INTO sample_archive VALUES(?,?,?)", (rid, start, packed))
            db.execute(
                "DELETE FROM samples WHERE router_id=? AND stamp>=? AND stamp<?", (rid, start, end)
            )


def history(db, rid, since):
    # A single statement reads a consistent snapshot even during compaction.
    rows = db.execute("""
        SELECT stamp,data,0 AS packed FROM samples WHERE router_id=? AND stamp>=?
        UNION ALL
        SELECT stamp,payload,1 FROM sample_archive WHERE router_id=? AND stamp>=?
        ORDER BY stamp
    """, (rid, since, rid, since // HOUR * HOUR))
    for stamp, data, packed in rows:
        if not packed:
            yield {"stamp": stamp, "data": data}
            continue
        for raw_stamp, raw_data in json.loads(zlib.decompress(data)):
            if raw_stamp >= since:
                yield {"stamp": raw_stamp, "data": raw_data}


def probes(rows, since):
    """Deduplicate cached ICMP/DNS probes, allowing uptime to reset on reboot."""
    previous = uptime = None
    for row in rows:
        values = json.loads(row["data"])
        tick = values.get("uptime")
        probe = values.get("probe")
        if tick is not None and uptime is not None and tick < uptime:
            previous = None
        uptime = tick
        if probe is None:
            yield row
            continue
        if previous == probe:
            continue
        previous = probe
        age = max(0, tick - probe) if tick is not None else 0
        measured = row["stamp"] - int(age)
        if measured >= since:
            yield {"stamp": measured, "data": row["data"]}
