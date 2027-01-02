---
description: Reference for every orcacompass command, flag, JSON field and exit code.
---

# Commands

Look up each `orcacompass` command's flags, writes, JSON fields and exit codes.
For installation instructions, start with [Getting started](getting-started.md).
Code: `src/cli.ts`.

## Command index

| Command | What it does | Section |
| --- | --- | --- |
| `install` | Installs or updates the CLI, then its matching Skill | [`install`](#install) |
| `setup` | First-time setup, in a terminal or from chat | [`setup`](#setup) |
| `route` | Recommends an agent, model and effort for a job and reserves its quota | [`route`](#route) |
| `verify` | Checks whether a just-started worker's agent accepted its model | [`verify`](#verify) |
| `release` | Ends the quota reservation of a finished worker | [`release`](#release) |
| `rejected` | Lists or clears models agents refused at launch | [`rejected`](#rejected) |
| `history` | Lists, enables, disables or clears local routing decision history | [`history`](#history) |
| `status` | Shows agents, usage and reservations per quota, the pick per tier and data ages | [`status`](#status) |
| `tiers` | Shows every model's tiers and the numbers behind them | [`tiers`](#tiers) |
| `ranking` | Lists profiles of discovered models | [`ranking`](#ranking) |
| `agents` | Shows which agents are used or skipped; changes the selection | [`agents`](#agents) |
| `prefer` | Lists or sets a favorite route per tier and its risk limit | [`prefer`](#prefer) |
| `ban` / `unban` | Lists, adds or removes model and family bans | [`ban` / `unban`](#ban-unban) |
| `refresh` | Downloads fresh model metadata, rebuilds the placement table | [`refresh`](#refresh) |
| `update` | Fetches the latest release and runs its installer; `--check` only looks | [`update`](#update) |
| `auto-update` | Inspect eligibility or enable unattended CLI installation after confirmation | [`auto-update`](#auto-update) |
| `update-mode` | Shows or sets whether OrcaCompass looks for new releases | [`update-mode`](#update-mode) |
| `no-quota` | Shows or sets whether an Antigravity account Orca reports no quota for may run when you name it | [`no-quota`](#no-quota) |
| `uninstall` | Removes the Skill; a full `--global` run also removes the CLI | [`uninstall`](#uninstall) |

Also: `--help` (aliases `help`, `-h`) prints the usage text, and `--version`
(aliases `version`, `-v`) prints the installed version.

## Synopsis

```text
orcacompass route --need coding=<l>,agentic=<l>,reasoning=<l> | --tier <light|daily|advanced|frontier> [--agent <id>]... [--exclude-agent <id>]... [--demand <d>] [--effort <e>] [--use <agent>/<model>] [--dry-run] [--tier-reason <text>] [--skill <version>] [--json]
orcacompass verify --dispatch <id> [--reservation <id>] [--wait <seconds>] [--json]
orcacompass release --reservation <id> | --dispatch <id> | --all [--outcome completed|cancelled|failed-before-launch] [--json]
orcacompass rejected [--json]
orcacompass rejected --clear [--agent <id>] [--model <id>] [--json]
orcacompass history [--limit <n>] [--since <iso-date>] [--agent <id>] [--json]
orcacompass history enable | disable [--json]
orcacompass history clear [--before <iso-date>] [--json]
orcacompass status [--json]
orcacompass ranking [--axis <coding|agentic|reasoning>] [--json]
orcacompass tiers [--axis <coding|agentic|reasoning>] [--json]
orcacompass agents [--json]
orcacompass agents disable|enable|only <id>... [--json]
orcacompass agents reset [--json]
orcacompass prefer [--json]
orcacompass prefer <tier> <agent> [model] [--json]
orcacompass prefer clear <tier>|--all [--json]
orcacompass prefer --risk-limit <percent> [--json]
orcacompass ban [<model-or-family>...] [--json]
orcacompass unban <model-or-family>... [--json]
orcacompass refresh [--json]
orcacompass setup
orcacompass setup --summary --json
orcacompass setup --yes --json
orcacompass setup --preview [--stdin] --json
orcacompass setup --apply --stdin --json
orcacompass setup --json
orcacompass setup --complete [--json]
orcacompass setup --skip [--json]
orcacompass install [-g|--global | -l|--local] [-y|--yes] [-a|--agent <name>]... [--skill-only]
orcacompass update [same options as install]
orcacompass update --check [--json]
orcacompass update-mode [notify|off] [--json]
orcacompass no-quota [on|off] [--json]
orcacompass auto-update [enable|disable] [--accept-risk] [--json]
orcacompass uninstall [same options as install]
orcacompass --help
orcacompass --version
```

## What each command writes

"Table caches" means the placement table (`placements.json`) plus the evidence
and model-list caches that a rebuild refreshes. The table is rebuilt only when
stale; see [Tiers and routing](tiers-and-routing.md#when-placement-runs).

| Command | Writes |
| --- | --- |
| `route` | Table caches when stale; `reservations.json`: a reservation when the result is `ok` (not with `--dry-run`); `history.json` when decision history is enabled (not with `--dry-run`) |
| `verify` | `rejected-models.json` when the verdict is `rejected`; `reservations.json`: the worker's reservation; `history.json`: Dispatch id and launch state on a matching recorded reservation |
| `release` | `reservations.json`; `history.json`: outcome and end time on a matching recorded reservation |
| every command that reads usage | `reservations.json`, when Orca's usage snapshot changed or a reservation was reconciled |
| `rejected` | Nothing; `--clear` empties `rejected-models.json`, or with `--agent` or `--model` removes only the refusals they name |
| `history` (list) | Prunes expired or excess records in `history.json` when needed (creates no file if absent) |
| `history enable`, `history disable` | `history.enabled` in the config (`disable` removes the key) and `enabledAt` in `history.json` |
| `history clear` | `history.json` (removes all records, or those before `--before`) |
| `status`, `ranking`, `tiers` | Table caches when stale |
| `agents` (list) | Table caches when stale |
| `agents disable`, `enable`, `only`, `reset` | `allowAgents`, `denyAgents` in the config |
| `prefer` (list), `prefer clear`, `prefer --risk-limit` | `pins`, `preferRiskLimit` in the config (list writes nothing) |
| `prefer <tier> <agent> [model]` | `pins`; table caches when stale |
| `ban`, `unban` | `banModels` in the config when adding or removing entries; table caches when stale, including when only listing bans |
| `refresh` | Evidence and placement caches, always rebuilt |
| `setup` | The agent, favorite, ban and risk-limit keys above |
| `setup --json` | Table caches when stale |
| `setup --summary`, `setup --preview` | Discovery caches only, no config or reservation changes |
| `setup --yes`, `setup --apply` | Create the config if absent, apply only requested edits, refresh stale caches |
| `setup --complete` | An empty config if absent; table caches when stale |
| `setup --skip` | An empty config if absent; table caches when stale |
| `install`, `update` | Agents' skills folders; a global npm package |
| `auto-update`, `auto-update enable` | Eligibility in `update.json` and temporary `.orcacompass-write-*` probes under the global prefix; `enable` also writes the consent receipt and `update.mode` |
| `auto-update disable` | Revokes the consent receipt, clears obsolete failed or downgrade-pause notices in `update.json`, and changes `auto` to `notify` in the config |
| Automatic worker | The waiter and install locks in the same profile, account install locks, a recovery journal, private `install-*` staging folders, the global package and matching user Skills. See [Updates](configuration.md#updates) for paths. |
| `update --check` | `update.json` in the cache folder |
| `update-mode notify`, `update-mode off` | `update.mode` in the config (list writes nothing) |
| `no-quota on`, `no-quota off` | `allowNoQuotaAgents` in the config (`off` removes the key) |
| every other command, at most once per `update.checkIntervalHours` | `update.json` in the cache folder, from the [update check](#the-update-check), with the short-lived locks `update.json.lock` and `update.lock` |
| `route`, `setup` when they pass an update notice on | `update.json` (not with `--dry-run`) |
| `uninstall` | Selected Skill files. Full global removal also removes the CLI and matching account consent receipts, changes saved `auto` to `notify` in this profile, and clears obsolete failure notices and downgrade-pause state in `update.json`. |

A command that edits the config creates the file when none exists, even when
it has nothing to remove (`agents reset`, `prefer clear`, `unban`,
`update-mode`, `no-quota off`, `history disable`). The Skill
offers setup only while there is no config file, so it stops offering it then;
run `orcacompass setup` yourself if you still want it.

## Conventions

Agent IDs throughout the CLI are `claude`, `codex`, `cursor`, `grok`, `antigravity`,
`opencode`, `muse`, in any letter case. Tier and demand names are
case-insensitive too. The axes and levels of `--need` and the values of
`--axis` are case-sensitive: write `coding=high`, not `coding=HIGH`.

Unknown agent ids are handled differently by command:

- `agents`, `prefer`, `rejected --clear --agent`, `history --agent`: refused, exit 1.
- `route`: routing continues with a warning suggesting the ID you probably
  intended, such as `unknown agent "cursor-agent" in --exclude-agent: nothing
  excluded for it (did you mean cursor?)`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Answered. For `route` this covers `ok`, `decide` **and** `none`: check `status` in the output |
| 1 | Usage or runtime error, invalid patch, setup canceled (including Ctrl+C or EOF), or a route whose quota could not be reserved |
| 2 | Config error: `config error: <path>: <message>` |

## `install`

Installs or updates the CLI, then the Skill that matches its version.

Run `npx orcacompass install` from your project.

| Flag | Meaning |
| --- | --- |
| `-g`, `--global` | Install the Skill user-wide |
| `-l`, `--local` | Accepted as the project default; it cannot be combined with `--global` and is not passed to the Skill installer |
| `-y`, `--yes` | Passed to the Skill installer, which then accepts its defaults |
| `-a`, `--agent <name>` | Repeatable. Passed to the Skill installer |
| `--skill-only` | Skip the CLI check and installation entirely |

The default is a project Skill. Without `--global`, the interactive Skill
installer may ask Project or Global; keep its Project default for a local
installation.

Steps:

1. Unless `--skill-only` is given, read the globally installed version with
   `npm ls --global`. Install a missing or older CLI with
   `npm install -g orcacompass@<this version>`; keep an already current CLI.
   An older installer refuses to downgrade a newer CLI or replace its Skill.
   Copies in npx's cache or project-local installations do not count as global
   installations.
2. After the CLI step succeeds, install the Skill with
   `npx -y skills@1 add <package folder>`, the
   [`skills`](https://github.com/vercel-labs/skills) installer pointed at the
   Skill inside this package, so the Skill matches this CLI version.

Both steps run attached to the terminal, so their questions and output reach
you. Without a terminal it exits 1 unless `--yes` is given. It exits 1 when
either step fails, naming the step that failed and how to finish by hand.

::: info Windows
OrcaCompass disables telemetry only in its `skills` subprocesses to avoid an
upstream shutdown crash. It does not change your environment or npm's settings.
:::

## `setup`

See [Getting started](getting-started.md#first-time-setup) for terminal navigation.

| Form | What it does |
| --- | --- |
| `setup` | Accept recommendations with Enter or edit settings. Repeat runs open the menu. Requires a terminal |
| `setup --summary --json` | Compact discovery and active overrides |
| `setup --yes --json` | Save defaults if absent, keep any existing file unchanged and return the summary |
| `setup --preview --json` | Read-only examples for all tiers, agents, selected families and favorite options. Add `--stdin` to preview a patch |
| `setup --apply --stdin --json` | Validate one patch, write once and return the effective summary |
| `setup --json` | Full discovery and settings for compatibility |
| `setup --complete` | Marks chat setup complete, including unchanged defaults |
| `setup --skip` | Declines setup: keeps existing settings or defaults and stops the chat offer |

Choose one mode per call. Summary and preview use one snapshot per call.
Setup never launches a worker or writes the reservation ledger. The summary
includes `configured`, `configPath`, `availableAgents` (IDs and discovered model
counts after exclusions, including models that may need a manual preference),
`recommendation`, any `overrides`, `warnings` and `unavailableTiers`. Check
`ready` for at least one usable tier and `unavailableTiers` for gaps.
Saving settings can succeed even when there are no usable routes.

For example, save this as `patch.json` to disable Grok, prefer Codex for
daily tasks, clear the Light favorite and adjust model blocks and the limit.

```json
{
  "agents": { "disable": ["grok"] },
  "pins": { "daily": { "agent": "codex" }, "light": null },
  "banModels": { "add": ["claude-haiku"], "remove": ["old-model"] },
  "preferRiskLimit": 85
}
```

```sh
orcacompass setup --preview --stdin --json < patch.json
orcacompass setup --apply --stdin --json < patch.json
```

- Omitted fields keep their values. Supply one JSON object. Unknown keys,
  bad types, empty ID lists and conflicts fail before writing.
- Use non-empty arrays of known agent IDs in `agents.enable` and
  `agents.disable`, with no overlap. Use `agents.only` alone for an explicit
  allowlist. Use `{"agents":{"reset":true}}` alone within `agents` to clear
  both lists and follow future changes. Selection can include unavailable agents.
- Each of `pins.light`, `pins.daily`, `pins.advanced` and `pins.frontier`
  takes null to clear or an object with `agent` and optional `model`.
  A new pin must use a selected agent and an unblocked model. The model ID
  must match a base or launch ID when that agent lists models. Existing pins
  can become inactive. Preview flags them without clearing them.
- `banModels.add` and `banModels.remove` take disjoint lists of model or family
  IDs, normalized to lowercase. Use base IDs for effort variants. Unmatched
  entries produce warnings and can be removed even after a model disappears.
- `preferRiskLimit` takes a finite non-negative number. The effective limit
  is capped at 100%. The default comes from `defaultPreferRiskLimit`.

`setup --json` prints one document:

| Field | Content |
| --- | --- |
| `configPath`, `configExists` | Where the config lives and whether it exists |
| `orcaAgents` | Orca's agent switches as read, or why they are unknown |
| `config` | Current `allowAgents`, `denyAgents`, `pins`, `preferRiskLimit`, `banModels` |
| `defaultPreferRiskLimit` | 90 |
| `agents` | `agent`, `installed`, `enabledInOrca`, `orcaUsage`, `models` (count), `chosen`, `preselected` (legacy default selection), `verdict` |
| `tiers` | Per tier: `pick`, `preferred`, `options` (agent, `model` to prefer, `blocked`, `usagePercent`: the route's highest prospective usage, or `null` when unknown, `reason`, and on the pick `note` when its task coverage could not be verified), `warnings`. A tier's explicitly preferred route stays visible here even when `upgraded: true` (automatic structural upgrades stay on their own tier) |
| `families` | Each discovered family with its models and whether it is banned |
| `update` | Optional: a newer release is out; see [Update notices](#update-notices) |

`setup --complete` creates an empty config when absent and preserves an
existing file, so `configExists` becomes true even when all answers kept their
defaults. Text output is `Setup complete. Config: <path>`; with `--json` it
returns the same document as `setup --json`.

`setup --skip` writes an empty `{}` config file when none exists, so the Skill
stops offering setup; defaults then apply (agents follow Orca's switches).
`setup --skip --json` returns `{ configPath, agentsUsed, orcaAgents }`, plus
`update` when there is an [update notice](#update-notices).

## `route`

Recommends one agent, model and effort for a job and reserves the quota its
worker will draw on. Needs a tier or an explicit need per axis.

```sh
orcacompass route --need coding=high,agentic=mid,reasoning=low --demand high --agent claude --agent codex --json
```

| Flag | Meaning |
| --- | --- |
| `--need <axes>` | All three axes: `coding`, `agentic`, `reasoning`, each `min`, `low`, `mid`, `high` or `top`; no spaces |
| `--tier <t>` | Shorthand for equal needs: `light`, `daily`, `advanced`, `frontier`; mutually exclusive with `--need` |
| `--tier-reason <text>` | Optional nonempty explanation from the coordinator, returned in JSON and text. The Skill keeps routine classification in the tool exchange and explains it in chat on request |
| `--skill <version>` | Optional SemVer stamp (up to 256 characters) from the Skill the agent loaded. A mismatch can add an update notice. Missing or invalid stamps and equal versions produce no Skill notice. Routing and reservations work the same way. |
| `--demand <d>` | `low`, `mid`, `high`, `top` (the earlier names `moderate` and `exceptional` are accepted for `mid` and `top`); mapped to an effort through `effortPolicy`. Only models that can apply that effort, or the next higher one they offer, are eligible |
| `--effort <e>` | Exact effort: `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` (`extra-high` is accepted for `xhigh`). Never snapped; routes that cannot apply it are left out |
| `--agent <id>` | Repeatable. Only these agents. Lifts a last-resort agent's status |
| `--exclude-agent <id>` | Repeatable. Not these agents |
| `--use <agent>/<model>` | The Orchestrator's explicit choice after a `decide`: that route is taken despite the risk thresholds and a capability or effort shortfall (naming an effort-variant id such as `cursor/claude-sonnet-5-5-high` launches and reserves that variant's encoded effort). Refused when a quota it draws on is exhausted. A model you banned or an agent refused at launch is not taken either: the result is `none`, and for a refusal `reasons` names the [`rejected --clear`](#rejected) command that unblocks it |
| `--dry-run` | Decide without reserving quota |
| `--no-downgrade` | Accepted and ignored, with a warning: requirements are never lowered automatically |
| `--json` | Machine-readable output |

One of `--need` or `--tier` is required.

::: info No `--model` flag
There is no `--model` flag: an exact model the user named is launched directly.
:::

Text output (illustrative; values vary):

```text
daily → codex · gpt-6.1-terra · medium (high confidence)
  codex gpt-6.1-terra: weekly 20% reported + 1.5 pp reserved (1 worker) + 1.5 pp for this worker = 23% prospective (available), 28.57% of the window elapsed, score +7.07, resets in 5d
  needs coding=low agentic=low reasoning=low from tier daily; eligible routes: 9 across all cost tiers
  cost: standard ($2.00/M blended, maker price)
  coding 77.5 measured, agentic 70 measured, reasoning 78 measured
  effort: medium from tier default, passed as --effort
  selection: quota bucket codex weekly has pace score +7.07 (28.57% of the window elapsed - 21.5% effective usage; bucket 1 of 2 with an eligible route); most economical eligible route in it below the 85% caution threshold
  next best: codex gpt-6.1-sol (weekly 23% prospective, available, weekly pace score +7.07, $4.00/M blended)
  skipped: grok (not enabled in Orca), opencode (last resort: used only when no other agent can take the job)
  reserved rsv_3f9a1c2b7d10: weekly +1.5 pp; after worker-start run: orcacompass verify --dispatch <id> --reservation rsv_3f9a1c2b7d10
orca orchestration worker-start --spec "<task>" --agent codex --model gpt-6.1-terra --effort medium
```

The first line always starts with the requested tier, whatever the pick
costs: an `advanced` request served by a $4 model prints `advanced → …`. The
pick's cost tier is on the `cost:` line.

When no eligible route is below the risk threshold, nothing is picked and the
decision comes back:

```text
daily → your decision: WAIT (14h), USE or LOWER
  no eligible route is below the 90% risk threshold: claude claude-sonnet-5-5 (weekly 94.5% prospective, high risk)
  needs coding=low agentic=low reasoning=low from tier daily; eligible routes: 1 across all cost tiers
  WAIT: until 2026-10-29T14:00:00.000Z (14h); the earliest quota reset is in 14h
  USE: claude claude-sonnet-5-5 with --use claude/claude-sonnet-5-5 (weekly 94.5% prospective, high risk)
  LOWER: claude claude-haiku-5-5 takes the job with lower requirements: below need on agentic (53.5 < 60) (weekly 93.5% prospective, high risk)
  to LOWER, route again with lower --need or --demand; to take one route as it is, add its --use flag
```

### Route JSON

The JSON is the `Decision` type (`src/types.ts`) plus `launch`, the source
fields (`evidenceSource`, `catalogSource`, `scoreSource`) and `placementsBuiltAt`.

| Field | Meaning |
| --- | --- |
| `status` | `ok` (routed and reserved), `decide` (the Orchestrator chooses; see `options`), or `none` |
| `requestedTier`, `tier` | Requested needs shorthand (`light`, `daily`, `advanced` or `frontier`) and the pick's cost tier (`economy`, `standard`, `premium` or `xpremium`; absent without a route and for Cursor `auto`); an eligible pick from a cheaper cost tier is not a downgrade, and one from a pricier cost tier is an upgrade only when no cheaper route is eligible |
| `source` | Where the pick's tier hint came from: `override`, `lineup` or `family`; `evidence` when it has none; `auto` for Cursor `auto`. Where its cost tier came from is `quality.cost.source` |
| `tierReason` | The coordinator's explanation of the requested tier, when supplied. Also included in `reasons`, even when there is no route |
| `downgraded`, `upgraded` | A downgrade falls short of the requested needs; it only happens for a route chosen explicitly (`--use`, or a preferred model). An upgrade is an eligible pick from a pricier cost tier than the one at the step of the requested tier (`economy` for `light`, `standard` for `daily`, `premium` for `advanced`, `xpremium` for `frontier`), when no route at or below that cost tier is eligible |
| `coverageNote` | Informational, not a downgrade: the explicitly chosen model has no benchmark data on an axis the job needs, so task coverage could not be verified. `Manually preferred model; benchmark data unavailable. Task coverage could not be verified.` for the tier's preferred model (also with `--use`), `Explicitly chosen model (--use); benchmark data unavailable. Task coverage could not be verified.` for another `--use` model. Absent when coverage was checked |
| `route` | `{ agent, model, effort }`; `effort` is `null` when it is in the model id or not set |
| `effort` | How the effort was chosen and applied; see [Effort](effort.md#the-effort-object-in-route-json) |
| `launchArgs` | Array to append to `orca orchestration worker-start --spec "<task>"`, one argument per element |
| `launch` | Readable template with a `<task>` placeholder; not shell-escaped, not for automation; `null` without a route |
| `confidence` | `high`, `medium`, `low` |
| `quota` | The route's quota: `status` (the most restrictive prospective status), `binding` (the bucket with the lowest [pace score](tiers-and-routing.md#pace-score)), `score` (that score, before this worker: what the route is ranked by), `remaining`, `prospective`, and `buckets`: for every bucket the route draws on `id`, `pool`, `reported`, `reserved`, `workers`, `effective`, `remaining`, `elapsed` (percent of the window elapsed at the snapshot, or `null` for a 5-hour window and for one without a reset time or a length: those are scored on the capacity left), `score`, `buffer`, `prospective`, `prospectiveStatus`, `resetsAt` (or `null`), `snapshotAt`, `stale`. `null` for a route without a usage window |
| `reservation` | With `ok`: `{ id, state: "pending", buckets: [{ bucket, percentPoints }], expiresAt }`. Absent with `--dry-run` and for a route without a usage window |
| `buckets` | Every quota bucket of the agents considered, highest pace score first, with the same reported, reserved, effective, `elapsed` and `score` fields |
| `options` | With `decide`: `wait` (`{ until?, reason }` or `null`; `until` only when a reset time is reported), `use` and `lower` (routes with `agent`, `model`, `effort`, `tier` (the model's cost tier, or `null`), `quota`, `reason`, the `use` flag that takes them, optional `lastResort: true` for last-resort agents, optional `noQuota: true` for an agent Orca reports no quota for (only with `no-quota` on; ask the user first), and for `lower` the `shortfall`). A preference held back only by `preferRiskLimit` that automatic routing never offers (unranked, older release, or effort variant) comes first under `use` with `preferred: true`, plus `coverageNote` when its coverage is unknown |
| `reasons` | One line per fact behind the choice; the first names the route and, for each bucket it draws on, reported usage, what is reserved, this worker's buffer and the prospective result; the needs line includes `eligible routes: 3 across all cost tiers`, a route adds `cost: standard ($4.00/M blended, maker price)`, and an automatic pick adds a `selection:` line with its bucket's rank and the threshold it passed; a `decide` adds `WAIT:`, `USE:` (including any appended last-resort option) and `LOWER:` lines |
| `warnings` | Downgrade, upgrade, skipped preference (with `(limit 100%: preferRiskLimit <N>% never takes a fully reserved quota)` when `preferRiskLimit > 100` hits a fully reserved quota), last-resort use or handoff (`<agent> is a last-resort agent (lastResortAgents), offered as nothing else can take the job`), and on the picked route: a bucket in the caution range or above (`weekly quota would be 87.5% used with this worker (caution); resets in 14h`) or unknown usage (`usage of codex is unknown: …; routed without a quota check`) |
| `alternatives` | Up to five other eligible routes in rank order, from all cost tiers: `agent`, `model`, `effort`, `tier` (the model's cost tier), `quota`, `confidence`, `blocked` (a quota is exhausted), `reason` |
| `skipped` | `{ agent, model?, reason }` for excluded agents (including an unknown `--agent`), banned and refused models, unranked models, models below the requested needs and models that cannot apply the effort, in every tier. Superseded releases and no-ZDR exclusions are omitted. Preference exclusions appear in `warnings` |
| `needs`, `needsSource` | The three requested levels and whether they came from `need` or `tier` |
| `quality` | Evidence class, cost, coverage, shortfall or overshoot, evidence and per-axis scores, bands, needs and cuts; also on alternatives |
| `quality.class` | Highest evidence band across the axes; independent of cost |
| `quality.cost` | `{ tier, blended, source }` or `null`; `tier` is the cost tier (`economy`, `standard`, `premium` or `xpremium`); `blended` is USD per million tokens, `(3 × inputPerM + outputPerM) / 4`, rounded to two decimals, or `null` without a price; `source` is `override`, `price`, `family`, `lineup`, or `evidence` |
| `evidenceSource` | `network`, `cache`, or `snapshot`; `catalogSource` and `scoreSource` are compatibility aliases |
| `placementsBuiltAt` | Epoch ms when the placement table this route read was built (see [`tiers`](#tiers)); the evidence source says what that build used |
| `update` | Optional, last: a newer release is out; see [Update notices](#update-notices) |

Reported usage is never adjusted: what is reserved for workers is a separate
number next to it, and the effective and prospective usage are derived from
both. See [Quota buckets, reservations and risk](tiers-and-routing.md#quota-reservations-and-risk).

A route is never printed without its reservation. When the reservation ledger
(`reservations.json` in the cache folder) cannot be locked, read or written,
`route` prints nothing on stdout, exits 1, and says on stderr:

```text
error: quota could not be reserved (<cause>): nothing was routed. Fix <cache dir>, or route with --dry-run for an unreserved decision
```

`--dry-run` is the explicit unreserved path: it decides without writing the
ledger and, when the ledger could not be written, adds the warning
`the reservation ledger could not be written: <cause>`. A ledger file that is
not a valid ledger is not an error: it is kept as `reservations.json.corrupt`,
a fresh ledger is written, the workers Orca reports live are reconstructed in
it, and a warning says so.

## `verify`

Checks whether a newly started worker's agent accepted its model, records any
recognized refusal and settles the worker's quota reservation.

```sh
orcacompass verify --dispatch <dispatchId> [--reservation <id>] [--wait 60] [--json]
```

| Flag | Meaning |
| --- | --- |
| `--dispatch <id>` | Required. The `dispatchId` that `worker-start` printed |
| `--reservation <id>` | The `reservation.id` the route returned. Without it, the worker is matched to the oldest pending reservation for the same agent and model |
| `--wait <seconds>` | 0–60, default 60. `0` returns `unknown` immediately |
| `--json` | Machine-readable output |

It runs `worker-show --full`, then `worker-read` with 1.5 s between polls:
`--source terminal` for a terminal worker, and `--source auto` (the chat) for
a structured worker or a terminal Orca has released. The total budget includes the initial lookup, reads and polling delays;
a verdict returns early. Each Orca command is limited to the remaining budget
and at most 20 s. A worker that has been working for 8 s without a refusal is
`started`; one that stopped without `worker_done` is `stalled` after 3 s once
its task prompt has been seen. `verify` exits 0 whatever the verdict.

Output fields:

| Field | Meaning |
| --- | --- |
| `status` | `started`, `reported`, `rejected`, `stalled`, `failed`, `unknown` |
| `dispatchId`, `taskId`, `agent`, `model` | From Orca's `worker-show`. `model` is the id the worker was started with |
| `launchIds` | Only when Orca reports the launch under more than one id (`x-high` as model `x` with effort `high`): all of them, `model` first |
| `message` | With `rejected`: the agent's refusal, in its own words, or Orca's report of it in a structured worker's chat |
| `detail` | One line: what was seen |
| `tail` | With `stalled`, `failed`, `unknown`: the last lines of the worker's output (its terminal, or what the agent wrote and what Orca reported going wrong in its chat). With `failed` and no output: the error Orca recorded for the worker |
| `unsent` | `true` with `unknown` when the agent stayed idle and the task never appeared in its terminal or chat: the prompt was probably not sent yet. Do not reroute |
| `cleanup` | Orca argv lists to run in order before a replacement (`worker-stop`, then `worker-release`; only `worker-release` when the worker already exited) |
| `skippedForHours` | With `rejected`: how long routes skip this agent and model (`rejectionTtlHours`, 1 by default). `0` when `rejectionTtlHours` is `0`: nothing is remembered. Absent when Orca reported no agent for the worker, so the refusal could not be saved |
| `next` | What the orchestrator does next, in order. For `rejected` and `failed` this includes the `worker-start --task <taskId> --retry-of <dispatchId>` command for a replacement. For `rejected` it ends with what to tell the user (the refused model, why, what replaced it, how long it is skipped) and the `orcacompass rejected --clear --agent <agent> --model <model>` command to run only when the user asks to unblock or retry the model sooner; when nothing was saved, it says to route the replacement with `--exclude-agent <agent>` instead |

The JSON also carries `reservation` (`{ id, state }`, or `null` when none
matched). The verdict moves the reservation on: a worker that `started` is
marked `running` (the same record, nothing is reserved twice; a late `verify`
also revives a record whose end was only inferred from a timeout), and so is a
`stalled` one; `unknown` (for example with `--wait 0`) binds the reservation
to the Dispatch but leaves it `pending`, so Orca's worker list moves it on at
the next `route` or `status`, or `pendingMinutes` abandons it; `reported`
marks it `completed`; a `rejected` model consumed nothing, so its
reservation is released at once; a `failed` worker keeps its reservation
until a fresh usage snapshot covers it. A reservation already bound to
another Dispatch is never moved: `reservationError` says
`reservation <id> is bound to dispatch <x>, not <y>; nothing changed`.

OrcaCompass saves a `rejected` verdict to the cache when Orca reports the
worker's agent and model (`skippedForHours` is then present). Every route then skips
that agent and model for `rejectionTtlHours` (1 hour by default), unless
[`rejected --clear`](#rejected) forgets the refusal sooner. See
[Verify and rejections](verify-and-rejections.md).

## `release`

Ends the quota reservation of a worker.

```sh
orcacompass release --dispatch <dispatchId>                 # the worker finished
orcacompass release --dispatch <dispatchId> --outcome cancelled
orcacompass release --reservation <id> --outcome failed-before-launch
orcacompass release --all                                   # forget every reservation
```

| Outcome | Effect |
| --- | --- |
| `completed` (default) | The worker finished. Its reservation keeps counting until Orca's next usage refresh covers what it consumed, then it is released |
| `cancelled` | The worker was stopped after it had worked: held the same way |
| `failed-before-launch` | Nothing ran. The reservation stops counting at once |

A worker that is never released is closed when Orca reports it as finished
(checked on later calls), and a reservation nobody confirmed is abandoned
after `reservations.pendingMinutes` (marked `inferred: true`; an explicit
`release`, including `--outcome failed-before-launch`, replaces a
timeout-inferred end cleanly). `--reservation` with a `--dispatch` other
than the one the reservation is bound to changes nothing and exits 1:
`reservation <id> is bound to dispatch <x>, not <y>; nothing changed`. `--json` returns `{ reservation }` (or
`{ cleared }` with `--all`). See
[Reservations](tiers-and-routing.md#reservations).

## `rejected`

Lists models that agents refused at launch and that routes still skip, or
forgets them. A refusal is skipped for `rejectionTtlHours` (1 hour by
default) and then expires by itself; `--clear` unblocks a model sooner.

```sh
orcacompass rejected                                                    # agent, model, age, the agent's words
orcacompass rejected --clear --agent claude --model claude-sonnet-5-5   # forget one refusal
orcacompass rejected --clear --agent codex                              # forget every refusal of one agent
orcacompass rejected --clear --model claude-sonnet-5-5                  # forget a model under every agent
orcacompass rejected --clear                                            # forget them all
```

| Flag | Meaning |
| --- | --- |
| `--clear` | Forget saved refusals: all of them, or only the ones `--agent` and `--model` name. Routes can pick a forgotten model again at once |
| `--agent <id>` | With `--clear`: only refusals by this agent. An unknown agent id is a usage error |
| `--model <id>` | With `--clear`: only refusals of this model id, as `orcacompass rejected` lists it (the launch id that was refused), matched exactly |
| `--json` | Machine-readable output |

`--agent` and `--model` without `--clear` are a usage error (exit 1). A
targeted `--clear` that names no saved refusal changes nothing and exits 0:
it prints `no saved refusal of <agent> <model>` and what is still skipped.
Otherwise it prints `forgot 1 refused model: claude claude-sonnet-5-5`;
`--clear` alone prints `forgot <n> refused models`.

`--json` returns `{ rejectionTtlHours, cleared, rejections }`; `cleared` is the
number forgotten by `--clear` (0 otherwise) and `rejections` the refusals
still skipped.

## `history`

Reads and manages the local history of routing decisions (`history.json` in
the cache folder). Recording is **on by default** (keeping up to 50 decisions
for 7 days) to help improve the performance of the dedicated plugin
[Compass Companion](https://github.com/manomilano/compass-companion). Turn it
off at any time with `orcacompass history disable` (or set
`"history": { "enabled": false }` in the config).

```sh
orcacompass history [--limit 20] [--since 2026-10-28] [--agent codex] [--json]
orcacompass history disable                                   # stop recording, keep saved records
orcacompass history enable                                    # turn recording back on
orcacompass history clear [--before 2026-10-01] [--json]
```

| Form / Flag | Meaning |
| --- | --- |
| `history` | Lists recorded decisions, newest first, as a short table (or full records with `--json`) |
| `--limit <n>` | Return at most `n` newest matching records (positive integer) |
| `--since <iso-date>` | Include only decisions at or after this ISO-8601 date (`YYYY-MM-DD`, UTC midnight) or timestamp with explicit `Z` or `±HH:MM` offset |
| `--agent <id>` | Include only decisions whose selected agent matches `<id>` (unknown ids exit 1) |
| `history disable` | Turns recording off in the config while keeping previously recorded decisions |
| `history enable` | Turns recording back on in the config (the default) and records `enabledAt` |
| `history clear` | Removes every recorded decision, or with `--before <iso-date>` (same ISO date/offset format) removes records strictly before that time plus any expired or excess under retention |
| `--json` | Machine-readable output |

When recording is on, every live `route` call appends one immutable record,
whatever its status (`ok`, `decide` or `none`). `route --dry-run` is never
recorded. Later commands may only fill in lifecycle facts on the record of
their own reservation: `verify` binds `dispatchId`, sets `launch` to
`confirmed` (`started` or `reported`), `refused` (`rejected`) or leaves it
`unknown` (once `confirmed` or `refused`, `launch` is final), and fills in
`outcome` and `endedAt` from the settled reservation state when `verify` ends
the reservation (`rejected` → `failed-before-launch`, `reported` → `completed`,
`failed` → `cancelled`); `release` adds `outcome` and `endedAt`.
`release --all` and timeout-inferred ledger closures leave `outcome` and
`endedAt` as `null`.

Retention is bounded to `history.maxRecords` (50 by default) and
`history.maxDays` (7 by default; see [Decision history](configuration.md#history)).
Records dropped by count or age are removed from disk automatically on every
write (including `history clear --before`) and whenever `history` is read,
including while recording is off. History writes use an exclusive lock
(`history.lock`) with a 2-second bounded wait and atomic file replacement: if
the file cannot be locked, read or written, `route` still succeeds as usual and
adds a warning. An unreadable `history.json` is backed up to a single
`history.json.corrupt` file and started fresh (if the backup copy itself fails,
the original file is preserved); a file written by a newer schema version is
left untouched with a warning (`history clear` exits 1 on a newer-format file;
remove the file by hand if you want to reset it).

`--tier-reason`, task/prompt text and raw launch commands are omitted from
recorded decisions. Stored agent, model, reservation, dispatch and pool
identifiers are validated against safe allowlists, and copied reasons,
warnings, alternatives, skipped reasons and opaque external diagnostics are
sanitized to redact absolute paths, emails, tokens, credentials, environment
assignments and prompt flags before writing.

`history --json` returns:

| Field | Meaning |
| --- | --- |
| `enabled` | Whether recording is currently on |
| `enabledAt` | Epoch ms when recording was turned on, or `null` when off or unknown |
| `retention` | `{ maxRecords, maxDays }` in force |
| `total` | Total matching records before `--limit` |
| `truncated` | `true` when `--limit` cut the returned list |
| `warning` | Optional: present when the history file could not be read, pruned or parsed (for example, a newer schema version or a recovered corrupt file) |
| `records` | Matching decision records, newest first: `id`, `at`, `request`, `result` (`status`, `agent`, `model`, `effort`, `costTier`, `confidence`, `selection`: `automatic`, `preferred`, `use` or `null`), `quota` (buckets with `pool`, `window`, `windowMinutes`, `reported`, `reserved`, `buffer`, `prospective`, `elapsed`, `score`, `binding`), `reasons`, `warnings`, `alternatives`, `skipped`, `reservationId`, `dispatchId`, `launch`, `outcome`, `endedAt` |

`history enable --json` and `history disable --json` return
`{ configPath, enabled, enabledAt, retention }`. `history clear --json` returns
`{ removed, remaining }` (plus `before` in epoch ms when `--before` was given).

## `status`

Shows the whole routing picture in one call: which agents are available, the
reported, reserved and effective usage of every quota, the workers holding
reservations, and what each tier would pick now. It reserves nothing.

Text output contains:

- The evidence source, model count and age, then the placement table's age and
  version (`placements: built 2h ago (orcacompass <version>)`, or `built now:
  no table yet` when this call rebuilt it, plus `placements: could not be
  saved: …` when the cache folder is not writable).
- A warning under the evidence line when the evidence in use is older than
  the snapshot bundled with the installed release.
- Orca's agent switches.
- Each agent with its note, model count, usage state (`usage ok, updated 3m
  ago`; `usage retained (<error>), updated 12m ago` when the windows shown are
  kept from an earlier reading because Orca's refresh failed—with or without
  windows left—or Orca could not be read) and, per quota, a line
  such as `weekly 50% reported + 3 pp reserved (2 workers) = 53% effective,
  available; 91.67% of the window elapsed, score +38.67; resets in 14h`: the
  clock of the window and its [pace score](tiers-and-routing.md#pace-score).
  A 5-hour window says `short window (scored on the capacity left)` instead of
  the elapsed share, and a longer one without a reset time or a length says
  `no window clock (scored on the capacity left)`.
- The reservations that count against quota: id, route, state and the points
  held on each reported window not yet settled (or `none of its windows is
  reported now`).
- A warning when the reservation ledger could not be written, or was
  unreadable and rebuilt.
- The pick and up to three alternatives per requested tier, from any cost
  tier that is eligible, or the decision that would come back. Explicitly
  preferred routes remain visible on their tier even when `upgraded: true`
  (automatic structural upgrades stay on their own tier). A pick whose cost
  tier is not the one at the step of its tier names it: the pick for
  `advanced` ends with `(standard cost tier)` when a $4 model serves it. A
  pick with no benchmark data on a needed axis gets a `note:` line with the
  informational reason. On `decide`, the decision line names each kind of
  `USE` option, for example `nothing is routed automatically; your decision:
  …, use 1 route (held only by preferRiskLimit)` or `(last resort)`, reserving
  `nothing below the risk threshold` for routes above the risk threshold.
- Banned and refused models.
- Unclassified models, under `unclassified (not routed automatically)`: the
  first 15 per agent (the JSON has all of them), preferred ones first and
  marked `(preferred for <tier>)`, since a preference routes one for its tier.
- The update check: `update: notify (default); 0.2.7 installed, 0.2.8 is
  available, run orcacompass update --global --yes (or orcacompass update
  --yes in a project); checked 3h ago`, with `; last check failed: <error>`
  when the last lookup failed.

`--json` fields:

| Field | Meaning |
| --- | --- |
| `now` | Epoch ms of the call |
| `riskThresholds` | The configured `cautionPercent` and `highPercent` |
| `reservations` | Every reservation record: `id`, `state`, `live` (whether it counts), `agent`, `model`, `tier` (the buffer row: `minimal` or a cost tier), `effort`, `pools` (every window the model is declared to draw on), `settled` (windows a fresh reading already covers), `inferred` (`true` when closed or abandoned only by timeout), `plan`, `dispatchId`, timestamps, and `buckets` with the `percentPoints` held on each: when a readable snapshot of the record's quota identity exists, `buckets` lists the actual reported windows the record draws on (every window of a declared Antigravity group including dynamic lengths such as 1-day, with no unreported `session`/`weekly` alongside quota groups and no Claude `monthly` on accounts without one); otherwise it falls back to declared `pools` with the buffer of the reserved plan. `percentPoints` is `0` when the record is not live or the window is settled (`settled: true`) |
| `ledgerError` | Present when the reservation ledger could not be written |
| `ledgerRecovered` | Present when the ledger file was unreadable: it was kept as `reservations.json.corrupt` and rebuilt, and this says what was reconstructed |
| `evidence` | The evidence summary: `source`, `fetchedAt`, `models`, `generatedAt` |
| `evidenceWarning` | `null`, or a warning when the evidence in use is older than the snapshot bundled with the installed release. The same text is added to `route` warnings; `orcacompass refresh` clears it |
| `placements` | `builtAt`, `age` in ms, `version`, `rebuilt` (why this call rebuilt it, or `null`), `saveError` (or `null`) |
| `orcaAgents` | Orca's agent switches as read, or `null` |
| `agents` | One row per agent: `agent`, `installed`, `enabledInOrca`, `models` (count), `usage` (`null` or `status`, `updatedAt`, `plan`, `error`, `retained` when the windows are kept from an earlier reading (Orca's refresh failed—including an empty-window failure standing in from the stored snapshot of the same account—or Orca could not be read), and `pools`: per quota bucket `name`, `reported` (also as `usedPercent`), `reserved`, `workers`, `effective`, `remaining`, `elapsed` (percent of the window elapsed at the snapshot, or `null` for a 5-hour window and for one without a reset time or a length: those are scored on the capacity left), `score` (the pace score, or `null` when usage is unknown), `status`, `resetsAt`, `snapshotAt`, `stale`), plus `note` and `skipped` when they apply |
| `banned` | `{ agent, model }` pairs |
| `rejected` | Active refusals |
| `tiers` | Per tier: `status`, `pick` (with `note` when the pick's task coverage could not be verified, see `coverageNote` under `route`), `alternatives`, `warnings`, and `options` when the status is `decide` |
| `unclassified` | `{ agent, model }` pairs that are never routed automatically; `preferredFor` lists the tiers whose model preference names one, which routes it for that tier |
| `update` | Always present, never throttled: `mode` (`notify`, `auto` or `off`, after the environment switches), `source` (`config`, `default` or `environment`), `variable` (the environment variable that turned checks off, when `source` is `environment`), `checkIntervalHours`, `current`, `latest` (the last stable release npm reported, or `null`), `available`, optional `kind`, `message`, `command` and `reason` (an installed or failed event can carry advice even when `available` is false), `automatic` (consent, eligibility and reason, candidate, phase, highest observed version, downgrade pause, last result and retry time), `lastCheckAt` (last answer), `lastAttemptAt`, `lastError` (`{ at, message }` or `null`), `notified` (the releases you were told about, newest first, as `{ version, at }`, at most 8; `[]` when none); times are epoch ms or `null`. `message` and `command` appear only when `mode` is not `off`: with updates off, the facts stay and there is no advice |

## `tiers`

Shows every model's place in the placement table, with the words and numbers
behind it.

Text output prints the table's age and version, then models grouped by cost
tier with their evidence profiles. The header shows the configured `costBands`,
by default:

```text
cost: economy < $1 ≤ standard < $5 ≤ premium < $12 ≤ xpremium (per million tokens, 3:1 blended)
```

The models follow under the headers `economy:`, `standard:`, `premium:` and
`xpremium:`, one line each:

```text
standard:
  claude claude-sonnet-5-5  standard $4.00/M price  evidence frontier  coding 80.0 F measured(5)  …
```

`--axis <coding|agentic|reasoning>` instead groups by that axis's evidence bands
and prints its capability cuts. Those keep the tier names, because they
measure strength, not cost. For example (the numbers come with the evidence
snapshot and can change):

```text
coding: light < 56 ≤ daily < 72 ≤ advanced < 79 ≤ frontier; the top need takes 83.5 or more
```

The table is rebuilt first when stale (see
[Tiers and routing](tiers-and-routing.md#when-placement-runs)).

`--json` prints the table file plus `age` in milliseconds: `schemaVersion: 6`,
`version`, `builtAt`, `builtWith` (containing `tierOverrides` and `costBands`),
`sources`, `bands`, `topBands`, and `agents` with each model's `profile`.

## `ranking`

Lists each discovered model once, with its agents. Rows show the cost tier,
blended price (or `no price`) and source, then `evidence <class>` and the three
axes' scores, bands and evidence labels. A hint appears only when it decided the
cost tier. The default order is descending cost tier, descending evidence class,
descending total axis score (equal weights), then model id; `--axis` instead
sorts by that axis's score and prints only that axis.

`--json` returns `generatedAt`, `sources`, `bands`, `topBands` and `models`:

| Model field | Meaning |
| --- | --- |
| `id`, `agents` | Base model id and agents that offer it |
| `class` | Highest evidence band, or `null` when unranked |
| `cost` | `{ tier, blended, source }` or `null`, with the same meaning as `quality.cost` in route JSON |
| `axes` | Per-axis raw score, band, evidence label, benchmark count and provenance |
| `hint` | Classification hint or `null`; retained in JSON even when price decides the cost tier |

## `agents`

Shows which agents are used or skipped, explains why, and lets you change
the selection.

```sh
orcacompass agents
```

Example (illustrative):

```text
orca agent switches: read from …\profile-state.db (experimental); disabled: grok
config: C:\Users\you\AppData\Roaming\orcacompass\config.json

agent        installed  enabled in Orca  Orca usage   chosen  verdict
claude       yes        yes              ok           yes     used
codex        yes        yes              ok           yes     used
cursor       yes        yes              ok           yes     used
grok         yes        no               unavailable  yes     not used: not enabled in Orca
antigravity  yes        yes              ok           yes     used
opencode     yes        yes              unknown      yes     used as last resort
muse         no         yes              unknown      yes     not used: not installed
```

The verdict's reason is the strongest one that applies: `excluded by config`,
`excluded by request`, `not enabled in Orca`, `not signed in or unavailable`,
`not installed`, `not signed in`, `no models`. An Antigravity account Orca
reports no quota for shows `not used: Orca has no quota data for this account, which may be billed per use: check with the user before allowing it with orcacompass no-quota on`
while [`no-quota`](#no-quota) is off, and `offered only: no quota data: used
only when named with --use or as the only --agent` while it is on. The text
output also prints a `no-quota: on|off` line, and `--json` carries
`allowNoQuotaAgents`.

`agents --json` (the list) returns `orcaAgents`, `configPath`, `allowAgents`,
`denyAgents` and `agents`: one row per agent with `agent`, `installed`,
`enabledInOrca`, `orcaUsage`, `orcaUsageError` (when usage is not `ok`),
`chosen`, `used` and `verdict`.

### Change the agent selection {#changing-the-choice}

```sh
orcacompass agents disable grok muse     # adds to denyAgents (and removes from allowAgents if that exists)
orcacompass agents enable grok           # removes from denyAgents (and adds to allowAgents if that exists)
orcacompass agents only claude codex     # sets allowAgents (and removes those ids from denyAgents)
orcacompass agents reset                 # removes both keys
```

`disable`, `enable` and `only` need at least one id; `reset` takes none. Each
prints `wrote <config path>`, `chosen` and `not chosen`; `--json` returns
`configPath`, `allowAgents`, `denyAgents`, `chosen`, `notChosen`.

## `prefer`

Sets a favorite route per tier, and the usage limit below which it is used.

```sh
orcacompass prefer                             # list preferences per tier
orcacompass prefer daily codex                 # Codex's best Daily model
orcacompass prefer advanced claude claude-opus-5-5
orcacompass prefer clear daily
orcacompass prefer clear --all
orcacompass prefer --risk-limit 95             # keep a favorite in use up to 95% prospective usage
orcacompass prefer --risk-limit 90             # back to the default (removes the key)
```

A model must be one the agent lists. Naming an effort-variant id (such as
`orcacompass prefer daily cursor claude-sonnet-5-5-high`) launches and
reserves that variant's encoded effort. When the agent is not installed or
lists no models right now, the preference is saved with a warning.
`--risk-limit` accepts `95` or `95%`, must be a non-negative number, and
cannot be combined with other arguments. Values above `100` are accepted for
compatibility, but automatic preference allocation is capped at `100%` and
never takes a fully reserved quota; values above `riskThresholds.highPercent`
warn when the config loads. `--json` returns `{ configPath, preferRiskLimit, pins }`.
Rules for when a preference wins:
[Tiers and routing](tiers-and-routing.md#preferences-pins).

## `ban` / `unban`

Bans models or families so they are never routed.

```sh
orcacompass ban                       # list bans with the models each matches now
orcacompass ban claude-haiku grok     # a family and a family
orcacompass ban claude-opus-5-5       # a base model id (covers Cursor's claude-opus-5-5-high too)
orcacompass unban grok
```

Entries are lowercased. An entry matches a model's base id or its catalog
family. An entry that matches nothing discovered right now is saved with a
warning. `unban` warns about an entry that was not banned.

An agent id is refused when it matches no discovered model, because it is not
a model family: use `agents disable` for a whole agent. `grok` is also a
catalog model family, so when Grok models are discovered `ban grok` bans the
family and prints a note about `agents disable`. The same holds for any agent
id that is also a catalog family: `claude` is the family of the older Claude
2 and 3 models, so `ban claude` is accepted when one of those is discovered
and bans only that family, not the Claude Code agent.

`--json` returns `{ configPath, banModels, matches }`, where `matches` maps each
entry to the `{ agent, model }` pairs it covers now.

## `refresh`

Forces fresh model metadata and a rebuilt placement table.

It checks the repository manifest and downloads changed evidence without an API
key, then rebuilds placements. It does not read Orca usage. If the network
fails, a valid cached or bundled snapshot is used and a message on stderr says
which. JSON returns `{ evidence, placements }`; `placements` holds `builtAt`,
`models` and `agents` (counts).

## `update`

Checks npm for the latest release and runs that release's installer.

Run `npx orcacompass update`. It runs that exact release's installer with the
scope, agent selections, `--yes` and `--skill-only` flags you gave. It refuses
to downgrade a newer CLI. Add `--global` for the user-wide Skill. If your
installed release does not recognize `update`, run `npx orcacompass@latest
update` once.

`update --check` only looks: it asks npm for the latest release now, whatever
the interval and the update mode, records the answer in `update.json`, and
says whether an update exists. It installs nothing and needs no terminal.
When a background lookup is running, it waits for it (at most 25 seconds)
and then asks npm itself. It exits 0 when npm answered and 1 when the lookup
failed, another lookup kept running, or `update.json` is there and could not
be read or written (the error on stderr says which, nothing on stdout; in the
last case npm is not asked and the file is left as it was). It takes no other option than `--json`, which
returns `{ current, latest, available, checkedAt }`, plus `message` and
`command` when `available` is true. `latest` is `null` when npm's `latest` tag
points at a prerelease.

### The update check

When the [update mode](configuration.md#updates) is not `off` and
`update.checkIntervalHours` (24 by default) have passed since the last
attempt, OrcaCompass checks npm for the latest release by running
`npm view orcacompass dist-tags.latest --json --fetch-retries=0` in the cache
folder, killed after 20 seconds, and records the answer in `update.json`:

- In `notify` mode, commands that already spend time talking to Orca or
  fetching metadata (`route`, `status`, `verify`, `refresh`) run a due lookup
  in parallel while the command works, so checks still finish in agent shells
  that terminate detached child processes when the foreground command exits.
  The answer is saved only after the command prints its output. If the command
  finishes before npm answers, the in-process lookup is aborted immediately
  with zero added wait and falls back to a detached background process.
- Fast commands and `auto` mode claim the attempt after printing output and
  start a detached background process.
- The command never waits for npm and never fails over an update check. A
  failed lookup still counts as the attempt: the next one is a full interval
  later. In `notify` mode, an unanswered attempt that recorded neither an
  answer nor an error (for example, a detached child killed on shell exit)
  retries after 5 minutes instead of waiting a full interval. `install`,
  `update`, `auto-update`, `uninstall`, `--help` and `--version` start no
  check.

The cache folder is resolved to an absolute path once, by the command, and
given to the background process, which uses that folder for its state, its
lock and its working directory, and stops without creating anything when it
does not exist.

Concurrent commands and processes share the state safely:

- Every change of `update.json` is one short transaction under
  `update.json.lock`: the file is read again inside it, only the
  transaction's own fields change, and the new file replaces the old one in
  one rename. A command never waits for this lock: when another process holds
  it, the command skips its update work this time (no check, no notice). It
  is never held while npm is asked.
- The due check and the claim of the attempt are one transaction, so of
  several commands that find a check due exactly one starts the background
  process.
- Each attempt has a random id and a number that grows with every attempt.
  An answer is recorded only when no later attempt has answered, so a slow
  lookup that finishes late never replaces a newer answer and `latest` never
  goes back to an older answer.
- The npm lookup runs under `update.lock`, one at a time. A lock whose process
  is gone is taken over at once. A lock of a live process is respected for 30
  minutes, far above the 20-second lookup and the 2 minutes allowed for a
  notification-only process; a lock that old belongs to a process id
  that was reused by another program, or to a frozen process, and is taken
  over. Only the exact lock that was examined is removed. Automatic workers release the lookup lock before waiting for idleness and hold a waiter lock in the same profile while checking idleness. Staging, swap and recovery use separate heartbeat locks in the profile and account.
- `update.json` larger than 64 KB, or not a regular file, counts as no state.
  A stored error is cut to 500 characters.

A clock set back makes a last attempt more than a minute in the future: the
check is then due at once and the attempt is replaced. A clock set far
forward makes one check due, after which the interval runs from the new
time.

Only a stable release (`x.y.z`) newer than the running one counts as an
update; a prerelease, an equal or older `latest`, or an unreadable answer does
not.

### Update notices

When `update.json` knows of a newer release and the mode is not `off`, the
JSON of `route` and `setup` (also `--complete` and `--skip`) gets one more
top-level field, `update`:

```json
"update": {
  "kind": "available",
  "current": "0.2.7",
  "latest": "0.2.8",
  "message": "OrcaCompass 0.2.8 is available (this is 0.2.7).",
  "command": { "global": "orcacompass update --global --yes", "project": "orcacompass update --yes" }
}
```

`command.global` updates a Skill installed for the user, `command.project` a
Skill installed in a project (run it from the project root). Offer the user-level command by default. Only offer the project command in a project the user works in by choice, because npm and npx use that project's `.npmrc`. The notice
appears once per release, and again after 7 days while that release is still
not installed. A release you were told about is not repeated within those 7
days even when npm's `latest` moves to another release and back: the last 8
releases you were told about are kept. A notice time in the future (the
clock was set back) no longer holds the notice back.

The notice is claimed in the same transaction that records it, before the
command prints it: of several commands running at once, one carries it, and
when the claim cannot be recorded the notice is not shown and stays for a
later command. `route --dry-run` and a route that launches nothing (`decide`
or `none`) show it without using it up: it stays for the route that launches
a worker. A route that fails prints nothing, notice included, and a cancelled
`setup` wizard shows none. In text output the same notice is one line on
stderr starting with `update:`. JSON and text output share one throttle: a
notice shown in either is not shown again in the other within 7 days.
`status` always reports the full state instead (see [`status`](#status)),
with no advice when updates are off.

On a stamped route, `update.skill` can accompany any release notice. It has
`kind` (`skill-older` or `cli-older`), `version` (the loaded Skill), a
`message`, and `command.global` and `command.project`. If it is the only
notice, the enclosing `update.kind` is `skill`, `latest` is `null`, and
the top-level message and commands refer to the mismatch. The claim tracks
the last eight CLI/Skill pairs independently of releases, with the same seven-day
repeat, dry-run preview and off switches. Only the agent knows which file it
loaded, so `setup` and `status` do not infer or report a Skill mismatch.

## `no-quota`

Shows or sets whether an Antigravity account that Orca reports no quota for (it
may be billed per use, for example Google Cloud pay-as-you-go) may run when you
name it. Off by default; nothing turns it on for you, `setup` does not ask about
it, and the Skill tells the agent to check with you before running it.

| Form | What it does |
| --- | --- |
| `no-quota` | Prints whether it is on |
| `no-quota on` | Turns it on and prints a sentence about possible charges and checking with the user |
| `no-quota off` | Turns it off (the default) |

It is saved as `allowNoQuotaAgents` in the config, keeping every other key, and
`off` removes the key. `--json` returns `{ configPath, allowNoQuotaAgents }`.
See [Agents without quota data](tiers-and-routing.md#agents-without-quota-data)
for what it changes in routing.

## `update-mode`

Shows or sets whether OrcaCompass looks for new releases and tells you about
them.

| Form | What it does |
| --- | --- |
| `update-mode` | Prints the mode in effect, where it comes from, and what each mode does |
| `update-mode notify` | Looks for a new release about once a day and passes a notice on (the default) |
| `update-mode off` | Never looks and never tells |

`update-mode auto` exits 1 and points to `auto-update enable`. Both `notify` and `off` revoke automatic-update consent. The mode is saved as `update.mode` in the config, keeping every
other key; like `prefer` and `ban`, this creates the config file when there is
none. `--json` returns `{ configPath, mode, source, variable?, configured,
modes }`, where `mode` is the mode in effect after the
[environment switches](configuration.md#updates) and `configured` the one in
the config.

## `auto-update`

Run `orcacompass auto-update --json` to see the consent state, installation eligibility, reason and warning. Run `orcacompass auto-update enable` to read the warning and answer the terminal prompt (default no). Without a terminal, explicit consent requires `--accept-risk`. The command refuses an ineligible installation. `orcacompass auto-update disable` revokes consent and changes `auto` to `notify`. It preserves an existing `off` or `notify` mode.

The inspection and successful enable JSON includes `on` (effective consent), `mode` (effective mode), `configured` (saved mode), optional `variable` (environment off switch), `eligible`, `reason` (null when eligible), `minReleaseAgeHours` and `warning`. Disable returns `on: false` and the saved `mode`.

Only regular global npm installations qualify. Linked packages, checkouts, project dependencies, npx caches, other package managers, unwritable prefixes and alternate registries receive notices only. The automatic installer checks the new CLI's version and help, and tests the previous release after rollback. Manual installers take the shared locks during the global package step. Skill prompts, Skill-only commands and local uninstalls leave the locks free. Only reservations and quiet activity in the same profile defer an update. A waiting worker leaves manual commands free to run.

A release notice's `kind` is `available`, `installed`, `failed` or `paused`. A `paused` notice reports a deliberate downgrade once, with no update command. Available notices can include a reason the release was skipped. Installed and failed events are delivered once per event. An installed notice includes the outcome for existing user-level Skills. A failed notice gives manual update advice. A rollback failure gives a repair instruction even if the candidate still runs. An offline repair identifies the shell to use. Lookup failures are recorded silently in status. `status --json` includes `update.automatic` with consent in effect, last checked eligibility and reason, candidate, phase, last result (including `skillRefresh` after installation) and next retry time. A problem recovering an interrupted install appears under `update.automatic.recoveryError`. An unknown eligibility is `null`. The first retry is at least one day later, doubling up to seven days. Three failures stop installation attempts for that release. See [configuration](configuration.md#updates) for the timing and accepted swap risk.

## `uninstall`

Removes the Skill, and with a full `--global` run the CLI too.

Run `npx orcacompass uninstall` from a project to remove its Skill through
`skills@1`. The shared CLI remains installed. `--global` removes the
user-wide Skill first and then runs `npm uninstall -g orcacompass`.
`--skill-only` or an explicit `--agent` keeps the shared CLI even with
`--global`. Before full global CLI removal, the installer also checks that
the global Skill is no longer listed; cancellation, inventory errors or a
remaining copy retain the CLI. A failed Skill removal stops before CLI removal.
Full global removal revokes matching consent receipts, changes this profile’s `auto` mode to `notify`, and clears obsolete automatic-update state in `update.json`. Other preferences and cached data are preserved. `--yes` is required without an
interactive terminal.
