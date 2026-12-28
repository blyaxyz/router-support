"""Operational summaries calculated only for devices visible to the current account."""

import json
from collections import defaultdict

from backend.services.telemetry import history


def score(router, now):
    reasons = []

    def deduct(cost, reason):
        reasons.append(dict(cost=cost, reason=reason))

    if router.status == "offline":
        deduct(60, "Нет ответа агента")
    elif router.status == "degraded":
        deduct(30, "Нет SSH")
    fresh = bool(router.sample_at and now - router.sample_at < 300 and router.status != "offline")
    m = router.metrics if fresh and router.metrics else {}
    if m.get("loss", 0) >= 5:
        deduct(15, "Потери от 5%")
    if m.get("cpu", 0) >= 90:
        deduct(10, "Высокая нагрузка CPU")
    if router.ram_mb and m.get("ram", 0) >= 0.9 * router.ram_mb:
        deduct(10, "Мало памяти")
    if m.get("flash", 10000) < 4096:
        deduct(10, "Менее 4 МиБ на overlay")
    if m.get("temp", 0) >= 80:
        deduct(10, "Температура от 80 °C")
    if router.drops >= 3:
        deduct(15, f"Переходов в проблемное состояние за сутки · {router.drops}")
    if not router.last_backup or now - router.last_backup > 604800:
        deduct(5, "Нет копии за неделю")
    fields = ["cpu", "ram", "temp", "loss", "flash"]
    missing = [k for k in fields if k not in m]
    return dict(
        value=max(0, 100 - sum(x["cost"] for x in reasons))
        if len(missing) < 5 or router.status != "online"
        else None,
        missing=missing,
        reasons=reasons,
    )


def incidents(rows):
    groups = defaultdict(list)
    for r in rows:
        groups[r["kind"]].append(r)
    result = []
    for kind, events in groups.items():
        events.sort(key=lambda r: r["started"])
        while events:
            start = events[0]["started"]
            nearby = [e for e in events if e["started"] - start <= 300]
            if len(nearby) < 3:
                events.pop(0)
                continue
            events = events[len(nearby) :]
            hints = []
            for key in ["ip_isp", "ip_city", "ip_region", "agent_version", "model", "reason"]:
                values = {e[key] for e in nearby}
                if len(values) == 1 and next(iter(values)) not in ("", "none", "unknown", None):
                    hints.append(next(iter(values)))
            result.append(
                dict(kind=kind, started=start, devices=[e["uuid"] for e in nearby], hints=hints)
            )
    return sorted(result, key=lambda r: -r["started"])


def connectivity(db, rid, now):
    # Integrate measured WAN rates only between consecutive samples.
    traffic = [0, 0]
    gaps = []
    start = None
    last = None
    coverage = [0, 0]
    points = []
    previous_uptime = None
    last_probe = None
    for row in history(db, rid, now - 30 * 86400):
        stamp = row["stamp"]
        m = json.loads(row["data"])
        uptime = m.get("uptime")
        reboot = previous_uptime is not None and uptime is not None and uptime < previous_uptime
        previous_uptime = uptime
        if reboot:
            last_probe = last = None
        if last and 0 < stamp - last <= 120 and "rx" in m and "tx" in m:
            for i, days in enumerate((1, 30)):
                dt = max(0, stamp - max(last, now - days * 86400))
                traffic[i] += dt * (m["rx"] + m["tx"])
                coverage[i] += dt
        last = stamp
        if "second" not in m or "loss" not in m:
            continue
        if last_probe is not None and m.get("probe") == last_probe:
            continue
        last_probe = m.get("probe")
        if last_probe is not None and uptime is not None:
            stamp -= int(max(0, uptime - last_probe))
        if points and stamp - points[-1]["stamp"] > 600 and start:
            gaps.append([start, points[-1]["stamp"]])
            start = None
        points.append(
            {
                "stamp": stamp,
                "probe": m.get("probe"),
                "second": m["second"],
                "loss": m["loss"],
                "dns_ms": m.get("dns_ms"),
                "dns_ok": m.get("dns_ok"),
                "jitter": m.get("jitter"),
            }
        )
        if m["loss"] == 100 and not m["second"]:
            start = start or stamp
        elif start:
            gaps.append([start, stamp])
            start = None
    if start:
        gaps.append([start, None if now - points[-1]["stamp"] < 600 else points[-1]["stamp"]])
    daily = [p for p in points if p["stamp"] >= now - 86400]
    return dict(
        probes_day=len(daily),
        dual_failures_day=sum(p["loss"] == 100 and not p["second"] for p in daily),
        traffic=traffic,
        coverage=coverage,
        gaps=gaps[-30:][::-1],
        last=points[-1] if points else None,
        addresses=[
            dict(r)
            for r in db.execute(
                "SELECT stamp,detail FROM router_changes WHERE router_id=? AND detail LIKE 'IP %' ORDER BY stamp DESC LIMIT 30",
                (rid,),
            )
        ],
    )
