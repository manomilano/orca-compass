---
name: orcacompass
description: Use when delegating work to Orca workers (orca orchestration worker-start / agent launch) to choose agent, model and effort by task difficulty and current usage limits.
---

# OrcaCompass

Use alongside Orca's orchestration skill. OrcaCompass recommends a route;
the coordinator launches and supervises the worker with Orca's normal commands.
Explicit user instructions about agent, model or effort take precedence over recommendations.

## First-time setup

Before the first route in a conversation or when the user requests setup, read
`orcacompass setup --summary --json` once. Reuse that result for the offer.
If `configured` is false, offer setup once. If the user declines **that first-route
offer**, run `orcacompass setup --skip`, report the agents it says are used and
route with defaults. Canceling an edit leaves the file untouched.

- Summarize `availableAgents` by name and sum their `models` counts. Mention
  `overrides` and relevant `warnings`. If `ready` is false, explain recovery
  instead of claiming readiness. Mention any `unavailableTiers`.
- If `ready` is true, offer recommended automatic routing or customization.
  Otherwise offer recovery or customization only. On acceptance of defaults run
  `orcacompass setup --yes --json` once and summarize its result. This keeps
  existing settings on repeat runs. The user can reopen `orcacompass setup`.
- For explicit edits build one patch directly. Ask only about ambiguity.
  During customization keep the patch in memory. Show only requested details.
  Use `orcacompass setup --preview --json` for current examples. Pipe the
  **entire draft** to `orcacompass setup --preview --stdin --json` before
  showing dependent choices, especially after changing agents or blocks.
  Read `agents` for selection and availability, `families` for blocks, and
  the requested entry in `tiers` for `pick`, `preferred`, `options` and
  `usagePercent` (reservations plus the next worker included). Flag inactive
  favorites and let the user decide whether to keep, change or clear them.
  A temporary quota skip needs only the router's warning.
  Use the preview for examples. Never run a live route to illustrate setup.
- Pipe the approved patch once to `orcacompass setup --apply --stdin --json`.
  Report the effective settings and warnings. Never edit the config by hand
  or run individual write commands during setup. Discard the draft on cancel.

Patch example for disabling Grok and preferring Codex for daily jobs

```json
{"agents":{"disable":["grok"]},"pins":{"daily":{"agent":"codex"}}}
```

Use `agents.enable` and `agents.disable` arrays or `agents.only` alone.
Use `{"agents":{"reset":true}}` to follow all agents again.
In `pins` each tier takes an agent with optional model ID, or null to clear.
Use `banModels.add` and `banModels.remove` arrays of model or family IDs.
Leave unrelated keys out. Avoid conflicting edits and newly disabled or
blocked favorites. Set `preferRiskLimit` only on request. At that projected
percentage on any quota (effective cap 100%), automatic selection takes over.
Setup never opts a provider into routing without quota data.

For full discovery only, `orcacompass setup --json` retains `configPath`,
`configExists`, `config`, `defaultPreferRiskLimit` and detailed agent fields
including `enabledInOrca`, `orcaUsage` and `preselected`.

## Which providers to use

- When the user asks which agents or providers are available, run
  `orcacompass agents` and report its table: installed, enabled in Orca,
  Orca usage status, chosen by the user, and the verdict.
- When the user says to use or avoid providers from now on, record it with:
  - `orcacompass agents disable <id>...` to stop using agents,
  - `orcacompass agents enable <id>...` to use them again,
  - `orcacompass agents only <id>...` to use only those agents,
  - `orcacompass agents reset` to go back to all agents.

  These write the user's OrcaCompass config and print the resulting choice;
  repeat it to the user. For a constraint on one job only, use `--agent` or
  `--exclude-agent` on that route call instead of changing the config.
- When the user names a go-to model or agent for a kind of work ("use Codex
  for everyday jobs"), map the work to a tier and run
  `orcacompass prefer <tier> <agent> [model]` (naming an effort-variant id
  such as `claude-sonnet-5-5-high` launches and reserves that variant's
  encoded effort); `orcacompass prefer` lists the
  preferences and `orcacompass prefer clear <tier>` removes one.
- When the user says never to use a model or model family, run
  `orcacompass ban <model-or-family>...` (`orcacompass unban` lifts it). For a
  whole agent use `orcacompass agents disable <id>` instead.
- When the user asks for or agrees to allowing an Antigravity account that Orca
  reports no quota for (it may be billed per use), run `orcacompass no-quota on`
  and repeat the sentence about charges it prints; `orcacompass no-quota off`
  turns it off and `orcacompass no-quota` shows the state. When a
  skipped agent is the reason to turn it on, explain the possible charges and
  check with the user first.
- When the user asks to unblock, retry or stop skipping a model an agent
  refused at launch, run
  `orcacompass rejected --clear --agent <agent> --model <model>` with the
  `agent` and `model` of that `rejected` verdict (`orcacompass rejected`
  lists every model still skipped). It forgets that one refusal and leaves
  the others, so the next route can pick the model again; tell the user it
  is unblocked. Run it only when the user asks: a retry that is refused
  again costs a failed launch. `orcacompass rejected --clear` on its own
  forgets every refusal; use it when the user asks for that, for example
  after upgrading a plan or signing in to another account.
- A route's `warnings` may say a preference was skipped, for example
  `preferred codex gpt-6.1-terra skipped: weekly would be 90.5% used with this
  worker (limit 90%); resets in 2d`. Tell the user that line: their preference
  is at its limit on that quota, so another route was chosen.
- An agent the user has not enabled in Orca is never routed (`not enabled in
  Orca`). Do not work around it; tell the user to enable it in Orca's settings
  if they want it. If `agents` reports the Orca setting as `unknown`, say so:
  Orca's settings could not be read, so every installed agent counts as
  enabled and may be routed.

## Rate the three needs

Rate each job by the work, not spare capacity. Pass all three axes with `--need`:

### Coding: implementation difficulty

| Level | Definition |
| --- | --- |
| `min` | No coding capability required. |
| `low` | Straightforward code changes using familiar patterns, clear instructions, and limited technical decisions. |
| `mid` | Non-trivial implementation requiring understanding of existing code, interactions between components, or moderate technical judgment. |
| `high` | Complex implementation requiring deep code understanding, challenging debugging, intricate logic, or significant architectural decisions. |
| `top` | Exceptional engineering challenges involving unusually difficult algorithms, subtle system-wide invariants, or highly complex interactions where advanced coding expertise is essential. |

### Agentic: autonomy and adaptive execution

| Level | Definition |
| --- | --- |
| `min` | No autonomous execution or tool use required. |
| `low` | Simple, predictable actions with clear steps and completion criteria. |
| `mid` | Multi-step work requiring independent tool use, iteration, and adaptation to routine results or failures. |
| `high` | Complex autonomous workflows requiring investigation, independent planning, coordination, and recovery from unexpected obstacles. |
| `top` | Exceptional autonomous execution involving deeply interdependent tasks, substantial uncertainty, dynamic replanning, and sophisticated coordination across tools or workers. |

### Reasoning: cognitive problem-solving difficulty

| Level | Definition |
| --- | --- |
| `min` | Mechanical or deterministic tasks requiring virtually no judgment. |
| `low` | Familiar problems with obvious solutions and straightforward decisions. |
| `mid` | Problems requiring meaningful analysis, comparison of alternatives, or reasoning through multiple constraints. |
| `high` | Difficult, ambiguous problems requiring deep analysis, non-obvious deductions, or sophisticated multi-step reasoning. |
| `top` | Exceptional reasoning challenges involving novel problems, highly complex interacting constraints, or solutions that demand unusually deep insight beyond established approaches. |

Use `top` only on an axis where the job requires capability beyond `high`.
A failed attempt or an expensive mistake does not by itself justify `top`.
Most hard jobs are `high`; `top` leaves only the strongest models, for example
`--need coding=top,agentic=high,reasoning=top`. For retries, use the failure
reassessment rule in the effort demand section.

Use `--tier` for the rare job that is the same on all axes: light, daily,
advanced and frontier map to min, low, mid and high respectively. There is no
tier for `top`; pass it with `--need`. Supply a
short explanation with `--tier-reason`; explain it in chat when asked.

## Rate the effort demand separately

The needs pick how capable the model must be; the effort demand picks how much
it should think before acting. More effort buys exploring alternatives and
checking its own reasoning, at a cost in time and usage. Rate it from the work,
never from the tier or the model, with one question: **how much reasoning is
required to reach a correct solution, and how difficult is it to detect an
incorrect one with the checks available for this job?**

| Demand | The job | Typical work |
| --- | --- | --- |
| `low` | The approach is known, decisions are mechanical, and little independent reasoning or verification is needed. | Rename, formatting, routine dependency bump, boilerplate, a straightforward step of a written plan. |
| `mid` | The approach is mostly clear but requires local decisions, analysis, or routine investigation. | A feature following an existing pattern, a bug whose cause is localized by the error, tests for known behaviour. |
| `high` | Finding or validating the right approach requires substantial investigation, non-obvious deductions, or resolving competing constraints. | An unexplained bug with no repro, a subtle race, a migration plan with real trade-offs, a refactor with an invariant that is hard to preserve or verify. |
| `top` | The job requires unusually deep reasoning, extensive exploration of competing explanations or solutions, or resolving complex interacting uncertainties beyond a normal `high` attempt. | Tracing intermittent corruption across services with conflicting evidence, designing a novel security boundary with subtle failure modes. |

Between two levels:

- When unsure between adjacent levels, prefer the lower unless deeper
  reasoning would materially improve the solution or its validation. Default
  to `mid` only when the task description is too sparse for a more precise
  rating. Most jobs are `low` or `mid`; `top` is rare.
- Good tests reduce verification uncertainty, not necessarily the reasoning
  needed to find a solution. Lower demand only if the work itself justifies it;
  hard-to-detect errors may warrant deeper reasoning and stronger checks.
- Only part of the job is hard: split it when practical and rate the parts
  separately.
- After a failed attempt, reassess before escalating. Raise demand one level if
  more thorough thinking is needed; raise the relevant need if greater model
  capability is needed. Raise both only when independently justified. Fix an
  unclear task spec or missing context, tools or access instead of escalating
  for those reasons. If the cause is unclear, diagnose it first.

Do not raise demand for size, topic, keywords, urgency or importance alone,
or to make up for a weaker model. A rename across fifty files can be `low`;
a subtle race in one file can be `high`. Security, migration, concurrency and
production work follow the same rubric. Human review before execution can
reduce execution risk, not the reasoning needed to design a sound plan.
Costly failure calls for tests and review in the task spec, not only more
thinking. Do not lower demand because the model is strong: a Light model can
get `high` and a Frontier model `low`.

Pass `--demand <d>`; OrcaCompass maps it to an effort and routes only to
models that can apply that effort or the next higher one they offer. A model
that tops out below it is not eligible: effort is never lowered silently.

Pass `--effort <e>` only when the user asked for a specific effort. Valid
levels are `none`, `minimal`, `low`, `medium`, `high`, `xhigh` (also spelled
`extra-high`) and `max`; anything else, such as `ultra`, exits 1. It is never
snapped: routes that cannot apply it are left out, and if no route can,
`status` is `decide` with the levels each route offers under `options.lower`.
Ask the user before relaxing or removing their explicit effort requirement.

## Route, then launch

1. Rate the needs and the effort demand, and note any user constraints.
2. Make one route call per worker:

   ```sh
   orcacompass route --need coding=mid,agentic=low,reasoning=low --demand mid --tier-reason "Multi-file change with tests and routine judgement." --skill 0.3.3 --json
   ```

   Pass this Skill's version from the template on every route. If it exits 1
   with `Unknown option '--skill'` and empty stdout, retry once without
   `--skill` and its value. Omit the flag for the rest of this conversation.

   If it exits 1 with `unknown demand` listing `moderate` and `exceptional`
   and empty stdout, retry once with `moderate` for `mid` or `exceptional`
   for `top`. Use those names for the rest of this conversation.

   Either refusal means the CLI is older than this Skill, and one CLI can give
   both. Tell the user once to run `orcacompass update` in their own terminal:
   one message per conversation, whichever refusals there were. An older CLI
   prints no `update` command to pass on, and this one updates the CLI and
   the Skill together on every release.

   `--demand` takes `low`, `mid`, `high` or `top`. Restrict agents
   with repeated `--agent <id>` or `--exclude-agent <id>`. Use `--effort <e>` only
   for an effort the user asked for. Capability needs and effort are never
   lowered automatically; a cheaper cost tier that covers the needs is always
   allowed. `--dry-run` decides without reserving quota. Agent ids are `claude`, `codex`, `cursor`,
   `grok`, `antigravity`, `opencode`, and `muse` (routed from a built-in model list, since
   neither Muse nor Orca lists Muse models). An unknown id adds a warning with a likely match
   (`did you mean cursor?`); fix the id and route again.
   OpenCode is a last resort by default (API keys cost per token; local models
   take this machine): it is routed only when no other agent can take the job.
   Pass `--agent opencode` only when the user asks for OpenCode. An OpenCode
   route needs `--worktree current` or an existing worktree; Orca refuses
   `--model` for OpenCode in a new worktree.
   An Antigravity account Orca reports no quota for (it may be billed per use,
   for example Google Cloud pay-as-you-go) is skipped, with a reason that says
   so, unless the user turned on `orcacompass no-quota on`. You may turn it
   on for the user, but it can lead to charges: check with them first. When it is on, such an
   account is run only when the request names it (`--use antigravity/<model>`,
   or `--agent antigravity` as the only agent), and only when the user asked for
   Antigravity; it is otherwise only offered (see USE under `decide`).
   If the user specifies an exact model, honor that choice directly; the CLI
   has no model selection flag.

3. OrcaCompass routes by quota first, on what is known now, never on a
   forecast. A route is eligible only when its model meets all three needs and
   can apply the effort. For every quota bucket a route draws on (provider,
   account and usage window) it adds up `reported` usage, what is `reserved`
   for workers already allocated, and the `buffer` this worker would reserve:
   the `prospective` usage. Each bucket gets a pace score: the percent of its
   window that has elapsed minus its `reported` and `reserved` usage (`score`;
   positive is capacity that would go unused at the reset, negative is usage
   ahead of the clock). A 5-hour window is scored on the capacity it has left
   instead, and its `elapsed` is null. The bucket with the highest score comes
   first; in it the most economical eligible route below the risk threshold is taken. The
   score only orders routes: a negative score is not a warning and blocks
   nothing. The thresholds read the `prospective` usage: below 85% is
   available, 85% to below 90% is caution (used only when
   nothing is available, with a warning), 90% and above is never routed
   automatically. A quota is exhausted only at 100% reported usage.
   Parse JSON and inspect `status`, `reasons`, `warnings`, `confidence`,
   `quota`, `downgraded`, `upgraded`, and `effort`. Exit code 0 alone does
   not mean a route exists. If the JSON has `update`, relay it after launching
   the worker, as "New releases" says.
4. For `status: "ok"`, append the returned `launchArgs` array to:

   ```sh
   orca orchestration worker-start --spec "<actual task specification>"
   ```

   Preserve Orca's required worktree and lifecycle flags from its own skill.
   Pass each argument as an argument, using proper shell quoting. The `launch`
   string is a readable template with a `<task>` placeholder, not task content.
   `route` contains agent/model/effort; Cursor effort is encoded in its model id,
   so `route.effort` is null and its `launchArgs` omit `--effort`. The same
   holds for Antigravity Gemini ids such as `gemini-3.8-flash-high`. Cursor `auto` is never routed on its own: Cursor picks the model,
   so it only appears as an option under `options.lower`.

   An `ok` route has already reserved its quota: `reservation.id` names it,
   and other route calls, in any process, count it from now on. When the
   quota cannot be reserved (the reservation ledger in the cache folder cannot
   be locked, read or written), `route` prints nothing on stdout and exits 1
   with `quota could not be reserved`: nothing was routed, so do not launch.
   Report the error; `--dry-run` still gives an unreserved decision, which
   other route calls do not count. A ledger file that is not valid is kept as
   `reservations.json.corrupt` and rebuilt from the workers Orca reports live,
   with a warning. Start the
   worker promptly; a reservation nobody confirms is abandoned after
   `reservations.pendingMinutes` (default 10). If you decide not to launch,
   give it back at once:

   ```sh
   orcacompass release --reservation <reservation.id> --outcome failed-before-launch
   ```

   A route with the warning `without a quota check or reservation` (an
   Antigravity account without quota data that the user named) has no
   `reservation`: there is nothing to release. Verify it with
   `verify --dispatch <dispatchId>` and no `--reservation`; it ends with
   `reservation: none matched this worker`, which is expected. Tell the user
   the warning before launching: the worker may be billed per use.
5. Right after `worker-start` returns a `dispatchId`, check that the agent
   accepted the model:

   ```sh
   orcacompass verify --dispatch <dispatchId> --reservation <reservation.id> --json
   ```

   This also settles the reservation: a worker that started is marked
   running, a refused model releases its quota at once. Without
   `--reservation` the worker is matched to the pending reservation for the
   same agent and model.

   Orca does not check this: `worker-start` reports the requested model as
   effective even when the agent cannot use it. Codex and Claude then print a
   refusal and idle without `worker_done` (Orca shows them as live, needing
   nothing); Cursor, Grok and Antigravity exit. `verify` reads the worker's
   output, its terminal or, for a structured worker, its chat (60 s total by
   default and at most, including the initial lookup; `--wait <seconds>` can
   shorten it) and returns as soon as it has a verdict:

   - `started` or `reported`: the model works; wait for `worker_done` as usual.
   - `rejected`: the agent refused the model (`message` has its words). Every
     route now skips that agent and model for `skippedForHours` hours
     (`rejectionTtlHours` in the config, default 1): long enough that this
     run never retries it, short enough that a passing fault clears by
     itself. Run each `cleanup` argv in order (stop then release, or only release when
     the worker already exited), route again
     with the same flags, and start the replacement on the same Task with
     `worker-start --task <taskId> --retry-of <dispatchId>`, the same
     placement and the new `launchArgs`. Then tell the user, in one message:
     which agent and model was refused, why (`message`), what replaced it,
     that it is skipped for `skippedForHours` hours, and that they can ask
     you in chat to unblock or retry it sooner (the last step of `next` and
     "Which providers to use" have the command; run it only when they ask).
     If `skippedForHours` is 0 or absent, nothing was saved and the same
     flags would route that model again: `next` then says to route with
     `--exclude-agent <agent>`.
   - `unknown` with `unsent: true`: the agent is idle and the task never
     reached its terminal or chat. Do not reroute; read the worker's output,
     keep waiting, and run `verify` again once it is working.
   - `stalled`: the agent ended its turn without `worker_done` and no known
     refusal; read `tail`. If it is an error about its model, account or
     limits, stop it and route again with `--exclude-agent <agent>`; if it
     asks a question, answer it in its terminal or chat.
   - `failed`: the worker ended on its own; read `tail`, release it, and
     replace it as for `rejected`, excluding that agent for this job. Tell
     the user which agent failed to start, why, and how they can fix it,
     for example by finishing its first-time setup. Nothing is remembered,
     so a later route may pick that agent again.
   - `unknown`: no verdict within `--wait` seconds (default and maximum 60).
     The reservation is bound to the Dispatch but stays `pending`: Orca's
     worker list moves it on at the next `route` or `status`.
     Report that verification timed out and continue normal Orca supervision.
     Do not repeatedly call `verify` to extend the startup verification budget.

   A `reservationError` saying the reservation is bound to another dispatch
   means you passed the wrong `--reservation`: nothing changed.
   Follow the `next` list it returns. Never start the replacement before the
   cleanup succeeded, and never stop a worker `verify` called `started`.
6. When a worker reports `worker_done`, or you stop it, end its reservation:

   ```sh
   orcacompass release --dispatch <dispatchId>
   ```

   Add `--outcome cancelled` for a worker you stopped after it had worked. The
   quota stays reserved on each usage window until Orca's next real usage
   refresh of that window covers what the worker consumed, then it is released
   by itself; nothing accumulates. A worker you forget to release is closed
   when Orca reports it finished. A worker Orca still reports live is never
   closed for running too long (`reservations.maxRunningHours`).

## Handle the result

- `downgraded: true`: only for a route you or the user chose that falls short
  of the needs (`--use`, or a preferred model). Mention it and the reason in the
  worker task spec. Effort is not raised to make up for the weaker model;
  narrow the task or add checks, as the warning says.
- `coverageNote`: the preferred or `--use` model has no benchmark data on an
  axis the job needs, so whether it covers the job is unknown. It is not a
  downgrade; mention it in the worker task spec and add checks.
- `effort`: `applied` says how effort reaches the worker (`flag`, `model-id`,
  or `provider-default` when the agent decides). Never claim an effort was set
  when `applied` is `provider-default`.
- `effort.adjusted: true`: the selected route does not offer the exact target
  and applies the next higher effort it has (a lower one only when neither
  `--demand` nor `--effort` was given). Report the target and resolved effort
  when relevant. Do not reroute because of it.
- A warning `… is a last-resort agent (lastResortAgents) …`: the route costs
  money per token or runs on this machine (including when offered on `decide`
  because nothing else can take the job); tell the user before launching
  several workers on it.
- `upgraded: true`: surface the warning. The covering pick's cost tier is
  higher than the one at the step of the requested tier (`economy` for
  `light`, `standard` for `daily`, `premium` for `advanced`, `xpremium` for
  `frontier`) because no cheaper route covers the job.
- A warning `<window> quota would be N% used with this worker (caution)`: the
  route is in the caution range because nothing was available below it. Relay
  the warning and keep the job small.
- `status: "decide"`: no suitable route is below the risk threshold, and
  nothing was picked for you. Read `options` and choose, asking the user when
  the choice is theirs:
  - **WAIT** (`options.wait`): for the quota to reset or for a fresh usage
    snapshot to free reserved capacity. `until` (epoch milliseconds) is there
    only when Orca reports a reset time; never invent a waiting time.
  - **USE** (`options.use`): a suitable route at high usage (or a last-resort
    agent with `lastResort: true`). Take it with its
    `use` flag on the same route call, for example
    `--use claude/claude-opus-5-5`. It is refused when the quota is exhausted.
    An entry with `preferred: true` is the user's preference for the tier,
    held back by their own `preferRiskLimit` (capped at 100%).
    An entry with `noQuota: true` is an agent Orca reports no quota for, which
    may be billed per use. Never take it on your own, however long the other
    routes would make you wait: tell the user that it may cost money, ask, and
    only after they agree route again with its `use` flag. If they say no,
    choose WAIT or another option.
  - **LOWER** (`options.lower`): routes that take the job with lower
    requirements (including last-resort routes marked `lastResort: true` when
    nothing else can take the job); `shortfall` says what each lacks. Route
    again with a lower `--need` or `--demand`, or take one as it is with its
    `use` flag.
  Do not launch on `decide`: there are no `launchArgs`.
- `status: "none"`: state that no recommendation was available. Use Orca's
  normal defaults only where they respect explicit user constraints; preserve
  any explicit agent or model choice. If no route can honor an explicit effort,
  report the available levels and ask before launching with a different effort
  or without one. Do not silently bypass other explicit constraints.
- Command missing: tell the user OrcaCompass is unavailable. If it stopped starting, give
  `npm install -g orcacompass@latest` as the repair. Run it only if they ask. Use the same default fallback
  only if it can honor explicit user constraints; otherwise ask before launching.
- Exit 1 means a command usage or runtime error, including a route whose quota could not be reserved
  (nothing on stdout, nothing routed); fix the command or report it. Exit 2 means invalid config;
  report `config error: <path>: <message>` and resolve it before retrying.
- Low confidence: usage is unknown (Orca gave none, the snapshot is more than
  4x `usageStaleMinutes` old, or a window reset since it was taken). The route
  was then taken without a quota check, and a warning says so. Medium
  confidence means the snapshot is moderately stale ("usage 45m old") or is the
  last one OrcaCompass kept because Orca could not be read. Unknown usage is
  never read as 0% or as exhausted. Do not invent percentages. `catalogSource`
  is `network`, `cache`, or `snapshot`.
- `evidenceSource: "snapshot"` means the bundled evidence was used; run
  `orcacompass refresh` when online. Profiles use raw LLMBenchmark evidence;
  evidence class is the highest axis band. Cost tier comes from a user override,
  then snapshot price, family/model-line hint, provider lineup or evidence class.
  Prices use a 3:1 input/output blend, with `costBands` default `[1, 5, 12]`.
  Inspect evidence with `orcacompass ranking` and cost tiers with `orcacompass tiers`.
- `quality` reports evidence class, cost (`tier`, `blended`, `source`), coverage,
  shortfall, overshoot, axis scores and evidence. Labels include `measured`, `partial`, `estimated`, `assumed` and
  `unranked`; estimated and assumed placements are provisional and worth
  mentioning when asked why a model was chosen. `tier` is the pick's cost tier:
  `economy`, `standard`, `premium` or `xpremium`, by price. These names are
  kept apart from `light`, `daily`, `advanced` and `frontier`, which name the
  tier a job requests (`requestedTier`) and the strength of a model (its
  evidence class and bands). A cheaper covering pick is not a downgrade. Setup
  and status label it with `(standard cost tier)`, for example. In text
  output the first line starts with the requested tier and the `cost:` line
  gives the cost tier. Cursor auto has no quality or cost tier;
  `ranking` and `tiers` list it as `unranked` with no price, and it never
  competes with ranked models in any cost tier.
- `quota` holds, for each bucket the route draws on, `reported`, `reserved`,
  `effective`, `buffer` and `prospective` usage, its status, and the pace
  score (`elapsed`, `score`); `quota.score` is what the route was ranked by. `buckets` lists every quota bucket considered, highest
  pace score first.

Use `orcacompass status --json` to inspect discovery, pools, live reservations, and skipped agents
(each skipped agent carries its reason, such as `excluded by config` or
`not enabled in Orca`, and banned models show as `banned by you`, models an
agent refused at launch as `refused by <agent> …`; `orcacompass rejected`
lists those, they expire by themselves, and "Which providers to use" has the
command that unblocks one sooner);
use `orcacompass refresh` to refetch metadata and rebuild the placement
table, and `orcacompass tiers --axis coding` to inspect evidence bands.
Send only the short classification explanation via `--tier-reason`. Keep the full task specification and repository
contents in the worker launch.

Every route reserves its worker's share of each quota until a fresh usage
snapshot covers it, so spreading workers by hand over `alternatives` is
unnecessary. Alternatives carry no `launchArgs`; route again with `--agent`
if choosing one explicitly.

## New releases

After launching the current worker, relay each `update` message from `route`
or `setup` at most once per conversation. Read `status` when the user asks
about update state. Without a `message`, say nothing about updates.

- For `update.kind` of `installed`, relay the message once.
- For `failed`, relay the repair instruction or manual update command once.
- For `paused`, tell the user once that automatic updates paused after a downgrade. Leave the installed version in place.
- For `available`, tell the user the running and available versions
  (`update.current` and `update.latest`) and give the update command.
- When `update.skill` is present, relay its message once and give its
  `command.global` or `command.project` for the loaded copy. Refresh the
  Skill only when the user asks.

Offer `update.command.global` by default. Offer `update.command.project`
from the project root only for a project Skill in a project the user works in by choice. Run a manual update only at the
user's request after the current run's workers have finished.
`orcacompass update-mode off` stops the notices.

Never enable automatic updates on your own. When the user asks, show them the
warning from `orcacompass auto-update --json`. Only after they agree, run
`orcacompass auto-update enable --accept-risk`. With a terminal attached,
the user answers the confirmation prompt. As the agent, never type the answer.
