"""Replay only the minimized trace. No dependency on Harness or original logs."""

import argparse
import csv
import json
import os
from collections import Counter
from pathlib import Path
from statistics import median

READS = {"read", "read_image", "glob", "grep", "web_fetch", "web_search"}
MODES = (
    "visible",
    "reads",
    "foreground",
    "jobs",
    "combined",
    "capped",
    "barriers",
    "short",
    "media",
    "jobsBound",
    "jobs120",
    "producer20",
    "output",
    "literal",
    "images",
    "predicted",
    "signal",
    "model10",
)
IMAGES = ("output", "literal", "images", "predicted", "signal")
TRUST = {
    "visible": 1,
    "reads": 2,
    "foreground": 3,
    "combined": 3,
    "capped": 3,
    "barriers": 3,
    "short": 3,
}


def require(ok):
    if not ok:
        raise ValueError("Inconsistent trace timing or invalid schema")


def batches(calls):
    # Components of intersecting intervals, preserving native concurrency.
    group, stop = [], -1
    for c in sorted(calls, key=lambda c: c["start"]):
        if group and c["start"] >= stop:
            yield group
            group = []
        group.append(c)
        stop = max(stop, c["end"])
    if group:
        yield group


def disjoint(calls):
    points = sorted({c[k] for c in calls for k in ("start", "end")})
    for left, right in zip(points, points[1:]):
        active = [c for c in calls if c["start"] < right and c["end"] > left]
        if active:
            yield right - left, active


def guarded(c):
    return "approval" in c or bool(c.get("guard"))


def movable(c, level):
    if not c["ok"] or guarded(c):
        return False
    if c["kind"] in READS:
        return level >= 2 or (level == 1 and c.get("visible", False))
    return level >= 3 and c["kind"] == "bash" and c.get("done") and not c["bg"] and c["group"] != "poll"


def eligible_image(prev, s, mode):
    if not prev or not s["plain"] or not s["calls"]:
        return False
    if not any(c["kind"] == "bash" and c["ok"] and not c.get("bg") for c in prev["calls"]):
        return False
    if mode == "predicted" and not s.get("exact"):
        return False
    if mode == "signal" and not prev.get("imageSignal"):
        return False
    return all(
        c["kind"] == "read_image"
        and c["ok"]
        and not guarded(c)
        and (
            mode in ("images", "predicted", "signal")
            or c.get("previous")
            or (mode == "literal" and c.get("argument"))
        )
        for c in s["calls"]
    )


def duration(c):
    return c["end"] - c["start"]


def measure(t):
    """Wall-time ledger with no double counting across calls, tools or jobs."""
    out = Counter()
    stop = 0
    launched = {}
    first = set()
    for i, s in enumerate(t["steps"]):
        require(stop <= s["start"] <= s["modelEnd"] <= s["end"] <= t["ms"])
        stop = s["end"]
        out["model"] += s["modelEnd"] - s["start"]
        out["steps"] += 1
        out["image_signals"] += int(s.get("imageSignal", False))
        out["path_guesses"] += int(bool(s.get("guesses")))
        for m in IMAGES:
            if i and eligible_image(t["steps"][i - 1], s, m):
                out["pairs_" + m] += 1
        for c in s["calls"]:
            require(s["modelEnd"] <= c["start"] <= c["end"] <= stop)
            out["calls"] += 1
            out["raw"] += duration(c)
            out["tool_" + c["kind"]] += 1
            out["repeated_shell"] += int(c.get("again", False))
            out["errors"] += int(not c["ok"])
            out["approvals"] += int("approval" in c)
        for group in batches(s["calls"]):
            if len(group) > 1:
                require(
                    all(
                        c["kind"] not in ("bash", "job_output", "wait_agent") and "approval" not in c
                        for c in group
                    )
                )
            for span, active in disjoint(group):
                out["tools"] += span
                kinds = {c["kind"] for c in active}
                if len(kinds) > 1:
                    out["wall_mixed"] += span
                    continue
                c = active[0]
                kind = c["kind"]
                if kind == "bash" and "job" in c:
                    require(c["start"] <= c["j0"] <= c["end"] and c["j1"] >= c["j0"])
                    work = min(c["end"], c["j1"]) - c["j0"]
                    approval = c.get("approval", 0)
                    require(work + approval <= span)
                    out["wall_approval"] += approval
                    out["wall_shell_init"] += span - work - approval
                    out["wall_running"] += work
                    out["running_" + c["group"]] += work
                    if c.get("bg"):
                        require(c["job"] not in launched)
                        launched[c["job"]] = c
                        out["bg"] += 1
                        out["bg_running"] += work
                    else:
                        out["fg_running"] += work
                        if work >= 5000:
                            out["slow_fg"] += 1
                            out["slow_fg_ms"] += work
                else:
                    out["wall_" + kind] += span
                if kind == "job_output" and c.get("wait"):
                    job = launched.get(c.get("target"))
                    out["waiting_polls"] += 1
                    if job:
                        require(job["j1"] == c["finish"] and job["end"] <= c["start"])
                        out["wait_" + job["group"]] += span
                        if job["job"] not in first:
                            first.add(job["job"])
                            out["collected"] += 1
                            out["quick"] += int(c["start"] - job["end"] <= 10000)
                        if c["finish"] > c["end"]:
                            out["timeout"] += span
                        elif c["finish"] > c["start"]:
                            out["terminal"] += c["finish"] - c["start"]
                            out["joined"] += 1
    out["host"] = t["ms"] - out["tools"] - out["model"]
    require(out["host"] >= 0 and sum(v for k, v in out.items() if k.startswith("wall_")) == out["tools"])
    return out


def replay(t, mode):
    # lead is the time by which the rewritten trace is ahead of the recorded clock.
    require(mode in MODES or mode == "baseline")
    lead, launches, barrier = 0, {}, 0
    for i, s in enumerate(t["steps"]):
        model = s["modelEnd"] - s["start"]
        window = min(model, {"capped": 10000, "short": 2000}.get(mode, model))
        launch_window = window
        if mode == "model10":
            lead += model // 10
        if mode in IMAGES and i and eligible_image(t["steps"][i - 1], s, mode):
            lead += model
        for group in batches(s["calls"]):
            c = group[0]
            # Never move through an opaque group, a wait, or a permissions check.
            media_only = (
                mode == "media" and len(group) == 1 and c.get("group") == "media" and movable(c, 3)
            )
            if media_only or all(movable(v, TRUST.get(mode, 0)) for v in group):
                work = (
                    c["j1"] - c["j0"]
                    if c["kind"] == "bash"
                    else max(v["end"] for v in group) - c["start"]
                )
                saved = min(work, window)
                lead += saved
                window -= saved
            else:
                window = 0
            if mode == "producer20" and c.get("done") and not c["bg"] and c["group"] == "media":
                lead += (c["j1"] - c["j0"]) // 5
            if c.get("bg"):
                extra = 0
                if c.get("done") and c["ok"] and not guarded(c) and c["group"] != "poll":
                    if (
                        mode in ("combined", "jobs", "capped", "barriers", "short")
                        and c is s["calls"][0]
                    ):
                        extra = launch_window
                    elif mode in ("jobs120", "jobsBound"):
                        limit = max(lead, barrier) if mode == "jobsBound" else lead
                        extra = min(120000, max(0, c["start"] - limit))
                if mode == "producer20" and c["group"] == "media" and c.get("done"):
                    extra = (c["j1"] - c["j0"]) // 5
                launches[c["job"]] = lead + extra
            if c["kind"] == "job_output" and c.get("wait") and "finish" in c:
                # Retain intermediate timeouts and the original call order. A terminal
                # wait cannot finish before the job or save more than its blocked part.
                finish = c["finish"]
                if finish <= c["end"]:
                    blocked = max(0, finish - c["start"])
                    slack = max(0, c["start"] - finish)
                    lead = min(lead + blocked, launches.get(c.get("target"), 0) + slack)
                    launches[c.get("target")] = min(lead, launches.get(c.get("target"), 0))
            if any(v["kind"] not in READS or not v["ok"] or guarded(v) for v in group):
                barrier = max(v["end"] for v in group)
            if mode == "barriers" and (c["kind"] == "wait_agent" or "approval" in c):
                lead = 0
        require(0 <= lead <= s["end"])
    return lead


def per_turn(t):
    out = measure(t)
    require(replay(t, "baseline") == 0)
    record = dict(
        turn=t["id"], session=t["session"], ms=t["ms"], single=int(t["single"]), repeat=int(t["repeat"])
    )
    record.update(out)
    record.update({"gate_" + k: int(v) for k, v in t["gate"].items()})
    record.update({m: replay(t, m) for m in MODES})
    return record


def summarize(rows):
    total = sum(r["ms"] for r in rows)
    sums = Counter()
    for r in rows:
        sums.update(r)
    sums.pop("turn", None)
    sums.pop("session", None)
    stats = {}
    for key in MODES:
        pairs = [(r[key], r["ms"]) for r in rows]
        stats[key] = dict(
            ms=sums[key],
            pct=round(100 * sums[key] / max(total, 1), 3),
            median=median(x for x, y in pairs) if pairs else 0,
            any=sum(x > 0 for x, y in pairs),
            sec1=sum(x >= 1000 for x, y in pairs),
            sec5=sum(x >= 5000 for x, y in pairs),
            sec30=sum(x >= 30000 for x, y in pairs),
            useful=sum(x >= 1000 and x * 10 >= y for x, y in pairs),
            strong=sum(x >= 5000 and x * 10 >= y for x, y in pairs),
            sessions=len({r["session"] for r in rows if r[key] >= 5000 and r[key] * 10 >= r["ms"]}),
        )
    return dict(
        n=len(rows),
        sessions=len({r["session"] for r in rows}),
        median_ms=median(r["ms"] for r in rows) if rows else 0,
        sums=dict(sums),
        stats=stats,
    )


def analyze(data):
    require(data["schema"] == 1 and data["turns"])
    rows = [per_turn(t) for t in data["turns"]]
    totals = Counter()
    for r in rows:
        totals[r["session"]] += r["ms"]
    heavy = totals.most_common(1)[0][0]
    results = dict(
        audit=data["audit"],
        heavy=heavy,
        all=summarize(rows),
        outside=summarize([r for r in rows if r["session"] != heavy]),
        unique=summarize([r for r in rows if not r["repeat"]]),
        withTools=summarize([r for r in rows if r.get("calls")]),
    )
    return rows, results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("sample", type=Path)
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    from extract import check_minimized

    data = json.loads(args.sample.read_text())
    check_minimized(data)
    rows, results = analyze(data)
    here = Path(__file__).resolve().parent
    if args.directory.resolve() == here:
        parser.error("Choose an output directory separate from the source template")
    args.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (args.directory / "summary.json").open("w") as f:
        json.dump(results, f, indent=2, sort_keys=True)
    template = (here / "report.html").read_text(encoding="utf-8")
    minimized = dict(rows=rows, audit=results["audit"], heavy=results["heavy"])
    html = template.replace("__MINIMIZED_DATA__", json.dumps(minimized).replace("<", r"\u003c"))
    (args.directory / "report.html").write_text(html, encoding="utf-8")
    keys = list(dict.fromkeys(k for r in rows for k in r))
    with (args.directory / "turns.csv").open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=keys, restval=0)
        writer.writeheader()
        writer.writerows(rows)
