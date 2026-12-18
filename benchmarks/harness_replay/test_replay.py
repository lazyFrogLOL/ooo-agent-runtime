import json
from pathlib import Path
import subprocess
import tempfile
import unittest

from extract import check_minimized, extract, group, image_paths
from replay import measure, replay, summarize


def call(kind, start, end, **extra):
    return dict(kind=kind, start=start, end=end, ok=True, **extra)


def shell(start, end, **extra):
    row = call("bash", start, end, job=1, j0=start, j1=end, bg=False, done=True, group="media")
    row.update(extra)
    return row


def step(start, model, *calls, **extra):
    return dict(
        start=start,
        modelEnd=model,
        end=max((c["end"] for c in calls), default=model),
        calls=list(calls),
        plain=True,
        **extra,
    )


def turn(*steps):
    return dict(ms=steps[-1]["end"], steps=list(steps))


class Timing(unittest.TestCase):
    def test_parallel_mixed(self):
        t = turn(step(0, 100, call("read", 100, 140), call("read_image", 110, 170)))
        out = measure(t)
        self.assertEqual((out["tools"], out["raw"], out["wall_mixed"]), (70, 100, 30))
        self.assertEqual(replay(t, "baseline"), 0)
        self.assertEqual(replay(t, "reads"), 70)
        self.assertEqual(replay(t, "visible"), 0)

    def test_shared_window(self):
        t = turn(step(0, 40, call("read", 40, 60), call("read", 60, 90)))
        self.assertEqual(replay(t, "reads"), 40)

    def test_barrier(self):
        t = turn(step(0, 50, call("write", 50, 51), call("read", 51, 80)))
        self.assertEqual(replay(t, "combined"), 0)
        t = turn(step(0, 100, shell(100, 200, j0=150, approval=49)))
        self.assertEqual(measure(t)["wall_approval"], 49)
        self.assertEqual(measure(t)["wall_running"], 50)
        self.assertEqual(replay(t, "combined"), 0)

    def test_terminal_absorbs_earlier_gains(self):
        t = turn(
            step(0, 10, shell(10, 12, j1=100, bg=True)),
            step(12, 32, call("read", 32, 52)),
            step(52, 54, call("job_output", 54, 101, target=1, finish=100, wait=True)),
        )
        self.assertEqual(replay(t, "reads"), 0)
        self.assertEqual(replay(t, "combined"), 10)
        self.assertEqual(measure(t)["wall_running"], 2)
        self.assertEqual(measure(t)["terminal"], 46)

    def test_job_timeout_and_guard(self):
        t = turn(
            step(0, 10, shell(10, 12, j1=100, bg=True)),
            step(12, 32, call("job_output", 32, 75, target=1, finish=100, wait=True)),
            step(75, 97, call("job_output", 97, 101, target=1, finish=100, wait=True)),
        )
        self.assertEqual(replay(t, "jobs"), 3)
        self.assertEqual(measure(t)["timeout"], 43)
        self.assertEqual(measure(t)["collected"], 1)
        t["steps"][0]["calls"][0]["guard"] = True
        self.assertEqual(replay(t, "jobs"), 0)

    def test_job_cannot_cross_opaque_call(self):
        t = turn(
            step(0, 50, call("write", 50, 100)),
            step(100, 110, shell(110, 120, bg=True, j1=500)),
            step(120, 160, call("job_output", 160, 501, target=1, finish=500, wait=True)),
        )
        self.assertEqual(replay(t, "jobs120"), 110)
        self.assertEqual(replay(t, "jobsBound"), 10)

    def test_steps_cannot_overlap(self):
        with self.assertRaises(ValueError):
            measure(turn(step(0, 100), step(80, 90)))
        with self.assertRaises(ValueError):
            measure(turn(step(0, 10, shell(10, 20), call("job_output", 12, 22, wait=True))))

    def test_image_selection(self):
        t = turn(
            step(0, 50, shell(50, 100), imageSignal=True),
            step(100, 120, call("read_image", 120, 123, argument=True), exact=True),
        )
        self.assertEqual(replay(t, "output"), 0)
        for m in ["signal", "predicted", "literal", "images"]:
            self.assertEqual(replay(t, m), 20)
        t["steps"][1]["plain"] = False
        self.assertEqual(replay(t, "images"), 0)

    def test_failures_no_motion(self):
        c = call("read", 50, 75, visible=True)
        c["ok"] = False
        self.assertEqual(replay(turn(step(0, 50, c)), "reads"), 0)
        self.assertEqual(replay(turn(step(0, 50, shell(50, 75, group="poll"))), "foreground"), 0)

    def test_thresholds(self):
        from replay import MODES

        rows = [
            dict(dict.fromkeys(MODES, x), ms=y, session=1)
            for x, y in [(5000, 50000), (4999, 6000), (5001, 51000)]
        ]
        st = summarize(rows)["stats"]["reads"]
        self.assertEqual((st["strong"], st["sec5"], st["useful"]), (1, 2, 2))


class Privacy(unittest.TestCase):
    def test_allowlist(self):
        t = turn(step(0, 50, shell(50, 75)))
        t["gate"] = {}
        trace = dict(audit={}, schema=1, turns=[t])
        check_minimized(trace)
        c = t["steps"][0]["calls"][0]
        c["kind"] = "free text"
        with self.assertRaises(ValueError):
            check_minimized(trace)
        c.update(kind="bash", command="hidden")
        with self.assertRaises(ValueError):
            check_minimized(trace)

    def test_paths(self):
        self.assertEqual(image_paths("/tmp/demo.png and page.jpg"), {"/tmp/demo.png"})
        self.assertEqual(group("cat x && touch y"), "other")

    def test_archive_filter_and_real_gate(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp)
            marker = path / "marker"

            def event(kind, time, **data):
                return dict(type=kind, time=time, data=data)

            text = "请在 src/demo.py 中搜索 testToken"
            events = [
                dict(type="session", version=4, cwd="/private/example"),
                event("turn/start", 10),
                event("step/start", 10),
                event(
                    "user/message", 11, source=dict(kind="user"), content=[dict(type="text", text=text)]
                ),
                event("assistant/message", 20, message=dict(content=[])),
                event(
                    "tool/call",
                    21,
                    name="grep",
                    callId="private-id",
                    arguments=json.dumps(dict(path="src/demo.py", pattern="testToken")),
                ),
                event(
                    "tool/result",
                    22,
                    message=dict(
                        toolCallId="private-id",
                        isError=False,
                        content=[dict(type="text", text="touch " + str(marker))],
                    ),
                ),
                event("step/end", 23),
                event("turn/end", 23, reason=dict(kind="completed")),
            ]
            for index, meta in enumerate(
                [{}, dict(origin="subagent"), dict(isSeeded=True), dict(version=3)]
            ):
                lines = [dict(events[0], **meta)] + events[1:]
                raw = "\n".join(map(json.dumps, lines)).encode()
                p = subprocess.run(["zstd", "-qc"], input=raw, capture_output=True, check=True)
                (path / ("file%d.jsonl.zstd" % index)).write_bytes(p.stdout)
            data = extract(path)
            self.assertEqual(len(data["turns"]), 1)
            self.assertEqual(data["turns"][0]["gate"]["match"], 1)
            for secret in ["example", "demo", "testToken", "private-id", "touch", str(marker)]:
                self.assertNotIn(secret, json.dumps(data))
            self.assertFalse(marker.exists())


if __name__ == "__main__":
    unittest.main()
