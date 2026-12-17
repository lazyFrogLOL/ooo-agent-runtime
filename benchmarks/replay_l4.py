"""Replay the archived L4 fork with one delayed dispatch, keeping node durations fixed."""
import json
from pathlib import Path

root = Path(__file__).resolve().parents[1]


def replay_l4():
    """Hold back just the second lookup. Keep all observed durations fixed."""
    trace = json.loads((root / "benchmarks/dsh-ooo-l4-trace.json").read_text())
    t0 = trace["startedAt"]
    nodes = {t["id"]: t for t in trace["traces"]}
    def start(k):
        return nodes[k]["startedAt"] - t0
    def end(k):
        return nodes[k]["settledAt"] - t0
    def duration(k):
        return end(k) - start(k)
    extra = "analyze-news-call-0"
    continuation = "analyze-news-cont"
    last_fetch = max(end(k) for k in nodes if k.startswith("fetch-"))
    other_reason_end = max(end(k) for k in nodes if k.startswith("analyze-") and k not in {extra, continuation})
    overlap = max(0, min(end(extra), end("fetch-report")) - max(start(extra), start("fetch-report")))
    def finish(launch):
        resume = max(launch + duration(extra), other_reason_end)
        return resume + duration(continuation) + duration("synthesize")
    observed = finish(start(extra))
    assert observed == trace["makespanMs"]
    delayed = finish(max(last_fetch, start(extra)))
    print("L4 milliseconds, fixed-duration counterfactual, no model calls")
    print(dict(actual_start=start(extra), initial_fetches_complete=last_fetch, overlap=overlap,
               actual_total=observed, delayed_total=delayed, delta=delayed - observed))


if __name__ == "__main__":
    replay_l4()
