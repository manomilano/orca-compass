# OrcaCompass user guide

This guide describes the code in this checkout. Installed releases may differ;
use `orcacompass --help` to see the commands your version supports.
The website's [home page](index.md) introduces OrcaCompass; this page is the
user guide overview.

OrcaCompass helps an Orca orchestrator choose the **agent**, **model** and
**reasoning effort** for each job it hands to a worker. It ships as an Agent
Skill (`skills/orcacompass/SKILL.md`) backed by a small TypeScript CLI
(`orcacompass`). It recommends; Orca launches.

New here? Start with [Getting started](getting-started.md): install with
`npx orcacompass install`, then set up and check your first route.

## Pages

| Page | Read it for |
| --- | --- |
| [Getting started](getting-started.md) | Install, first-time setup (terminal or chat), first check |
| [How it works, end to end](how-it-works.md) | One job followed through every step: needs, evidence, cost tier, usage, launch; what every call reads and caches |
| [Skill workflow](skill-workflow.md) | How the orchestrator uses the Skill: rate, route, launch, verify, handle the result |
| [Examples](examples.md) | Worked examples of routing and verification |
| [Verify and rejections](verify-and-rejections.md) | Checking that a worker's agent accepted its model, and routing around refusals |
| [Commands](commands.md) | Every CLI command, flag, exit code and JSON field |
| [Configuration](configuration.md) | Config and cache paths, every key with its default, data sources, privacy |
| [Troubleshooting](troubleshooting.md) | Install failures, agents not used, unknown usage, `decide`/`none`, refused models, stale metadata, config errors |
| [Tiers and routing](tiers-and-routing.md) | The four cost tiers, how a model gets its cost tier, the capability score, quota-first ranking, reservations, risk thresholds, preferences, bans |
| [Effort](effort.md) | Effort demand, effort policies, snapping, how effort reaches each agent |
| [Models and agents](models-and-agents.md) | The agents OrcaCompass routes to, their model sources, and how to inspect available models |
| [Orca agents](orca-agents.md) | Every agent id Orca can launch and what OrcaCompass does with each one |
| [Model data](model-data.md) | Data sources, cache timing, snapshot dates, and maintaining shared scores |
| [Roadmap](roadmap.md) | Areas for future work and known limitations |
| [Changelog](changelog.md) | Changes by release |
| [Contributing](contributing.md) | Development setup, checks, and contribution guidelines |
| [Community and support](community.md) | Where to ask questions, report bugs, and get help |

To build, test or change OrcaCompass itself, see
[CONTRIBUTING.md](https://github.com/manomilano/orca-compass/blob/main/CONTRIBUTING.md).

## Vocabulary

| Term | Meaning |
| --- | --- |
| **Agent** | A coding CLI Orca can launch as a worker: `claude`, `codex`, `cursor`, `grok`, `antigravity`, `opencode`, `muse` |
| **Need** | How strong a model the job requires on each axis (`coding`, `agentic`, `reasoning`): `min`, `low`, `mid`, `high`, `top` |
| **Tier** | `light`, `daily`, `advanced`, `frontier`: the level a job requests (`--tier` is shorthand for the same need on every axis) and the strength of a model in the evidence (its band per axis and its evidence class) |
| **Cost tier** | What a model costs, from its blended price: `economy`, `standard`, `premium`, `xpremium`. Named apart from the tier: a model can be `standard` by price and Frontier by evidence |
| **Demand** | How much the job needs to think: `low`, `mid`, `high`, `top`. Separate from the tier |
| **Effort** | The reasoning level passed to the agent: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| **Route** | One recommendation: agent, model, effort, plus `launchArgs` for `orca orchestration worker-start` |
| **Usage pool** | A rate-limit window Orca reports for an agent: `session`, `weekly`, `monthly`, `fableWeekly`, or a named bucket |
| **Quota bucket** | One limit enforced on its own: a provider, an account and a usage window. Routes are ranked by the pace score of their most restrictive bucket (window time elapsed minus reported and reserved usage; for a 5-hour window, the capacity left) |
| **Reservation** | The percentage points a routed worker holds on each bucket it draws on, until Orca's usage covers it. Rebuilt from the worker records on every refresh, never accumulated |
| **Effective / prospective usage** | Reported usage plus reservations; plus this worker's own buffer. The risk thresholds apply to the prospective usage |
| **Preference (pin)** | Your favorite route for a tier; used while its prospective usage stays below `preferRiskLimit` |
| **Ban** | A model id or catalog family that is never routed |
| **Rejection** | A model an agent refused at launch (found by `verify`); skipped for `rejectionTtlHours` (1 hour by default), or until you ask to unblock it |
| **Last-resort agent** | An agent used only when nothing else can take the job (OpenCode by default) |
