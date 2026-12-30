---
description: Diagnose installation, agent discovery, usage, routing, and configuration problems.
---

# Troubleshooting

Use this page to diagnose installation problems, missing agents, unknown usage and
unexpected routes. Start with these commands; they can update local metadata
and model-list caches, and `route` also reserves quota for the worker it
routes (add `--dry-run` to look without reserving):

```sh
orcacompass agents          # which agents are used, and why not
orcacompass status          # usage and reservations per quota, the pick per tier, metadata age
orcacompass route --tier daily
```

When you share their output in an issue, use `--json` and remove paths and
account details first.

## Install

**`orcacompass install asks questions in a terminal, and this is not one.`**
`install` exits 1 when stdin or stdout is not a terminal, for example when an
agent runs it for you. Run it in a terminal, or add `--yes` to accept the
installer's defaults, with `--global` and `--agent <name>` to choose where:

```sh
orcacompass install --skill-only --yes --global --agent claude-code --agent codex
```

**`The Skill was not installed (npx skills@1 exited with …)`**: the
[`skills`](https://github.com/vercel-labs/skills) installer failed; its own
output above says why. `npx` downloads it on first use, so it needs network
access. The CLI may already have been installed or updated. Fix the cause
and retry `npx orcacompass update` with the same scope and agent choices.

**`CLI installation failed (npm exited with …)`**: the
global npm install failed, often because npm cannot write to its global
folder. The Skill was left unchanged. Fix the cause, then retry
`npx orcacompass update` with the same scope; see [Install](getting-started.md#install).

**`The installed CLI … is newer than this installer …`**: an older installer
would downgrade your CLI. Use `npx orcacompass@latest update` with the same scope.

**`Cannot resolve the latest installer …`**: npm could not read its latest
version tag. Check network access and registry settings, then retry `update`.

**`This installer (…) is newer than the latest published release (…)`**: you
ran `update` from a version that is not on npm, such as a source checkout or
an unpublished build. Nothing was changed, and there is nothing to update to.

**`The update did not complete (…)`**: the latest installer, started through
`npx`, exited with an error; its own output above says why. Fix the cause and
run the `npx …` command the message prints.

**`Skill removal did not complete (…)`**: the Skill installer failed or was
cancelled before it removed the Skill. The CLI was left unchanged. Fix the
reported problem and run the `orcacompass uninstall …` command the message
prints.

**`Cannot confirm Skill removal …`**: the Skill installer may have been
cancelled or could not remove every copy. The shared CLI was retained. Fix
the reported problem and retry `uninstall --global`.

**`The Skill was removed, but CLI removal failed (…)`**: npm could not remove
the global package; its own output above says why. Turn automatic updates off
first if enabled, then run `npm uninstall -g orcacompass`. Your config and
cache are preserved.

**`Cannot check the installed CLI …`**: npm could not read its global package
metadata. Run `npm ls --global --depth=0 --json orcacompass` to inspect the
error. Nothing was changed.

**`orcacompass` is not found after installing.** npm's global `bin` folder is
not on your PATH (`npm prefix -g` shows where npm installs). Add that folder
on Windows, or its `bin` subfolder on macOS/Linux, to PATH and open a new terminal.

**`orcacompass setup asks its questions in a terminal, and this is not one.`**
Ask your orchestrator to "set up OrcaCompass" in chat instead (it reads
`orcacompass setup --json`), or set things one at a time with `agents`,
`prefer` and `ban`. See [First-time setup](getting-started.md#first-time-setup).

## Updates

**A command failed once during an automatic update.** When `update.mode` is
`auto`, a command started while npm is replacing the global package files can
fail once. Repeat the command after the swap. If `orcacompass` stopped starting,
repair it with `npm install -g orcacompass@latest`.

**Skill and CLI version mismatch.** If a notice says the loaded Skill is older
than the CLI, refresh it with `orcacompass install --global --yes --skill-only`
(user-level Skill) or `orcacompass install --yes --skill-only` from the project
root (project Skill). If the CLI is older than the Skill, run the update command
in the notice (`orcacompass update --global --yes` or `orcacompass update --yes`).

**Update checks failing or unwanted.** Run `orcacompass status` to see the last
check error or automatic-update state, or `orcacompass update --check` to test
the npm lookup now. `orcacompass update-mode off` (or `ORCACOMPASS_UPDATE=off`)
stops checks and notices; `orcacompass auto-update disable` returns automatic
mode to notices. See [Updates](configuration.md#updates).

## An agent is not used

Find the reason in the `verdict` column of `orcacompass agents`, then follow
the matching action below.

| Verdict | What to do |
| --- | --- |
| `not installed` | The executable was not found. `status` names it, such as `claude not found on PATH`. See below |
| `not signed in` | The agent's model listing asked you to sign in. Sign in with that agent's CLI, then try again |
| `not signed in or unavailable` | Orca reports the agent's usage as `unavailable` (signed out, or its CLI is missing in Orca). Sign in to it in Orca |
| `Orca has no quota data for this account…` | Antigravity is signed in, but Orca reports no quota for the account (it may be billed per use). If you accept possible charges, run `orcacompass no-quota on` (an agent should check with you first) and name it in the request; it is never taken on its own |
| `not enabled in Orca` | The agent is switched off in Orca's settings. Turn it on there, or leave it off |
| `excluded by config` | `denyAgents` or `allowAgents` leaves it out. `orcacompass agents enable <id>`, or `agents reset` |
| `no models` | The agent was found but listed no models; `status` shows the listing's error |
| `used as last resort` | OpenCode is used only when no other agent can take the job. Change `lastResortAgents` to make it ordinary; see [Configuration](configuration.md#which-agents-and-models) |

OrcaCompass checks adapter-specific install folders first, then the PATH of
the shell that runs it.
On macOS and Linux it then tries the folders Orca adds to its own PATH, so a
launcher or non-login shell that leaves them out does not hide an agent:
Homebrew, `/usr/local/bin`, `~/bin`, `~/.local/bin`, Nix, Snap, MacPorts and a
few agents' own folders. A file only counts if you can execute it.
It also checks where some installers put them: `%LOCALAPPDATA%\cursor-agent`
for Cursor, `~/.grok/bin` (or `$GROK_HOME/bin`) for Grok Build,
`%LOCALAPPDATA%\agy\bin` or `~/.local/bin` for Antigravity, and
`~/.opencode/bin` for OpenCode. A terminal opened
before you installed an agent keeps the old PATH: open a new one, and restart
Orca if the orchestrator runs in an Orca terminal that started earlier.

Orca's agent switches and its model catalog are read from Orca's databases
using `node:sqlite`. Use Node.js 24. On older versions, the switches need
Node.js 22.13+, where SQLite works without extra flags, and the model catalog
needs Node.js 22.15+ (23.8+ on 23.x), which can also read its compressed rows.
Without SQLite, the legacy `agent-model-catalog.json` is tried before
Claude Code's and Codex's own caches and the evidence fallback. When the
model catalog cannot be read, discovery notes include
`Orca's model catalog skipped`; see
[Models are missing or out of date](#models-are-missing-or-out-of-date).
When SQLite is unavailable, or when the file cannot be read,
the switches are `unknown` and exclude nobody. The first line of
`orcacompass agents` says which one applies.

## Usage is unknown and confidence is low

`status` shows `usage unknown: Orca not reachable: …` for agents covered by
its usage reader (all supported agents except OpenCode) when
`orca account list --json` fails or reaches its 20-second command timeout. Start Orca,
make sure `orca` is on your PATH (on macOS and Linux, `/usr/local/bin`
and `~/.local/bin` are also tried), and run `orca account list --json` yourself
to see the error. While Orca cannot be read, or when Orca reports a failed refresh for a single
provider (even with no windows left) for the same account, the last valid
snapshot stands in (medium confidence, `retained` in `status --json`; a known
100% still blocks and nothing settles), whereas `unavailable` (signed out) or
a newer reading for another account clears it. Usage is never replaced by 0%.
Without any snapshot, routing still works, but every route has low confidence,
carries a warning and cannot be ranked by quota.

Other causes of low confidence: Orca reports no usage for that agent (for **Antigravity**, update Orca to 1.4.288 or newer: Orca 1.4.280 to 1.4.286 report none (`stablyai/orca#50137`), 1.4.287 has it switched off, and from 1.4.288 it is on by default; until then its models stay usable via `prefer`, `--agent antigravity` or the low-confidence fallback, without quota calculations), the
snapshot is older than four times `usageStaleMinutes` (2 hours by default), or
a window's reset time passed since the snapshot was taken. `orca account list --json`
asks Orca to refresh cached usage when stale (`refreshStaleUsage: true`) and
returns cached readings while still fresh; OrcaCompass itself never polls
providers directly. If a snapshot stays old (for example after a failed
refresh or while Orca was idle), check the error in `orcacompass status` and
bring Orca to the front or open its usage view to refresh it. See
[Confidence and stale usage](tiers-and-routing.md#confidence-and-stale-usage).

## A route says `decide` or `none` {#a-route-says-decide-or-none}

`route` exits 0 for `ok`, `decide` and `none`; check `status` in the output.
It exits 1 with nothing on stdout only when the route's quota could not be
reserved; see [`route` exits 1](#route-exits-1-quota-could-not-be-reserved).

- `none` with `no usable agent`: no agent passed the checks above. Run
  `orcacompass agents`.
- `decide`: nothing was picked, on purpose. No eligible route is below the
  risk threshold, or only routes with lower requirements exist. `options` says
  what can be done: `wait` (with `until` only when Orca reports a reset time),
  `use` a route at high usage with its `--use` flag, or `lower` the needs or
  the demand. The reasons list the same as `WAIT:`, `USE:` and `LOWER:`
  lines.
- `decide` with `no model covers the job`: agents are usable, but no model
  meets the needs. `options.lower` lists the nearest ones with what each
  lacks. They are not routed for you; route again with lower `--need`.
- `decide` with `--effort` or `--demand`: no model that covers the job can
  apply that effort; the reasons list what each one offers. Use a lower
  demand, or another effort.
- A pricier model than expected: compare the `selection` and `next best`
  lines in `reasons`. Eligible routes from all cost tiers compete, and the
  quota bucket with the highest pace score comes first; a cheaper model loses
  when its bucket scores lower (less capacity to spare for the time left in
  its window), its usage is unknown, or its quota is at the threshold. Inside one bucket the cheaper model always goes first. See
  [Ranking eligible routes](tiers-and-routing.md#ranking-covering-routes).
- A warning `<window> quota would be N% used with this worker (caution)`: the
  pick is between `riskThresholds.cautionPercent` and `highPercent` and
  nothing below that was eligible. The route is still valid; keep the job
  small.
- A quota looks fuller than Orca shows: the difference is `reserved` for
  workers already routed. `orcacompass status` lists them. They are released
  when Orca's usage refresh covers the finished workers; end one with
  `orcacompass release`, or forget them all with `orcacompass release --all`.

`skipped` lists operational exclusions and models that fall below the
requested needs or have no usable evidence. JSON keeps the full list; text
groups and limits the profile diagnostics. Superseded releases and no-ZDR exclusions are omitted. Preference
exclusions appear in `warnings`.
See [Outcomes](tiers-and-routing.md#outcomes-ok-decide-none).

## `route` exits 1: quota could not be reserved {#route-exits-1-quota-could-not-be-reserved}

`error: quota could not be reserved (<cause>): nothing was routed` means the
reservation ledger, `reservations.json` in the cache folder, could not be
locked, read or written. Nothing was reserved, so no route is printed: do not
launch a worker. Check that the cache folder exists and is writable, and that
`reservations.json` is a file. `reservations.lock` is taken over by itself once
its owner has exited. `route --dry-run` still decides, without reserving, and
warns that the ledger could not be written.

A `reservations.json` that is not a valid ledger is handled without an error:
it is kept as `reservations.json.corrupt`, a fresh ledger is written, the
workers Orca reports live are reconstructed in it, and `route` and `status`
warn `the reservation ledger was unreadable (…) and was reset`.

## The worker refused its model

A model an agent lists can still be one your account cannot use. The worker
then idles at its prompt (Codex, Claude Code), exits (Cursor, Grok Build,
Antigravity) or prints `Model unavailable` (OpenCode), while Orca reports the
start as fine. In a structured (chat) worker the agent may say nothing, and
Orca writes the error in the chat instead (`Claude couldn't use <model>.
Pick another model and send again.`). Check every new worker:

```sh
orcacompass verify --dispatch <dispatchId>
```

A `rejected` verdict is saved, and every route skips that agent and model for
`rejectionTtlHours` (1 hour by default), then tries it again by itself. Your
orchestrator tells you which model was refused, why, what replaced it and
for how long it is skipped. To use the model sooner, for example after
upgrading a plan or signing in to another account, ask the orchestrator in
chat to unblock it, or forget the saved refusal yourself:

```sh
orcacompass rejected                                                    # what is skipped, with the agent's words
orcacompass rejected --clear --agent claude --model claude-sonnet-5-5   # unblock one model
orcacompass rejected --clear                                            # forget every refusal
```

A model that is refused every hour is one your account does not have: ban it
with `orcacompass ban <model>`, or raise `rejectionTtlHours` in the config
(`168` skips a refused model for a week).

`stalled` or `failed` with a refusal in `tail` (the last lines of the
worker's terminal, or of its chat for a structured worker) usually means the
agent changed its wording. Please open an issue with that tail. See
[Verify and rejections](verify-and-rejections.md).

## Models are missing or out of date

Every model's tiers come from the placement table, normally reused for
`placementsTtlHours` (5 hours). A refresh, changed placement settings, a changed
evidence snapshot, a CLI update or a newly detected agent can rebuild it earlier. A model you just gained, or an
agent you just signed in to, shows up at the next build. `orcacompass tiers`
prints the table with its age. This rebuilds it now and refetches the
metadata too:

```sh
orcacompass refresh
```

If an agent's note in `status` says `Orca's model catalog skipped`, its models
or efforts come from its next source, so a model that Orca offers can be missing.
The rest of the note says why:

| The note says | What to do |
| --- | --- |
| `has no node:sqlite`, or `is compressed and this Node.js (…) has no zstd` | Use Node.js 24, or Node.js 22.15+ |
| `uses an encoding this OrcaCompass version does not know (…)`, `is not stored as text` or `is larger than 64 MiB decompressed` | Run `orcacompass update`. If the latest release says the same, [open an issue](https://github.com/manomilano/orca-compass/issues/new/choose) |
| `could not be decompressed`, `is damaged` or `is not a JSON catalog entry` | Run `orcacompass refresh` after Orca has listed that agent's models again, which replaces the row |

If `status` says `evidence: snapshot`, the bundled evidence is in use.
Run `orcacompass refresh` when online to check the repository. Unranked models
lack evidence or a usable inheritance hint; inspect `orcacompass ranking`. A
`tierOverrides` entry ranks such a model only when its maker is known (it then
inherits assumed scores); a model with no known maker, such as most local
ones, stays unranked and is routed only as an explicit model preference.

## Config errors (exit code 2)

```text
config error: <path>: invalid JSON: …
```

Fix the file at that path, or delete it to go back to the defaults. Every
command that reads the config exits 2 until it is valid. When a value has the
wrong type the message names the key, such as `usageStaleMinutes must be a
non-negative number`.

Unknown keys are ignored without a warning (retired `scoreWeight`, `classWeight`,
`modelsDevTtlHours`, `thresholds`, `usageRiskLimit`, `handoutMinutes` and
`handoutPercent` have specific migration warnings), so a setting that has no effect is
often a typo, such as `denyAgent` for `denyAgents`. Invalid values in the
`update` section produce a warning instead of exit code 2 (an invalid `mode` or
non-object section falls back to `off`, an invalid `checkIntervalHours` to `24`,
and an invalid `minReleaseAgeHours` to `72`). Check the spelling against
[Configuration](configuration.md#keys-and-defaults).

## A window flashes on Windows

OrcaCompass runs its background commands with a hidden console. It also starts
`agy models` with Antigravity's auto-updater off, because that detached updater
opens a brief terminal window on Windows, at most once every 15 minutes.

If a window still flashes, inspect the program that opened it. Hiding
OrcaCompass's child console does not control windows opened by every program
it starts indirectly. An agent launched through Orca also opens its own
terminal tab, which is expected.

## The first call is slow

A table build loads evidence and then discovers agents in parallel; only
adapters with live listings run model-list commands. Usage and agent-switch
reads run alongside table loading. Each evidence HTTP request has a 10 s
timeout (manifest, then snapshot when needed); each live listing has 30 s and
Orca usage has 20 s. These are individual limits, not a total call budget. That
happens on the first call, during `orcacompass refresh`, and when the table
becomes stale. A routing request with a fresh table only runs `orca account list`
for live usage (plus `orca orchestration worker-list` when reconciling active
reservations). `status` and `tiers` say when the table was built.

Deleting the cache also forgets worker reservations and saved model refusals,
as well as discovery and evidence data. See
[Where things live](configuration.md#where-things-live).
