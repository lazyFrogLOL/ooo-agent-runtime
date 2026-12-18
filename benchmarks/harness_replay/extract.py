"""Offline v4 trace minimization. No shell evaluation, tool execution, or network."""

import argparse
from collections import Counter
import datetime
import json
import os
from pathlib import Path
import re
import subprocess

HERE = Path(__file__).resolve().parent
KINDS = set(
    "bash job_output read read_image grep glob web_search web_fetch "
    "wait_agent edit write spawn_agent".split()
)
GROUPS = {"inspect", "media", "desktop", "network", "poll", "other"}
GATES = {"hints", "match", "manifest", "search", "scope", "test", "testCommands"}


def group(command):
    # Only labels for aggregate attribution. These heuristics confer NO permission.
    if re.fullmatch(
        r"\s*(?:ls|pwd|cat|tail|head|wc|du|stat|file|realpath|which|shasum)"
        r"(?:[ \t]+[\w.\-/ :]+)?\s*",
        command,
    ):
        return "inspect"
    if re.search(r"\b(?:sleep|poll|wait|until)\b", command):
        return "poll"
    if re.search(r"\b(?:osascript|screencapture|playwright|puppeteer|cliclick)\b", command):
        return "desktop"
    if re.search(r"(?i)\b(?:ffmpeg|ffprobe|remotion|tts|render|mp4|mp3|wav)\b", command):
        return "media"
    if re.search(r"\b(?:scp|rsync|curl|wget|ssh|git clone|pip install|npm install)\b", command):
        return "network"
    return "other"


def decode(data):
    try:
        v = json.loads(data.get("arguments") or "{}")
        return v if isinstance(v, dict) else {}
    except (TypeError, ValueError):
        return {}


def text_only(blocks):
    return "\n".join(b.get("text", "") for b in blocks if b.get("type") == "text")


def image_paths(text):
    # An offline string signal only. Do not stat/open/resolve or echo these paths.
    return set(re.findall(r"(?i)(?<![\w./-])/(?:[\w.-]+/)+[\w.-]+\.(?:png|jpe?g|webp)(?![\w.-])", text))


def collect(events, session, cwd, counts, turns, gate, prompts, days):
    jobs, approved, decisions = {}, {}, {}
    for r in events:
        d = r["data"]
        if r["type"] == "job/settled" and d.get("kind") == "bash":
            jobs[d["jobId"]] = d
        if r["type"] == "approval/asked":
            approved[d.get("callId")] = (d["id"], r["time"])
        if r["type"] == "approval/decided":
            decisions[d["id"]] = r["time"]
    by_call = {j["toolCall"]["callId"]: j for j in jobs.values()}
    local = {k: i + 1 for i, k in enumerate(jobs)}
    block = None
    for r in events:
        if r["type"] == "turn/start":
            if block is not None:
                counts["unfinished"] += 1
            block = []
        if block is None:
            continue
        block.append(r)
        if r["type"] != "turn/end":
            continue
        origin = block[0]["time"]
        wall = r["time"] - origin
        users = [
            e
            for e in block
            if e["type"] == "user/message" and e["data"].get("source", {}).get("kind") == "user"
        ]
        completed = r["data"]["reason"]["kind"] == "completed"
        if not users or not completed:
            counts[
                ("direct" if users else "automatic") + ("_completed" if completed else "_incomplete")
            ] += 1
            block = None
            continue
        counts["direct_completed"] += 1
        blocks = users[0]["data"]["content"]
        text = text_only(blocks)
        single = len(users) == 1 and len(blocks) == 1 and blocks[0]["type"] == "text"
        probe = {"text": text if single else "", "cwd": cwd, "calls": []}
        gate.append(probe)
        token = "".join(text_only(e["data"]["content"]).strip() for e in users)
        days.append(datetime.date.fromtimestamp(origin / 1000))
        steps = []
        turn = dict(id=len(turns) + 1, session=session, ms=wall, steps=steps, single=single)
        turn["repeat"] = bool(token and token in prompts)
        prompts.add(token)
        turns.append(turn)
        step = None
        prev = command_text = ""
        guessed = set()
        commands_seen = set()
        partial = []
        results = {}
        seen = set()
        for e in block:
            kind, d, tm = e["type"], e["data"], e["time"] - origin
            if kind == "step/start":
                step = dict(start=tm, modelEnd=tm, calls=[], plain=True)
                steps.append(step)
                partial, results = [], {}
            elif kind == "assistant/message" and step is not None:
                step["modelEnd"] = tm
                if any(
                    b["type"] == "text" and b.get("text", "").strip() for b in d["message"]["content"]
                ):
                    step["plain"] = False
            elif kind in ("user/message", "agent/inbox/spliced", "llm/retry") and step is not None:
                step["plain"] = False
            elif kind == "tool/call" and step is not None:
                partial.append((d, tm))
            elif kind == "tool/result" and step is not None:
                msg = d["message"]
                results[msg["toolCallId"]] = (msg, tm)
            elif kind == "step/end" and step is not None:
                step["end"] = tm
                outputs, commands, actual, signals = [], [], [], []
                for data, start in partial:
                    call = data["callId"]
                    if call not in results:
                        raise ValueError("Missing tool result within step")
                    msg, end = results[call]
                    args = decode(data)
                    name = data["name"] if data["name"] in KINDS else "other"
                    if name in ("grep", "web_fetch", "bash"):
                        probe["calls"].append(dict(name=name, args=args))
                    row = dict(kind=name, start=start, end=end, ok=not msg.get("isError", False))
                    step["calls"].append(row)
                    if row["ok"]:
                        outputs.append(text_only(msg.get("content", [])))
                    if call in approved:
                        key, asked = approved[call]
                        row["approval"] = max(
                            0,
                            min(end, decisions.get(key, origin + end) - origin)
                            - max(start, asked - origin),
                        )
                    if args.get("sandbox_permissions") or args.get("justification"):
                        row["guard"] = True
                    if name in ("read", "read_image"):
                        path = args.get("file_path")
                        if isinstance(path, str) and len(path) >= 4:
                            if name == "read_image":
                                actual.append(path)
                            row["previous"] = path in prev
                            row["argument"] = path in command_text
                            row["visible"] = (
                                row["previous"] or row["argument"] or path in text or path in seen
                            )
                            if row["ok"]:
                                seen.add(path)
                    if name == "bash":
                        command = args.get("command")
                        row["group"] = group(command if isinstance(command, str) else "")
                        if row["ok"] and isinstance(command, str):
                            commands.append(command)
                            row["again"] = command in commands_seen
                            commands_seen.add(command)
                        j = by_call.get(call)
                        if j:
                            row.update(
                                job=local[j["jobId"]],
                                j0=j["startedAt"] - origin,
                                j1=j["finishedAt"] - origin,
                                done=j["status"] == "completed",
                                bg=bool(args.get("run_in_background")) or j["finishedAt"] > origin + end,
                            )
                            if (
                                row["ok"]
                                and row["done"]
                                and not row["bg"]
                                and not row.get("guard")
                                and "approval" not in row
                                and isinstance(command, str)
                            ):
                                signals.extend((command, outputs[-1]))
                        else:
                            counts["unresolved_jobs"] += 1
                    if name == "job_output":
                        key = args.get("job_id")
                        row["wait"] = bool(args.get("wait"))
                        if key in jobs:
                            row.update(target=local[key], finish=jobs[key]["finishedAt"] - origin)
                        else:
                            counts["unresolved_polls"] += 1
                step["exact"] = bool(guessed and guessed == set(actual) and len(actual) == len(partial))
                signal = "\n".join(signals)
                step["imageSignal"] = bool(re.search(r"(?i)\.(?:png|jpe?g|webp)\b", signal))
                guessed = image_paths(signal)
                if len(guessed) > 4:
                    guessed = set()
                step["guesses"] = len(guessed)
                counts["unmatched_results"] += len(results) - len(partial)
                prev = "\n".join(outputs)
                command_text = "\n".join(commands)
                step = None
        if step is not None or sum(len(s["calls"]) for s in steps) != sum(
            e["type"] == "tool/call" for e in block
        ):
            raise ValueError("Step boundary mismatch")
        block = None
    if block is not None:
        counts["unfinished"] += 1


def check_minimized(data):
    """Fail closed on any unexpected field, string or nested value."""

    def fields(obj, fields, specials=()):
        if not isinstance(obj, dict) or set(obj) - set(fields.split()) - set(specials):
            raise ValueError("Unexpected field in minimized trace")
        if any(type(v) not in (int, bool) for k, v in obj.items() if k not in specials):
            raise ValueError("Unexpected value in minimized trace")

    fields(data, "schema", ("audit", "turns"))
    fields(
        data["audit"],
        "archives other_version subagent seeded main included_sessions "
        "unresolved_jobs unresolved_polls direct_completed direct_incomplete "
        "automatic_completed automatic_incomplete unfinished unmatched_results",
    )
    for t in data["turns"]:
        fields(t, "id session ms single repeat", ("gate", "steps"))
        fields(t["gate"], " ".join(GATES))
        for s in t["steps"]:
            fields(s, "start modelEnd end plain exact guesses imageSignal", ("calls",))
            for c in s["calls"]:
                fields(
                    c,
                    "start end ok approval guard previous argument visible again "
                    "job j0 j1 done bg wait target finish",
                    ("kind", "group"),
                )
                if c["kind"] not in KINDS | {"other"} or c.get("group", "other") not in GROUPS:
                    raise ValueError("Unexpected category in minimized trace")


def extract(root):
    counts, turns, gate = Counter(), [], []
    prompts, days = set(), []
    paths = sorted(f for f in root.rglob("*.jsonl.zstd") if f.is_file() and not f.is_symlink())
    if not paths:
        raise ValueError("No session archives found")
    env = {"PATH": os.environ["PATH"]}
    for f in paths:
        counts["archives"] += 1
        p = subprocess.run(["zstd", "-qdc"], input=f.read_bytes(), capture_output=True, env=env)
        if p.returncode:
            raise ValueError("Unreadable archive")
        rows = [json.loads(line) for line in p.stdout.splitlines() if line.strip()]
        header = rows[0]
        if header["version"] != 4:
            counts["other_version"] += 1
        elif header.get("delegationDepth") or header.get("origin") == "subagent":
            counts["subagent"] += 1
        elif header.get("isSeeded"):
            counts["seeded"] += 1
        else:
            counts["main"] += 1
            n = len(turns)
            collect(
                rows[1:], counts["main"], header.get("cwd") or "/", counts, turns, gate, prompts, days
            )
            if len(turns) > n:
                counts["included_sessions"] += 1
    p = subprocess.run(
        ["node", "gate.mjs"], input=json.dumps(gate).encode(), cwd=HERE, env=env, capture_output=True
    )
    if p.returncode:
        raise ValueError("Offline policy check failed")
    gates = json.loads(p.stdout)
    if len(gates) != len(turns):
        raise ValueError("Missing gates")
    for turn, item in zip(turns, gates):
        if set(item) != GATES or not all(isinstance(x, int) for x in item.values()):
            raise ValueError("Unexpected gate output")
        turn["gate"] = item
    if days:
        print("Calendar coverage (local only)", min(days), max(days))
    data = dict(schema=1, audit=counts, turns=turns)
    check_minimized(data)
    return data


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("--sessions", type=Path, default=Path.home() / ".dsh" / "sessions")
    args = parser.parse_args()
    os.umask(0o077)
    result = extract(args.sessions)
    with args.output.open("x") as f:
        json.dump(result, f, separators=(",", ":"))
    print(dict(result["audit"]))
