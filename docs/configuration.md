---
description: Where OrcaCompass keeps its config and cache, every config key with its default, and what data it reads.
---

# Configuration

Look up settings and cache locations, config keys and defaults, and the data
OrcaCompass reads from your machine. No config file is required:
`orcacompass setup`, `agents`, `prefer`, `ban`, `update-mode`, `no-quota`, `history` and `auto-update`
write the common keys for you, and the rest are edited by hand. Code:
`src/config.ts`, `src/paths.ts`.

## Where things live

| Platform | Config | Cache |
| --- | --- | --- |
| Windows | `%APPDATA%\orcacompass\config.json` | `%LOCALAPPDATA%\orcacompass\cache` |
| macOS / Linux | `${XDG_CONFIG_HOME:-~/.config}/orcacompass/config.json` | `${XDG_CACHE_HOME:-~/.cache}/orcacompass` |
| `ORCACOMPASS_HOME` set | `$ORCACOMPASS_HOME/config.json` | `$ORCACOMPASS_HOME/cache` |

Other tools' locations follow their own environment variables:

| Variable | Default | Used for |
| --- | --- | --- |
| `ORCA_USER_DATA_PATH` | Orca's data folder | Orca's agent switches and model catalog |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's model catalog |
| `CODEX_HOME` | `~/.codex` | `models_cache.json` |
| `GROK_HOME` | `~/.grok` | `models_cache.json` and `bin/` |

A variable that is set but empty counts as unset. `~` is `$HOME` on macOS and
Linux and `%USERPROFILE%` on Windows, the folder the agents themselves use.

### The cache

The cache holds discovered data, the reservations of allocated workers and
saved model refusals. You can delete it, but doing so forgets those
reservations and refusals as well as the cached metadata:

| File | Content |
| --- | --- |
| `evidence-snapshot.json`, `evidence-check.json` | Cached evidence and manifest check time |
| `reservations.json` | The reservation ledger: one record per allocated worker with its lifecycle state, and the last valid usage snapshot per provider (quota identities are hashes; no account id is stored). Changed under `reservations.lock` and replaced whole, so concurrent commands cannot corrupt it |
| `history.json`, `history.lock` | Lean local history of launched workers (`dispatchId`, `agent`, `model`, `effort`, `at`, `needs`, `demand` — no free text or quota blobs). On by default to help improve the performance of the dedicated [Compass Companion](https://github.com/manomilano/compass-companion) plugin (turn off with `history disable`), written once per launched worker at `verify` (with a fallback on `release`) and pruned automatically to `history.maxRecords` (50) and `history.maxDays` (7); an unreadable file is copied to `history.json.corrupt` and reset |
| `placements.json` | The placement table: every model's tiers with the numbers behind them, built from every source; reused for `placementsTtlHours` |
| `cursor-models.json`, `grok-models.json`, `antigravity-models.json`, `opencode-models.json` | Last good model listing per agent, used only when the live command fails |
| `rejected-models.json` | Models agents refused at launch, written by `verify` |
| `update-waiter.lock`, `install.lock`, `install-child.lock`, `install-*` | The waiter, installer, delegated child and private tarball staging in the same profile's cache. The staged previous tarball is kept for offline repair if rollback fails. |
| Account-level update files | `~/.orcacompass/consent/<profile hash>` records consent. `~/.orcacompass/recovery/<package hash>.json` records staging and an interrupted swap. Temporary `install.lock`, `<package hash>.lock` and their child locks under `~/.orcacompass/locks/` coordinate global package changes across profiles. |
| Global npm prefix | Eligibility checks create and remove `.orcacompass-write-*` probes in the prefix, global modules directory, package and (on POSIX) bin directory. Installation replaces the package and shims. |
| `update.json`, `update.json.lock`, `update.lock` | The [update check](commands.md#the-update-check): when it last ran and answered, the attempt in progress, the latest release npm reported, the last error, and the releases you were told about; the locks exist only while the file is changed or npm is asked. A missing or damaged file, one larger than 64 KB, or one that is not a regular file means no state |

The four model-list caches use `schemaVersion: 1`, `agent`, `fetchedAt` (Unix
milliseconds), and `models`: an array of `{ "id": "..." }` objects with an optional
provider `label` (Cursor keeps its labels, including `NO ZDR`). They store provider
observations only. Computed tiers live in `placements.json`, which records the
OrcaCompass version and the placement keys of the configuration
(`tierOverrides`, `costBands`) in `builtWith` (schema 6), so a change
to any of them rebuilds it. OrcaCompass reads usage on each run and keeps
worker reservations until Orca's usage covers them. User preferences remain in
`config.json`.

The listing commands run when the placement table is built, not on every
route (Grok first checks its own native `models_cache.json`). A successful listing
atomically replaces its JSON cache. If the command fails, a valid JSON cache is
preferred; an old `*-models.txt` cache can still be read and converted to JSON,
preserving its original timestamp and leaving the old file intact. Invalid JSON
or unsupported schema versions are ignored. Sign-in failures never use a cached
listing. Running `cursor-agent models` directly does not update OrcaCompass's
cache; OrcaCompass writes it when it invokes that command during discovery.

## How the file is read and written

- A missing file means defaults. An unreadable or invalid file is exit code 2
  with `config error: <path>: <message>`.
- JSON objects deep-merge over the defaults; arrays replace them.
- Known keys must have the documented types; numbers must be finite and
  non-negative. `costBands` must contain exactly three strictly ascending,
  non-negative numbers; invalid values are a config error naming the key.
- Commands that write the file change only their own keys. Every other key
  keeps its value and position, and the file keeps its indentation and line
  endings. The write replaces the file in one step, so a crash never leaves
  half a config. A file that is not a valid config is left untouched.

::: warning Unknown keys are ignored
OrcaCompass silently ignores unknown keys: a typo such as `denyAgent` has no
effect and produces no warning. Unknown tier keys inside `pins` or
`defaultEffort` are errors.
:::

::: info Retired keys
`scoreWeight`, `classWeight` and `modelsDevTtlHours` are no longer used. If
present they produce a warning and are ignored; use `costBands` and
`evidenceTtlHours` instead.
:::

::: info Earlier cost tier names
The cost tiers are `economy`, `standard`, `premium` and `xpremium`. They used
to share the tier names `light`, `daily`, `advanced` and `frontier`, and a
config written then is still read: as a value of `tierOverrides` or
`reservations.modelTiers`, and as a row name in `reservations.buffers` or
`reservations.overrides[].buffers`, each old name means the cost tier at the
same step (`light` is `economy`, `daily` is `standard`, `advanced` is
`premium`, `frontier` is `xpremium`). Any other value is a config error, such
as `tierOverrides.grok-4.7 must be one of economy, standard, premium, xpremium
(got "huge")`. The keys of `pins` and `defaultEffort` are job tiers and keep
the names `light` to `frontier`.
:::

## Keys and defaults

### Which agents and models

| Key | Default | Purpose | Written by |
| --- | --- | --- | --- |
| `allowAgents` | omitted (all) | Only these agents are eligible | `agents only`; `agents disable` and `agents enable` when the key exists; `agents reset` removes it |
| `denyAgents` | `[]` | These agents are never used, even if allowed | `agents disable`, `agents enable`, `agents only`, `agents reset` |
| `pins` | `{}` | Preferred route per tier with optional `model` (including effort-variant ids such as `claude-sonnet-5-5-high`), e.g. `{ "daily": { "agent": "codex" } }`. A favorite is used while its prospective usage stays below `min(preferRiskLimit, 100)`, and never when a quota is fully reserved or exhausted | `prefer` |
| `preferRiskLimit` | `90` | A favorite is skipped once its prospective usage (reported + reserved + its own buffer) reaches `min(preferRiskLimit, 100)` on a quota it draws on, and never takes a fully `reserved` quota. Values above `100` are accepted for compatibility but capped at `100` at route time; values above `riskThresholds.highPercent` warn on load and keep a favorite in use in the high-risk range (below 100%) | `prefer --risk-limit` |
| `banModels` | `[]` | Model ids or families never routed | `ban`, `unban` |
| `lastResortAgents` | `["opencode"]` | Agents used only when no other agent can take the job (instead of waiting, never ahead of a route the Orchestrator could still use). `--agent <id>` or a preference for the tier lifts it; `[]` makes them ordinary | by hand |
| `tierOverrides` | `{}` | Model id or family to a cost tier (`economy`, `standard`, `premium` or `xpremium`): `{ "gemma4:12b": "economy", "grok": "standard" }`. Sets the cost tier, leaving a model's own evidence bands and coverage unchanged. A model with no scores of its own and a known maker also inherits assumed scores through the override; with no known maker it stays unranked. An `auto` override is ignored with a warning | by hand |
| `excludeNoZdr` | `false` | Exclude models marked no-ZDR (zero data retention). Relies on Cursor's `NO ZDR` labels only | by hand |
| `cursorAuto` | `true` | List Cursor `auto` as an option when the decision comes back to the Orchestrator. It is never routed on its own | by hand |
| `allowNoQuotaAgents` | `false` | Let an Antigravity account that Orca reports no quota for (it may be billed per use) run when a request names it, and offer it otherwise. Off, such an account is skipped like a signed-out one. Never routed on its own | `no-quota` |

### Usage and risk

| Key | Default | Purpose |
| --- | --- | --- |
| `riskThresholds.cautionPercent` | `85` | Prospective usage from here on is `caution`: the route is used only when none is available below it, with a warning |
| `riskThresholds.highPercent` | `90` | Prospective usage from here on is `high`: the route is never picked automatically, and the decision goes back to the Orchestrator. Must not be below `cautionPercent`; both are 0 to 100 |
| `usageStaleMinutes` | `30` | A usage snapshot older than this caps confidence at medium; beyond 4x this the usage is unknown and confidence low |

Prospective usage is `reported + reserved + this worker's buffer` per quota
bucket; see [Risk thresholds](tiers-and-routing.md#risk-thresholds). Actual
exhaustion is always 100% reported usage.

### Reservations {#reservations}

| Key | Default | Purpose |
| --- | --- | --- |
| `reservations.buffers` | the table below | Percentage points a worker reserves on each quota bucket it draws on, by buffer tier (row) and effort (column). Given cells replace the defaults; the rest keep theirs |
| `reservations.overrides` | `[]` | Changes for some workers or buckets, applied in order. Each rule matches by any of `agent`, `plan` (Orca's plan type, such as `max_5x`) and `pool` (a usage window, such as `session` or `bucket:Other Models`), and gives a `scale` (between `0` and `100`) to multiply by, `buffers` cells to replace, or both |
| `reservations.modelTiers` | `{}` | Model id or family to a buffer tier (`minimal` or a cost tier), when a model should reserve another row than its cost tier's: `{ "claude-haiku-5-5": "minimal" }` |
| `reservations.pendingMinutes` | `10` | A reservation whose launch nobody confirmed (`verify`) is abandoned after this long (`inferred: true`), then released by the next fresh usage snapshot unless later proof (live worker list, late `verify`, or explicit `release`) overrides it |
| `reservations.settleSeconds` | `60` | A finished worker's reservation is released, window by window, by readings with valid percentages that Orca took at least this long after the worker ended (a window Claude's live session carries forward unchanged waits at least 20 minutes) |
| `reservations.maxRunningHours` | `24` | A running reservation is closed (`inferred: true`) after this long, in case its worker was never released and Orca no longer lists it. A worker Orca confirms is still live is never closed (and revives a timeout-inferred end). A finished record still held is dropped seven days after the worker ended |

Default `buffers`, in percentage points per worker:

| Buffer tier | `low` | `medium` | `high` | `xhigh` |
| --- | ---: | ---: | ---: | ---: |
| `minimal` | 0.5 | 0.5 | 0.75 | 1.0 |
| `economy` | 0.5 | 1.0 | 1.25 | 1.5 |
| `standard` | 1.0 | 1.5 | 1.75 | 2.0 |
| `premium` | 1.5 | 2.0 | 2.5 | 3.0 |
| `xpremium` | 2.0 | 2.5 | 3.0 | 3.5 |

A model reserves the row of its cost tier. No model uses `minimal` unless
`modelTiers` maps it there; a model without a cost tier uses `xpremium`.
Efforts `none` and `minimal` use the `low` column and `max` uses `xhigh`.
The values are starting heuristics, not measured token costs: compare them
with how much your usage really moves per worker and adjust. A 5-hour session
is a far smaller window than a week, so the same work takes a larger share of
it; an override can say so:

```json
{
  "reservations": {
    "buffers": { "xpremium": { "xhigh": 4 } },
    "overrides": [
      { "agent": "claude", "pool": "session", "scale": 3 },
      { "agent": "claude", "plan": "max_20x", "scale": 0.5 }
    ],
    "modelTiers": { "claude-haiku-5-5": "minimal" }
  }
}
```

::: info Removed keys
`thresholds`, `usageRiskLimit`, `handoutMinutes` and `handoutPercent`
belonged to the usage projection and the flat hand-out buffer. They are ignored
with a warning; `riskThresholds` and `reservations` take their place.
:::

### Effort

| Key | Default | Purpose |
| --- | --- | --- |
| `defaultEffort` | `{ "light": "low", "daily": "medium", "advanced": "medium", "frontier": "high" }` | Effort per requested tier when a route has neither `--demand` nor `--effort` |
| `effortPolicy` | `"balanced"` | How `--demand` maps to effort, as below |

`effortPolicy` maps each [effort demand](effort.md#effort-demand) to an effort:

| Policy | low | mid | high | top |
| --- | --- | --- | --- | --- |
| `efficient` | low | low | medium | high |
| `balanced` | low | medium | high | xhigh |
| `quality` | low | medium | xhigh | xhigh |

No demand maps to `max`; it takes an explicit `--effort max`. Efforts are
`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; the config requires
the spelling `xhigh` (the `--effort` flag also accepts `extra-high`).

### Metadata and memory

| Key | Default | Purpose |
| --- | --- | --- |
| `costBands` | `[1, 5, 12]` | USD per million blended tokens: `economy` below 1, `standard` below 5, `premium` below 12, `xpremium` at or above 12; blend `(3 × input + output) / 4` |
| `evidenceTtlHours` | `24` | Manifest check interval |
| `placementsTtlHours` | `5` | Placement cache lifetime; `0` rebuilds on every command. Changed snapshot or placement settings rebuild it, and `refresh` forces a rebuild |
| `rejectionTtlHours` | `1` | How long a model an agent refused at launch (found by `verify`) is skipped: one hour covers the run that met the refusal and lets a one-off fault clear by itself. Any non-negative number, fractions included (`168` is a week, `0.5` is 30 minutes); `0` remembers no refusal. `orcacompass rejected --clear` unblocks a model sooner. See [What a rejection does](verify-and-rejections.md#what-a-rejection-does) |

### Decision history {#history}

| Key | Default | Purpose | Written by |
| --- | --- | --- | --- |
| `history.enabled` | `true` | On by default to help improve the performance of the dedicated [Compass Companion](https://github.com/manomilano/compass-companion) plugin: when `true`, each launched worker appends one lean record (`dispatchId`, `agent`, `model`, `effort`, `at`, `needs`, `demand`) to `history.json` at `verify` (or `release` if `verify` was skipped). Set to `false` or run `orcacompass history disable` to opt out | `history disable`, `history enable` |
| `history.maxRecords` | `50` | Maximum number of records kept on disk (positive integer). Older records past the limit are removed from disk on write and read | by hand |
| `history.maxDays` | `7` | Maximum age of kept records in days (positive number; one week by default). Records older than this self-clean on write and whenever `history` is read, even while recording is off | by hand |

Invalid values under `history` fail config loading with exit code 2, naming the
key. See [`history`](commands.md#history) for the record schema, sanitization
rules and lock behavior.

### Updates

| Key | Default | Purpose | Written by |
| --- | --- | --- | --- |
| `update.mode` | `"notify"` | `notify`: look for a new release about once per interval and tell you through your orchestrator. `off`: never look and never tell. `auto` permits unattended CLI installation after explicit consent | `update-mode`, `auto-update` |
| `update.checkIntervalHours` | `24` | Hours between two looks at the npm registry; at least 24 | |
| `update.minReleaseAgeHours` | `72` | Minimum hours since publication on npm. Accepts finite nonnegative numbers, including zero. Invalid values warn and use 72. | |

An invalid value here never fails a command: OrcaCompass warns and carries on
with checks off for an invalid `mode` (or section), and with 24 for an
interval below 24 or not a number. Older releases ignore the section and
keep it when they write the file.

Three environment variables turn checks and notices off for one process,
whatever the config says. None of them can turn checks on or choose a mode:

| Variable | Turns checks off when |
| --- | --- |
| `ORCACOMPASS_UPDATE` | it is `off` |
| `NO_UPDATE_NOTIFIER` | it is set and not empty |
| `CI` | it is set to anything but empty, `0`, `false`, `no` or `off` |

`orcacompass status` says which one is in effect, and
[`update --check`](commands.md#update) looks whatever they say, since you asked.

Automatic installation requires confirmation with `orcacompass auto-update enable`. The account home holds a consent receipt under `.orcacompass/consent`, bound to the CLI, config and cache paths. A project file or environment variable alone cannot grant consent. Disabling deletes the receipt. A full `orcacompass uninstall --global` changes `auto` to `notify` in the invoking profile and revokes other account receipts for the same removed package. Other profiles keep their saved preferences but need a fresh enable. Plain `npm uninstall -g orcacompass` cannot revoke consent. Disable first if using npm directly.

For a regular, writable global npm installation, the background worker reads npm's public release metadata and downloads the candidate and rollback tarballs directly from the official HTTPS registry. It rejects redirects, checks both SHA-512 digests, and uses npm offline with scripts disabled. The install subprocess runs in the cache directory with a private npm cache in staging. Read-only queries also check registry, proxy and CA policy in caller-selected user and global npmrc files. Installation retains user npmrc settings and removes case-insensitive `npm_config_*` overrides, `NODE_OPTIONS`, `NODE_PATH`, `NODE_TLS_REJECT_UNAUTHORIZED`, `OPENSSL_CONF` and `NODE_USE_ENV_PROXY`. These requests disclose package, version, request time and IP address. No ledger or configuration data is uploaded.

The stable latest release must be newer than both installed and running versions, satisfy the Node engine range, be old enough, and have no deprecation notice. Unknown engine syntax leaves the release available for a manual update. The major must match, and before 1.0 the minor must match too. A reservation or recent ledger activity in the same profile delays installation. Ledgers in other profiles are invisible to this worker. The worker checks every 30 seconds for at most 30 minutes. It waits ten minutes after the triggering command and the ledger's last modification. A route still gathering usage, a dry run and an interactive setup can be active without updating that signal. A command starting during npm's in-place replacement can fail once and works when repeated after the swap.

The swap is tested on Windows, macOS and Linux with Node 24. In those end-to-end tests it took 0.6 to 2.9 seconds. Of the commands started during it, 1 of 5 failed on macOS and on Linux, and up to 12 of 21 on Windows. Node 20 and nvm, fnm, mise and asdf were not tested.

The waiter has its own lock in the same profile. Install locks heartbeat every 30 seconds. Five silent minutes (ten missed heartbeats) allow takeover even when a PID has been reused. The account gate also covers npx installers whose running package differs from the global target. After an interrupted swap, the next consenting worker checks the installed entry and can restore the verified previous tarball. If rollback fails, the account keeps the recovery journal's backup metadata. The notice gives an offline repair command when the previous tarball can still be verified, otherwise it gives the general npm repair command. An unreadable journal is moved aside and its path appears in `status --json`. If the CLI cannot start, run `npm install -g orcacompass@latest`.

Turn automatic updates off before intentionally installing an older version. A worker observing a downgrade pauses and reports it until a manual upgrade or explicit enable. A locally built package installed from a tarball can be replaced like any other eligible release. Registry integrity verifies bytes against the listing and gives no assurance about the publisher's code.

After the upgraded CLI passes its smoke test, the worker compares existing
`orcacompass/SKILL.md` files in known account-level agent skills folders
(including `~/.agents/skills` and `~/.claude/skills`) against the previous
bundled file byte for byte. It replaces matching files locally. Shared links
are resolved once per target, and targets outside those locations are refused.
Custom agent homes and project folders require a manual refresh. The installed
notice reports changed copies and refresh failures. The installer-owned
`~/.agents/.skill-lock.json` retains its old hash until the next manual
`orcacompass install --global --yes`, which refreshes the Skill and records
the current hash. The version stamp used by `route` stays local.

## Example

A hand-written config (illustrative):

```json
{
  "denyAgents": ["grok"],
  "pins": { "daily": { "agent": "codex" } },
  "preferRiskLimit": 95,
  "banModels": ["claude-haiku"],
  "tierOverrides": { "gemma4:12b": "economy" },
  "effortPolicy": "quality"
}
```

This config:

- excludes Grok Build and all Haiku models;
- prefers Codex for everyday jobs while its usage, with reserved workers and
  one more, stays below 95% on every quota it draws on;
- treats a local Gemma model as economy cost;
- gives high as well as top demand `xhigh`.

::: details The shipped config.example.json
[`config.example.json`](https://github.com/manomilano/orca-compass/blob/main/config.example.json)
shows a typical setup rather than the defaults. It limits routing to Claude,
Codex and Cursor (`allowAgents`), pins Claude Sonnet for Daily and adds one tier
override (treating `grok-4.7` as premium cost without changing its evidence).
Remove the agent restriction, pin and override to keep automatic selection. The
other keys it lists (`update` and `history` included) are at their defaults, and keys it omits (`effortPolicy`,
`placementsTtlHours`, `rejectionTtlHours`, `lastResortAgents`) keep theirs.
:::

## Data sources

Commands that gather a routing environment read usage and Orca's agent switches
each time: `route`, `status`, `agents` (the list) and `setup`. Setting a
preference with `prefer <tier> <agent> [model]`, listing or adding bans with
`ban`, and removing bans with `unban` also gather it, to check or display
entries against discovered models. `tiers`, `ranking` and `refresh` do not read
usage. Agent selection edits, the bare `prefer` listing, `prefer clear`,
`prefer --risk-limit`, `rejected` and the installer commands do not gather it.

Metadata and model listings are read when the placement table is built (see
`placementsTtlHours`).

| Source | Used for | How |
| --- | --- | --- |
| `orca account list --json` | Usage and limits per agent | Run whenever the routing environment is gathered, 20 s timeout; asks Orca to refresh stale cached usage (`refreshStaleUsage: true`) and returns cached readings otherwise |
| Orca's model catalog, then the Claude Code (`CLAUDE_CONFIG_DIR`) or Codex (`CODEX_HOME`) local catalog, then the evidence snapshot | Claude and Codex models and effort options | Read at table build; fallback effort levels are assumed |
| Evidence snapshot and manifest | Catalog and benchmark profiles | Cache, repository manifest and snapshot, then bundled fallback; never older than the bundled snapshot |
| `cursor-agent models` | Cursor model variants and `NO ZDR` labels | At table build, 30 s, saved copy on failure |
| `$GROK_HOME/models_cache.json` (default `~/.grok`), then `grok models` | Grok Build models, efforts, default | At table build: file, then live (30 s, saved copy on failure) |
| `agy models` | Antigravity models (`id<TAB>label`) | At table build, 30 s, saved copy on failure |
| `opencode models` | OpenCode models (`provider/model`) | At table build, 30 s, saved copy on failure |
| OrcaCompass's built-in Muse list | Muse models (neither Muse nor Orca lists them) | At table build, when `muse` is on PATH |
| Orca's profile state (`profile-state.db` or `orca-data.json`), read-only | Which agents you enabled in Orca (`settings.disabledTuiAgents`) | Experimental; anything unexpected is `unknown` |
| `orca orchestration worker-list` | Reconciling bound reservations and recovering an unreadable ledger | Run when a bound reservation is pending, running or timeout-inferred, or when `reservations.json` is corrupt |
| `orca orchestration worker-show` / `worker-read` | `verify` only | Read-only |

## Privacy

OrcaCompass fetches the public evidence manifest and snapshot from this
repository on GitHub without an API key. At most once per
`update.checkIntervalHours` (24 hours by default), an update check (in
parallel with `route`, `status`, `verify` or `refresh` in `notify` mode, or in
a background process) asks the npm registry for the latest OrcaCompass release
by running `npm view orcacompass dist-tags.latest`, so it uses your npm
registry, proxy and certificate settings. The registry or mirror can see your IP address, the
package name, the time and npm's user agent. With automatic installation
enabled, the worker also requests release metadata and the candidate and
rollback tarballs directly over HTTPS from the official npm registry. The
tarball requests identify the versions. A caller-selected mirror, configured
HTTP(S) proxy or custom certificate authority makes direct downloads ineligible. `orcacompass update-mode off`, or
one of the [environment switches](#updates), turns it off. The optional `--tier-reason` is
returned in command output and is not sent in these requests. Discovery reads
machine metadata. Usage and configuration stay local. OrcaCompass collects no
telemetry and calls no AI model. Background discovery commands run with stdin
closed and bounded timeouts. Install, update and uninstall attach their
interactive steps to your terminal. On Windows, OrcaCompass disables telemetry
in the `skills` child processes to avoid their shutdown crash. The agent CLIs,
npm, the Skill installer and Orca have their own network and privacy behavior.

::: warning Sanitize diagnostics before sharing
`status --json` and `agents --json` include local paths and usage details.
:::
