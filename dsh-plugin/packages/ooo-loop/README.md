---
description: "Experimental dependency-ready DAG driver for DeepSeek Harness."
kind: "package-reference"
---

# @deepseek-ai/dsh-ooo-loop

English | [中文](README.zh.md)

An experimental replacement for the `agentLoop` provider, forked from DeepSeek Harness `0d1f50007f`. Mount this package **instead of**, not alongside, `dsh-agent-loop`. Omit both `dag` and `planner` for ordinary conversation. The two first-turn modes are mutually exclusive.

## Natural-language planning

Use `./ooo plan "task"` to preview, or `./ooo auto --file input.txt "task"` to generate and execute a new graph. A direct preview is local. Other live runs may incur API charges. Use `--mock` for a fixed offline fixture. Separate invocations replan. Add `--json` for a `task_graph` event, or `--graph NEW.json` for a summary without raw tool results. Names and prompts may contain task data.

The plugin accepts `planner: { mode: 'execute', tracePath: 'trace.json', files: ['input.txt'], maxNodes: 16, maxRequests: 17 }`. Use a private, unique trace path per run. Full traces contain raw results. Use `preview` to skip execution. The planner can only reference approved input IDs and reasoning steps. The compiler enforces a single connected acyclic graph and synthesizes read nodes. The model cannot choose tool arguments, grant privileges or change limits.

Conditional inputs belong in `deferredInputs` and cannot be initial dependencies. A worker may use `ooo_expand` to request a leaf check and selected reads. Each batch is validated before dispatch, deduplicates file reads, and reroutes consumers to the resumed parent. A constrained conditional plan can fuse reasoning to reserve room for one check and continuation. The runtime limits calls and nodes, while the model decides whether the condition justifies the read. The entire named file list must be safe to send to your provider.

The default adaptive strategy checks the request and input metadata locally. It can answer in a single call when the task clearly uses all supplied files (at most four and 16 KiB total). Pass `inputBytes` in host integrations. Unknown file sizes, ambiguous input sets and conditional tasks use planning. Choose `--strategy dag` to force planning, or `--strategy direct` to read every approved input and synthesize in one request before validation.

At most one repair may regenerate an invalid proposal. Set `maxRepairs` to 0 to disable it. The scheduler counts planning, repair, checks and continuations against the same request limit, output allowance (`maxOutputTokens`, 8192) and deadline (`timeoutMs`, 120000). Total tokens (`maxTokens`, 32768) include cached inputs and are checked on the provider receipt, so a single call can cross this threshold. Missing usage blocks further calls. A private `failureTracePath` optionally records budget data on failure.

Adaptive direct answers can receive one extra editing node when an explicit Chinese character limit on the full answer or last paragraph is exceeded. The editor sees the draft without rereading inputs. The same budgets apply. Check `lengthCheck` for observed counts. Explicit contracts apply to every route. Set `maxRepairs` to zero to prevent revision. Mandatory failures withhold the answer.

The local cost model can also prepare an early analysis node when its expected overlap pays for another request and merge. Configure `costs`, `contract` and `sources` using the [configuration guide](../../PLANNING.md). Approved HTTPS, GitHub, MCP and trusted Node test sources are bound to immutable IDs. Running trusted tests requires the additional `--allow-tests` flag.

## Configured DAG mode

With `dag`, turn 1 executes the configured graph. Its waking input is claimed and logged once; it triggers the configured task, **not** a natural-language planner. A removed waking input does not execute a graph. Followups and steering queued during the graph are consumed by subsequent ordinary turns, not applied to an in-flight DAG branch.

```yaml
- name: '@deepseek-ai/dsh-ooo-loop'
  config:
    maxParallelToolCalls: 4
    dag:
      tracePath: /tmp/ooo-trace.json
      outputNode: analyze
      nodes:
        - id: fetch
          name: fetch evidence
          kind: tool
          tool: registered_read_tool
          effect: pure
          arguments: {}
        - id: analyze
          name: analyze evidence
          kind: reason
          prompt: Summarize the evidence.
          useInput: true
          spawnTools: [registered_read_tool]
          dependsOn: [fetch]
    agents: []
```

Set `outputNode` to a terminal REASON. Only its last successful continuation is published as a durable Assistant answer, after the full graph and trace write succeed. Omitting it keeps trace-only behavior. Set `useInput: true` to include triggering user messages in a branch and its continuations. Each REASON uses the host's `agent/request` and `prepareCall` route, including reasoning settings and `maxTokens`.

### Tool admission and budgets

- Mark query roots `effect: pure` and list each permitted tool in the REASON's `spawnTools`. Only completed static ancestors visible to the initiating Agent qualify. Visibility is checked again on spawn and dispatch. An empty list disables spawning.
- Any use behind a dependency, with an `operationId` or with effect `idempotent` or `irreversible` reserves that name across the graph. An operation ID is unique within one plan and maps to the stable call ID `ooo:op:<id>`. External systems own cross-run deduplication.
- Legacy graphs lacking all four of `outputNode`, `effect`, `operationId` and `spawnTools` assume root tools are repeatable queries. Annotate these graphs before introducing effects. The runtime trusts the declared classification.
- Defaults are 8 continuation levels per branch and 64 added calls per graph. Configure `maxSpawnDepth` and `maxSpawnedCalls` to change them. Exceeded budgets, duplicate call IDs, non-object JSON arguments and forbidden calls reject the batch.
- Static cycles, unknown dependencies, duplicate node or operation IDs and invalid output nodes fail before dispatch. Each continuation retains its initial instructions and receives arguments and results paired by call and node ID.

## Scheduling and failure behavior

- One REASON runs at a time. Other ready REASON nodes remain pending rather than being placed in an already-started promise chain.
- Tools use the host's live `executionMode` classification and a per-DAG snapshot of `maxParallelToolCalls`. Exclusive tools wait for other tools to settle and hold the tool slot through finalization. An awaiting exclusive tool prevents later ready tools from bypassing its barrier. REASON work may overlap tool execution.
- The standalone `runOutOfOrder(graph, executors, options)` accepts `signal`, a positive-integer `maxParallelTools` (default 10), and a synchronous `toolMode` callback. Direct callers must supply a classifier for non-parallel-safe tools. `effect: 'irreversible'` also requires an exclusive tool slot; this is **not** a transactional commit protocol.
- Failure or cancellation stops new dispatches and drains work that actually started before rejection. Pending nodes remain pending. Drain is cooperative and unbounded: a tool that never settles can still prevent shutdown. External writes already performed are not rolled back.
- A structured tool failure fails its node and blocks dependent work. This version does not support error-recovery edges.
- REASON requests must end with `stop` or `tool-calls`. Missing finish, cancellation, truncation (`max-tokens`), provider errors, and unknown finish reasons fail rather than publish a completed analysis.
- Spawned calls are followed by a continuation. Existing pending dependents are rerouted to that continuation. REASON context contains the completed ancestor cone.

## Testing

Copy this package into `packages/experimental/ooo-loop` in a disposable, dependency-installed Harness checkout at the pinned revision; see [integration instructions](../../README.md). From that host root:

```sh
pnpm exec vitest run --config packages/experimental/ooo-loop/vitest.config.ts
node ./node_modules/typescript/bin/tsc -b packages/experimental/ooo-loop
```

The package config includes all `.spec.ts` files, excludes live-provider `.e2e.ts`, and routes the host testkit's loop/invariant imports to this fork. Retained tests import `@deepseek-ai/dsh-ooo-loop`; the package config resolves both self-imports and host testkit imports to this checkout, not the original loop. Do not substitute the host's broad test command for this config when validating the fork.

- `scheduler.spec.ts`: failure/abort, actual execution slots, bounded tools, exclusive admission, spawn, and deadlock.
- `dag.spec.ts`: executor-boundary tests with mocked external services, argument/tool validation, finish handling, error propagation, and continuation ordering.
- `dag-inbox.spec.ts`: real Cordis services, Agent driver/factory, inbox behavior, and registered tool admission; external model responses are deterministic fixtures.
- Other specs retain coverage of the inherited serial loop.

The review and hardening specs cover branch policies, continuations, cancellation, output settlement and scheduler scan counts. Run `node packages/experimental/ooo-loop/scripts/headless.mjs` in the built host for offline CLI and cross-process resume checks.

## Known limitations

Completed conversations can resume. Mid-graph recovery, complete request replay, graph-wide token limits and forced shutdown deadlines remain open. DAG requests skip full system prompt assembly and `agent/pre-step`. Avoid tools that depend on additional contexts, `concludesTurn` or non-text output.

Each REASON adds a separate request and context overhead. Session usage covers the final answer. Successful traces store text results and provider-reported `usageByNode`, omitting missing counters. Prompt-prefix reuse is not guaranteed. Use a private, existing directory and a unique trace path per run because traces can contain sensitive data.
