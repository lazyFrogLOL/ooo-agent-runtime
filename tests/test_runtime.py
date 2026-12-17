import asyncio
import unittest

from examples.investment_report import build_graph
from ooo_runtime import EffectClass, Runtime, SchedulerMode, Task, TaskGraph, TaskKind, TaskStatus


def fail(*_):
    raise ValueError("planned failure")


class RuntimeTests(unittest.IsolatedAsyncioTestCase):
    async def test_failed_parent_never_releases_child(self):
        for mode in SchedulerMode:
            for point in ("produce", "spawn"):
                with self.subTest(mode=mode, point=point):
                    parent = Task("first", TaskKind.TOOL, 0)
                    setattr(parent, point, fail)
                    child = Task("child", TaskKind.TOOL, 0, depends_on=[parent.id])
                    graph = TaskGraph()
                    graph.add(parent, child)
                    with self.assertRaisesRegex(ValueError, "planned failure"):
                        await Runtime().run(graph, mode)
                    self.assertEqual(parent.status, TaskStatus.FAILED)
                    self.assertIsNone(parent.result)
                    self.assertNotIn(child, graph.ready())
                    self.assertEqual(child.status, TaskStatus.PENDING)

    async def test_siblings_are_drained_before_failure_escapes(self):
        for mode in (SchedulerMode.OUT_OF_ORDER, SchedulerMode.PARALLEL_JOIN):
            graph = TaskGraph()
            broken = Task("first", TaskKind.TOOL, 0, spawn=fail)
            write = Task("write", TaskKind.TOOL, .025, effect=EffectClass.IRREVERSIBLE)
            graph.add(broken, write)
            rt = Runtime(time_scale=1)
            with self.assertRaises(ValueError):
                await rt.run(graph, mode)
            self.assertEqual(write.status, TaskStatus.CANCELLED)
            await asyncio.sleep(.05)
            self.assertEqual(rt.commits, [])

    async def test_same_tick_failure_stops_sibling_before_produce(self):
        for mode in (SchedulerMode.OUT_OF_ORDER, SchedulerMode.PARALLEL_JOIN):
            with self.subTest(mode=mode):
                graph = TaskGraph()
                broken = Task("first", TaskKind.TOOL, 0, spawn=fail)
                write = Task("write", TaskKind.TOOL, 0, effect=EffectClass.IRREVERSIBLE)
                effects = []
                write.produce = lambda: effects.append("write")
                graph.add(broken, write)
                rt = Runtime()
                with self.assertRaisesRegex(ValueError, "planned failure"):
                    await rt.run(graph, mode)
                self.assertEqual(effects, [])
                self.assertEqual(rt.commits, [])
                self.assertEqual(write.status, TaskStatus.CANCELLED)

    async def test_external_cancel_drains_children(self):
        for mode in (SchedulerMode.OUT_OF_ORDER, SchedulerMode.PARALLEL_JOIN):
            graph = TaskGraph()
            write = Task("write", TaskKind.TOOL, 100, effect=EffectClass.IRREVERSIBLE)
            graph.add(write)
            rt = Runtime(time_scale=1)
            run = asyncio.create_task(rt.run(graph, mode))
            for _ in range(10):
                await asyncio.sleep(0)
                if write.start is not None:
                    break
            self.assertIsNotNone(write.start)
            run.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await run
            self.assertEqual(write.status, TaskStatus.CANCELLED)
            self.assertEqual(graph.running_count(), 0)
            self.assertFalse(rt.commits)

    async def test_spawn_batch_is_atomic(self):
        for mode in SchedulerMode:
            graph = TaskGraph()
            new = Task("new", TaskKind.TOOL, 0)
            parent = Task("parent", TaskKind.TOOL, 0, spawn=lambda _: [new, new])
            graph.add(parent)
            with self.assertRaisesRegex(ValueError, "duplicate"):
                await Runtime().run(graph, mode)
            self.assertEqual(graph.order, [parent.id])
            self.assertEqual(parent.status, TaskStatus.FAILED)

    async def test_reason_queue_does_not_start_on_failure(self):
        for mode in SchedulerMode:
            graph = TaskGraph()
            broken = Task("bad", TaskKind.REASON, 0, spawn=fail)
            pending = Task("later", TaskKind.REASON, 0)
            graph.add(broken, pending)
            with self.assertRaises(ValueError):
                await Runtime().run(graph, mode)
            self.assertEqual(pending.status, TaskStatus.PENDING)
            self.assertIsNone(pending.start)

    async def test_all_modes_support_dynamic_forward_references(self):
        for mode in SchedulerMode:
            graph = build_graph()
            result = await Runtime(time_scale=.001).run(graph, mode)
            self.assertEqual(len(result.tasks), 12)
            self.assertEqual(len(result.commits), 1)
            for task in result.tasks:
                for dependency in task.depends_on:
                    self.assertLessEqual(graph.tasks[dependency].end, task.start)
