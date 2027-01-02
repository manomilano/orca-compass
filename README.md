<div align="center">

# OrcaCompass

**Help your orchestrator pick the right model for every job.**

<p>
<img src="docs/assets/orca-comic-strip.jpg" width="100%" alt="Three-panel orca comic. 1: the pod trusts its leader to match each job to its best model. 2: the leader is unsure which model fits each job and how to share the load, thinking of Anthropic, OpenAI, and + more. 3: holding a glowing compass, the leader sends each worker along a route to Anthropic, OpenAI, or + more." />
</p>

[![npm version](https://img.shields.io/npm/v/orcacompass?logo=npm&label=npm)](https://www.npmjs.com/package/orcacompass)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node.js: 20+](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=nodedotjs&logoColor=white)](package.json)
[![Platforms: Windows, macOS, Linux](https://img.shields.io/badge/platforms-Windows%20%7C%20macOS%20%7C%20Linux-64748b)](#install)

[Install](#install) · [Quick start](#quick-start) · [Website](https://manomilano.github.io/orca-compass/) · [User guide](https://manomilano.github.io/orca-compass/guide.html) · [Commands](https://manomilano.github.io/orca-compass/commands.html) · [Troubleshooting](https://manomilano.github.io/orca-compass/troubleshooting.html) · [Contributing](CONTRIBUTING.md)

</div>

An [Orca](https://github.com/stablyai/orca) orchestrator that hands a job to a
worker has to pick an agent, a model and a reasoning effort. On its own it
cannot tell which of your installed models suits the job, or how much of each
plan's usage is left before the limits reset. OrcaCompass makes that choice:
the orchestrator rates how hard the job is, and OrcaCompass compares the
installed Claude Code, Codex, Cursor, Grok Build, Antigravity and OpenCode
routes using model metadata and current usage limits, explains its choice, and
returns launch arguments. Muse has basic support: a built-in model list
(usage is read when Orca reports it, otherwise unknown). The orchestrator still
launches the worker. It ships
as an Agent Skill backed by a small TypeScript CLI.

## How it works

1. **Rate the job** on coding, agentic and reasoning needs.
2. **OrcaCompass builds profiles** with raw LLMBenchmark capability evidence
   and separate cost tiers from price: `economy`, `standard`, `premium` and
   `xpremium` (3:1 input/output blend, `costBands` default `[1, 5, 12]`;
   hints are the fallback when price is missing).
3. **It routes by quota, on what is known now.** Only models that meet all three
   needs and can apply the effort are eligible. For each quota a route draws
   on, it adds up the usage Orca reports, what is reserved for workers already
   routed, and this worker's own buffer, and checks the total against the
   risk thresholds. The quotas are ordered by how their usage compares with
   how much of their window has passed: the one with the most capacity to
   spare for the time it has left comes first, and in it the most economical
   eligible model. Nothing is forecast.
4. **It reserves what it hands out.** Each routed worker holds a small,
   per-quota reservation until Orca's usage covers it, so parallel routes
   cannot overbook a quota. When no route is below the risk threshold (90% by
   default), the decision goes back to the orchestrator: wait, use a route at
   elevated risk, or lower the requirements.

```sh
orcacompass route --need coding=mid,agentic=low,reasoning=low --demand mid --json
orcacompass ranking --axis coding  # evidence view
orcacompass tiers                  # cost-tier view
```

`--tier` remains a shorthand for equal needs on all axes.
[How it works](https://manomilano.github.io/orca-compass/how-it-works.html) follows one job through every step, and
[Tiers and routing](https://manomilano.github.io/orca-compass/tiers-and-routing.html) has the details.

## Install

Use **Node.js 24** for the simplest setup. The published CLI also runs on
Node.js 20+, but reading Orca's agent switches requires Node.js 22.13+ without
extra flags (otherwise they are reported as `unknown`), and reading its model
catalog requires Node.js 22.15+.
You also need the agent CLIs you want to route to installed and signed in,
and Orca running for live usage data.

### Recommended install

Run this inside the project where you want to use the Skill:

```sh
npx orcacompass install
```

This installs the shared CLI and the matching Skill for the current project.
It asks which agents should receive the Skill. Keep Orca's own orchestration
skill installed alongside it.

### Other options

| Command | What it does |
| --- | --- |
| `npx orcacompass install --global` | Install the Skill for your user, across projects |
| `npx orcacompass install --local` | Use the project default; keep Project if the installer asks for scope |
| `npx orcacompass update` | Fetch the latest release, update the CLI and this project's Skill |
| `npx orcacompass uninstall` | Remove this project's Skill; keep the shared CLI |

Use `update --global` for your user-wide Skill. Use `uninstall --global`
to remove the user-wide Skill and shared CLI. Full global removal revokes automatic-update consent, returns this profile's `auto` mode to `notify` and clears obsolete update state in `update.json`. Other preferences and caches are preserved. Add `--agent <name>` to select agents, or `--yes` to accept
the installer's defaults without a terminal.

About once a day OrcaCompass asks npm, in the background, whether a newer
release is out; your orchestrator then tells you and gives you the update
command. To opt in to unattended CLI updates on a regular global npm installation,
read the warning with `orcacompass auto-update --json`, then run
`orcacompass auto-update enable` (`auto-update disable` returns to notices). `orcacompass update --check` looks now,
and `orcacompass update-mode off` (or `ORCACOMPASS_UPDATE=off`) stops it.

### Alternative: install the CLI, then the Skill

From your project directory, run:

```sh
npm install -g orcacompass@latest
orcacompass install --skill-only
```

The CLI is shared across projects; the Skill is installed for this project.
Keep Project if the installer asks for scope. Add `--global` to the second
command for a user-wide Skill, or `--local` to spell out the project default.

See [Getting started](https://manomilano.github.io/orca-compass/getting-started.html#other-options) for all options and
building from source.
To work on OrcaCompass itself, see [CONTRIBUTING.md](CONTRIBUTING.md).

## Quick start

```sh
orcacompass setup
```

On a first run with available routes, press **Enter** to start automatic
routing. Setup follows the agents available in Orca as they change. Run
`orcacompass setup` again to change agents, favorites, blocked models or
the favorite usage threshold. **Preview routing** shows a route per tier
without reserving quota. Choose **Save & exit** to write your changes once.

With the Skill installed, ask your orchestrator to “set up OrcaCompass”.
It offers recommended settings or lets you customize just what you need.
See the [setup commands](docs/commands.md#setup) for scripts and JSON patches.

Everything `setup` does is also a command of its own:

```sh
orcacompass status                        # agents, usage, and the pick for each tier
orcacompass tiers                         # cost tiers, prices and capability evidence
orcacompass agents                        # which agents are used, and why not
orcacompass agents disable grok           # never route to Grok Build
orcacompass prefer daily codex            # Codex first for everyday jobs, while its quota has room
orcacompass ban claude-haiku              # never route a Claude Haiku model
orcacompass route --tier daily --json     # a route for an everyday job
orcacompass route --tier advanced --agent claude --agent codex --demand high
orcacompass route --tier frontier --dry-run --json        # look without reserving quota
orcacompass release --dispatch <dispatchId>               # a worker finished: end its reservation
orcacompass history                                       # review recent routing decisions (on by default, 7 days / 50 records)
orcacompass history disable                               # stop recording local route decision history
```

With the Skill installed, the orchestrator does this for you: it rates each
job, calls `orcacompass route`, and launches the worker with the returned
arguments:

```sh
orca orchestration worker-start --spec "<actual task>" --agent claude --model claude-opus-5-5 --effort medium
```

Only `status: "ok"` carries a route; `decide` hands the choice back with its options. Pass `launchArgs` as separate, properly
quoted arguments together with your usual Orca worktree and lifecycle options.
OrcaCompass never launches workers itself.

For example, a routing decision can look like this (illustrative numbers, shortened):

```text
$ orcacompass route --tier advanced
advanced → claude · claude-sonnet-5-5 · medium (high confidence)
  claude claude-sonnet-5-5: weekly 40% reported + 1.5 pp reserved (1 worker) + 1.5 pp for this worker = 43% prospective (available), 71.43% of the window elapsed, score +29.93, resets in 2d
  cost: standard ($4.00/M blended, maker price)
  reserved rsv_3f9a1c2b7d10: weekly +1.5 pp; after worker-start run: orcacompass verify --dispatch <id> --reservation rsv_3f9a1c2b7d10
```

The first word is the tier that was requested. The `cost:` line gives the
pick's cost tier: here a `standard`-cost model covers the advanced job.

## User guide

Start with [Getting started](https://manomilano.github.io/orca-compass/getting-started.html), or browse the
[complete user guide](https://manomilano.github.io/orca-compass/guide.html).

| Learn about | Read |
| --- | --- |
| Every command, flag, exit code and JSON response | [Commands](https://manomilano.github.io/orca-compass/commands.html) |
| Preferences, bans, paths and defaults | [Configuration](https://manomilano.github.io/orca-compass/configuration.html) |
| How routes are ranked and how fallbacks work | [Tiers and routing](https://manomilano.github.io/orca-compass/tiers-and-routing.html) |
| Effort demand and supported effort levels | [Effort](https://manomilano.github.io/orca-compass/effort.html) |
| How the orchestrator routes, launches and verifies | [Skill workflow](https://manomilano.github.io/orca-compass/skill-workflow.html) |
| Checking that a worker's agent accepted its model | [Verify and rejections](https://manomilano.github.io/orca-compass/verify-and-rejections.html) |
| Supported agents and where their models come from | [Models and agents](https://manomilano.github.io/orca-compass/models-and-agents.html) |
| Data sources, cache timing and maintaining model scores | [Model data](https://manomilano.github.io/orca-compass/model-data.html) |
| What to do when an agent is not used or a route fails | [Troubleshooting](https://manomilano.github.io/orca-compass/troubleshooting.html) |
| Planned work and known limitations | [Roadmap](https://manomilano.github.io/orca-compass/roadmap.html) |
