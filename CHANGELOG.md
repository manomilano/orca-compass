# Changelog

## Unreleased

- **Local route decision history (`orcacompass history`).** Enabled by default
  to help improve the performance of the dedicated
  [Compass Companion](https://github.com/manomilano/compass-companion) plugin;
  `orcacompass history disable` turns recording off while keeping earlier
  records, and `orcacompass history enable` turns it back on. When enabled,
  every live `route` call (`ok`, `decide` or `none`, never `--dry-run`) appends
  one sanitized decision record to `history.json` in the cache folder: what was
  requested, what won, how it was chosen (`automatic`, `preferred` or `use`),
  the quota snapshot at that moment, reasons, warnings, alternatives, skipped
  routes and the reservation id. `verify` and `release` update only the
  lifecycle facts (`dispatchId`, `launch`, `outcome`, `endedAt`) of their own
  reservation, with `verify` also closing `outcome` and `endedAt` from the
  settled reservation state on terminal verdicts (`rejected`, `reported`,
  `failed`).
- **Bounded, self-cleaning storage.** By default `history.json` keeps at most
  50 records and nothing older than 7 days (`history.maxRecords` and
  `history.maxDays` in the config). Dropped and expired records are removed
  from disk on every write (including `history clear --before`) and whenever
  `history` is read, even with recording off. `orcacompass history [--limit <n>]
  [--since <iso-date>] [--agent <id>] [--json]` lists decisions newest first,
  and `orcacompass history clear [--before <iso-date>] [--json]` removes them
  on demand.
- **Safe under parallel routes and privacy-filtered.** Writes use an exclusive
  lock (`history.lock`, 2-second bounded wait, stale-lock takeover) and fenced
  atomic temp-file renames; a failed or timed-out history write warns without
  failing the route, an unreadable file is backed up to `history.json.corrupt`
  before reset, and newer schema versions are left untouched with a warning.
  `--tier-reason` and raw launch commands are omitted, stored identifiers and
  pool labels are validated, and copied diagnostics are sanitized to redact
  absolute paths, emails, tokens, credentials, environment values and prompt
  flags.

## 0.3.3

- **A new 5-hour window no longer pushes an agent down the list.** OrcaCompass
  now checks only how much of the 5-hour quota is left, so an agent whose week
  is about to end with most of it unused goes first. This also helps Gemini in
  Antigravity, where the 5-hour reset time kept moving forward while the quota
  was unused.
- OrcaCompass still compares weekly and monthly usage with how much time has
  passed. A nearly full 5-hour window can still move an agent down the list.
  Workers may use more of that quota before OrcaCompass switches agents.
- The limits are unchanged. By default, if adding a worker would bring any quota
  to 85% or more, that agent is a fallback. At 90% or more, OrcaCompass won't
  pick it automatically.
- For scripts, `--json` now returns `null` for `elapsed` on 5-hour windows.
  The text output says `short window (scored on the capacity left)`.

## 0.3.2

- **Setup takes one step.** On a first run with a usable route, `orcacompass
  setup` shows the agents it found and saves automatic routing when you press
  Enter. Choose **Customize settings**, or run setup again, for a menu of agents,
  favorite routes, blocked models and the favorite usage threshold. **Preview
  routing** shows a route per tier without reserving quota. Nothing is written
  until **Save & exit**, and canceling discards every edit.
- **Setup in chat saves all changes at once.** The bundled Skill reads a compact
  summary, offers the recommended settings or customization, and applies direct
  requests such as "disable Grok and prefer Codex for daily tasks" together. New
  for scripts, all with `--json`: `setup --summary`, `setup --yes`,
  `setup --preview [--stdin]` and `setup --apply --stdin`. `setup --json`,
  `--complete` and `--skip` still work.
- **Compressed rows in Orca's model catalog are read.** Orca now stores most
  rows of `agent-model-catalog.db` compressed with zstd. OrcaCompass dropped
  those rows without a word and used an older uncompressed one, or none, so new
  Claude and Codex models could be missing and `route --use` called them
  `not available`. It now decompresses them with Node.js's own zstd, which needs
  Node.js 22.15 or later (or 23.8 or later on 23.x).
- **A catalog row that cannot be read is reported, never replaced by an older
  one.** When an agent's newest row is damaged, uses an unknown encoding, or is
  compressed on a Node.js without zstd, the database is skipped for that agent
  and its next model source is used. `orcacompass status` gives the reason after
  `Orca's model catalog skipped`. Other agents' rows are not affected.
- **An Antigravity account Orca reports no quota for is no longer called "not
  signed in".** Orca reports such an account (signed in, but with no quota to
  read, for example Google Cloud pay-as-you-go, which may be billed per use) as
  `unavailable` with the failure kind `usage-unavailable`. OrcaCompass skipped it
  with `not signed in or unavailable`. It now says that Orca has no quota data
  for the account, that it may be billed per use, and to check with the user
  before allowing it with `orcacompass no-quota on`.
  Routing, snapshots and reservations are unchanged by default.
- **New, off by default: `orcacompass no-quota on`.** With it on, `--use
  antigravity/<model>`, or `--agent antigravity` as the only agent, runs such an
  account with a warning about possible charges and no reservation (a known
  exhausted quota of the same account still blocks it). It is never taken
  automatically, not when every subscription is exhausted, not when no other model
  covers the job, and not through `prefer`: it is offered under `options.use`
  with `noQuota: true`, and the bundled Skill tells the Orchestrator to ask the
  user first. `no-quota off` turns it off again and `orcacompass agents` shows the
  state. The setting is `allowNoQuotaAgents` in the config.
  Thanks to @iharc-jordan for the report and the original fix (#48, #49).

## 0.3.1

- **Reliable release notices inside agent shells.** In `notify` mode, `route`,
  `status`, `verify` and `refresh` now run a due npm release check in parallel
  while waiting on Orca, aborting without adding wait time if the command
  finishes first (and falling back to the detached check). This prevents agent
  harnesses that tear down child process trees on command exit from killing the
  lookup before it records an answer.
- **No 24-hour lockout on interrupted lookups.** If a `notify` check was
  claimed but died before recording an answer or error, the next command
  retries after 5 minutes instead of waiting a full interval. Genuine lookup
  failures still wait the full interval.
- **Skill notice reminder.** `Route, then launch` now points directly to
  `New releases` when `route --json` includes an `update` object.

## 0.3.0

- **`verify` supports Orca 1.4.304 structured chat workers.** `verify` now
  calls `worker-show --full` (falling back for older Orca versions) and reads
  structured workers with `worker-read --source auto` instead of polling a
  missing terminal for 60 seconds. Refusal detection reads assistant/agent
  chat text, Orca's structured `modelUnavailable` error blocks (including
  Codex reports without a model detail), and `worker.lastError`, while
  ignoring prompts, reasoning, tool output, and ordinary prose. Reservations
  and refusals match the routed `requested` model id first alongside the
  `effective` id (`launchIds`), and terminal-only advice is updated for both
  chats and terminals.
- **Refused models are skipped for 1 hour by default, with targeted
  unblocking.** `rejectionTtlHours` now defaults to `1` instead of `168` (a
  week), still configurable in `config.json`. `orcacompass rejected --clear`
  accepts optional `--agent <id>` and `--model <id>` filters to forget a
  single refusal without wiping others, `route --use` names the exact unblock
  command when a refused model is requested explicitly, and the Skill instructs
  orchestrators to tell the user why a model was refused, what replaced it, and
  that they can ask in chat to unblock or retry it sooner.
- **Update state and automatic-update durability.** Transient Windows read
  errors on `update.json` no longer overwrite saved state, `update --check`
  reports state read failures accurately instead of claiming another check is
  running, `claimNotice` skips locking when nothing is pending, and routes that
  launch nothing (`decide`, `none`) show pending notices without consuming
  them. Atomic file renames/unlinks now retry transient Windows errors across
  all journal, consent, config, Skill-refresh, and placement-table writes;
  failure counts are computed inside the transaction; a journal save error
  never kills `npm` mid-swap; interrupted-update recovery retries after 10
  minutes (capped at 3 hurried attempts); busy deferrals retry after 60
  minutes; and an account folder inside a Git repository (`~/.git`) is reported
  up front during `auto-update enable` and status instead of failing silently.
- **Skill refresh and older-CLI wording.** Unchanged Skill copies that already
  match the newly installed version are reported as already up to date rather
  than modified, older or edited copies get a clearer message, and the Skill's
  older-CLI fallback notices are merged into one message per conversation.

## 0.2.9

- **`--demand` takes `low`, `mid`, `high` and `top`.** The effort demand used
  `low`, `moderate`, `high` and `exceptional`; `mid` and `top` now name the
  same steps as in `--need`. The route JSON (`effort.demand`), the effort
  reason (`effort: medium from mid effort demand (balanced policy)`), the
  warnings, the help text and the error for an unknown demand use the new
  names. The effort each `effortPolicy` gives a demand is unchanged, and so
  are the effort levels, `none` to `max`.
- **The earlier names are still accepted.** `--demand moderate` is read as
  `mid` and `--demand exceptional` as `top`, in any letter case, so a Skill or
  script written for 0.2.8 keeps routing. The output reports `mid` or `top`.
- **Update the Skill together with the CLI.** The 0.2.9 Skill passes `mid`
  and `top`, which releases up to 0.2.8 reject with `unknown demand`. The
  Skill then retries once with the earlier name and tells you to run
  `orcacompass update`, which installs the CLI and its matching Skill.

## 0.2.8

- **Release notices are on by default.** After a command prints its output,
  a background process checks for a newer stable release, normally at most
  once a day. It runs `npm view orcacompass dist-tags.latest` in the cache
  folder with retries disabled and a 20-second timeout. It saves the answer
  in `update.json`. The command can finish without waiting for npm or making
  a network request for updates.
- **Refresh your Skill once when upgrading from 0.2.7.** Its Skill neither
  relays the new notices nor sends its version to the CLI. Run
  `orcacompass install --global --yes --skill-only` for a user-level Skill,
  or `orcacompass install --yes --skill-only` from a trusted project root
  for a project Skill. The new Skill passes its version on each route, so
  OrcaCompass can report when the Skill the agent loaded is older or newer
  than the CLI.
- **Choose when to check.** `orcacompass update --check [--json]` checks
  immediately without installing anything. `orcacompass update-mode` shows
  the mode. Pass `notify` (the default) or `off` to save `update.mode`.
  `update.checkIntervalHours` defaults to 24, also its minimum. An invalid
  update setting produces a warning instead of a config error. An invalid
  mode falls back to off and an invalid interval to 24 hours. Setting
  `ORCACOMPASS_UPDATE=off`, a non-empty `NO_UPDATE_NOTIFIER` or `CI`
  disables checks and notices for that process. No environment variable can
  enable them.
- **Automatic installation requires explicit consent.** Run
  `orcacompass auto-update enable` to read the warning and confirm. Eligible
  global npm installations wait for releases to be public for 72 hours by
  default. On 0.x only patches of the installed minor version qualify.
  Installations using a mirror, proxy or custom certificate authority receive
  notices only. The worker waits for a quiet moment with no worker reserved
  in the same profile, stages verified tarballs and checks again before the
  swap. It tests the new CLI, rolls back a failed upgrade and pauses after a
  deliberate downgrade. When the CLI still starts, the next due check
  recovers an interrupted swap. After a verified update, it refreshes existing,
  unmodified user-level Skills offline and reports the outcome. Refresh a
  project Skill manually from its project root. `auto-update disable`
  returns automatic mode to notices and preserves an existing off mode.
- **A command can fail once during npm's file swap.** Repeat it after the
  swap. In end-to-end tests the swap took 0.6 to 2.9 seconds. Of the
  commands started during it, 1 of 5 failed on macOS and on Linux, and up
  to 12 of 21 on Windows. A route still gathering usage, a dry run and an
  interactive setup can escape the same profile's ledger-based quiet check.
  The swap is tested on Windows, macOS and Linux with Node 24. Node 20 and
  the nvm, fnm, mise and asdf version managers were not tested.
- **Where notices appear.** When a stable release is available, `route` and
  `setup` can include an `update` object in JSON with `current`, `latest`,
  `message` and `command` (global and project forms). Text output emits one
  `update:` line on stderr. The Skill relays the notice once after launching
  the worker. It runs a manual update only at the user's request.
  `route --dry-run` preserves the notice and a cancelled setup wizard shows
  none. `status` always reports update state in JSON and text, including a
  short error line when relevant. With updates off it keeps the facts, omits
  `message` and `command`, and the Skill stays silent. `status --json`
  includes the `notified` history.
- **Concurrent commands share a lookup and a notice.** Changes to
  `update.json` use short transactions under `update.json.lock`. Each
  writer rereads the file and changes only its own fields. If a foreground
  command cannot take the lock immediately, it skips its update work.
  Checking the interval and claiming the lookup happen in one step.
  Attempt IDs and sequence numbers keep a late answer from overwriting a
  newer one. The lookup lock respects a live owner for 30 minutes and
  removes only the exact lock it examined. The background process receives
  an absolute cache path and stops if the folder is missing. A notice is
  delivered only when its claim is recorded. The last eight notified
  releases are remembered, so concurrent commands deliver a notice once
  and a change of npm's latest tag does not repeat it within seven days.
  An outstanding release can be announced again after seven days.
- A non-regular `update.json` or one larger than 64 KB counts as missing.
  Stored error summaries are limited to 500 characters. A deeply nested
  value in the `update` section no longer crashes the warning about it.

## 0.2.7

- **Quota buckets are ranked by a pace score instead of the capacity left.**
  Windows of different lengths (a five-hour session, a week, a month) were
  compared by the raw percentage left, so 30% left of a week that ends tonight
  ranked the same as 30% left of a month that began yesterday. Each bucket now
  scores `elapsed - usage`: the percent of its window that has passed, minus
  the reported usage and what is reserved for workers already routed. Capacity
  that would go unused at the reset ranks first; a bucket used faster than its
  clock ranks after it. The score is a difference held between -100 and 100,
  not a projection, and it only orders buckets: the risk thresholds, the
  reservations and the choice of the most economical route inside a bucket
  are unchanged, and the buffer of the worker being routed still counts for
  those two only. A route on several windows is ranked by its lowest-scoring
  one. A window Orca reports without a reset time or a length is scored on the
  capacity it has left, as before, and a window Orca does not report is not
  counted. The clock is read at the snapshot, like the usage. `status`, the
  route reasons and the `selection:` line show the clock and the score; the
  JSON adds `elapsed` and `score` to every bucket and `score` to `quota`.
- **Cost tiers have names of their own: `economy`, `standard`, `premium` and
  `xpremium`.** They shared `light`, `daily`, `advanced` and `frontier` with
  the tier a job requests and with the evidence class, so one model could be
  `daily` by price and `frontier` by strength. Those four words now name only
  the job tier (`--tier`, `requestedTier`, preferences, `defaultEffort`) and
  the strength of a model (axis bands, evidence class, evidence cuts). With
  the default `costBands`, `economy` is under $1 per million blended tokens,
  `standard` $1 to under $5, `premium` $5 to under $12 and `xpremium` $12 and
  up; each cost tier corresponds to the tier at the same step. The new names
  appear in `tiers`, `ranking`, `status` (`(standard cost tier)`), the route
  reasons (`cost: standard ($4.00/M blended, maker price)`), the upgrade
  messages, the JSON `tier` of a decision, of its `alternatives` and of its
  `options`, `quality.cost.tier`, the rows of the buffer table
  (`reservations.buffers`; `minimal` keeps its name) and the `tier` of a
  reservation record. Config files and stored reservation records that use
  the old names are still read: in `tierOverrides`, `reservations.buffers`,
  `reservations.overrides[].buffers` and `reservations.modelTiers` an old
  name means the cost tier at the same step. The text output of `route` now
  starts with the requested tier (`advanced → codex · gpt-6.1-sol · medium`)
  instead of the pick's cost tier, which is on the `cost:` line.
  `placements.json` is schema 6 and is rebuilt once, on the first run.
- **Cursor's `monthly` total no longer counts beside its named pools.** Cursor
  enforces `Cursor Models` and `Other Models` each on its own, and the
  `monthly` figure Orca reports with them is their combined total: it has no
  limit of its own and cannot fill before a pool does. Counted as a bucket,
  it ranked a model by usage of the pool it does not draw on, so heavy use of
  other makers' models through Cursor pulled Cursor's own models down. Each
  model is now ranked and reserved on its own pool only. `monthly` is still
  read for a Cursor account that reports no named pool. A `monthly` reading
  stored by an earlier release is dropped when the ledger is loaded.

## 0.2.6

- **Routing is quota first, and no longer forecasts usage.** The headroom
  projection (pace, expected use at reset, the seven-day urgency discount) is
  removed. A route is ranked by the effective capacity left in its most
  restrictive quota bucket; inside a bucket the most economical eligible route
  wins. `headroom` and `risk` are gone from the JSON; `quota` and `buckets`
  report reported, reserved, effective and prospective usage per bucket.
- **Per-quota worker reservations replace the flat hand-out buffer.** Each
  routed worker reserves percentage points on every window its model is
  declared to draw on (recording account and plan), by cost tier and effort
  (`reservations.buffers`, `reservations.modelTiers`, and per-provider, plan
  and window `reservations.overrides` with `scale` bounded to `0`–`100`). The
  reserved total is rebuilt from the worker records on every usage snapshot and
  never accumulates. Records live in `reservations.json` (version 2; version 1
  files are read and rewritten) under an owner-tracked lock that takes over
  immediately from an exited holder and respects a live owner for 30 seconds.
  New: `orcacompass release`, `verify --reservation`, `route --dry-run`.
- **`route` fails closed when quota cannot be reserved.** If the reservation
  ledger cannot be locked, read or written, `route` prints nothing on stdout,
  exits 1 and says `quota could not be reserved (…): nothing was routed`.
  `--dry-run` is the explicit unreserved path and warns when the ledger could
  not be written. An unreadable ledger file is kept as
  `reservations.json.corrupt` and rebuilt with the workers Orca reports live;
  `route` and `status` warn.
- **Reservations are released window by window.** A finished worker stops
  counting on a window once a reading with a valid percentage was taken at
  least `settleSeconds` after the worker ended and after the snapshot it was
  allocated on (`settled` lists them); a window without a valid percentage
  never settles a worker, and `settleSeconds: 0` no longer releases on the
  allocation snapshot itself. Claude windows carried forward by Orca's live
  session (`fableWeekly`, `monthly`) settle when their value changes or once a
  healthy snapshot is 20 minutes past the end. On Antigravity, a concrete
  window settled under its own name is no longer charged through its group key
  while other windows of that group wait to settle.
- **Timeout-inferred reservation ends and live-worker protection.** A worker
  Orca confirms live is never closed after `maxRunningHours`. Reservations
  abandoned after `pendingMinutes` or closed after `maxRunningHours` carry
  `inferred: true`, and later positive proof overrides them cleanly: Orca's
  live worker list or a late `verify` revives the record back to `running`,
  and an explicit `release` (including `--outcome failed-before-launch`)
  replaces the inferred end. Live records reserved before Orca reported a plan
  follow their account to the plan it discloses later without crossing
  accounts. Finished records are kept seven days from `endedAt` instead of
  `createdAt`, and one Dispatch counts once.
- **Risk thresholds and `preferRiskLimit` 100% ceiling.** Prospective usage
  below 85% is available, 85% to below 90% is caution (used only when nothing
  is available), and 90% and above is never routed automatically
  (`riskThresholds`). `preferRiskLimit` applies to prospective usage (default
  90), warns on config load when above `riskThresholds.highPercent`, and caps
  automatic preference allocation at 100% (`min(preferRiskLimit, 100)`):
  values above 100 remain accepted in `config.json` for compatibility, but a
  preference is never automatically allocated onto a fully `reserved` quota
  and hands back `WAIT`/`USE` instead.
- **The decision comes back instead of a silent fallback.** When no eligible
  route is below the threshold, `route` returns `status: "decide"` with
  `options.wait`, `options.use` and `options.lower`; `route --use <agent>/<model>`
  takes one. `status: "wait"`, `waitUntil` and automatic downgrades are gone;
  `--no-downgrade` is accepted and ignored with a warning. Cursor `auto` is
  offered under `options.lower` and never routed on its own.
- **Last-resort `decide` handoff.** When only last-resort agents are usable
  and cannot take the job automatically (high risk or lower requirements),
  `route` returns `status: "decide"` with `lastResort: true` options and a
  warning instead of `none`. When a safe last-resort option is appended to
  `options.use` alongside elevated-risk routes, its `USE:` line is also
  included in text `reasons`.
- **Effort as an eligibility test, plus preferred and `--use` effort variants.**
  A model must offer the demanded effort or the next higher one instead of
  losing points per step (a tier default still takes the nearest offered
  effort). `--demand` gives each demand its own effort under `balanced`
  (`exceptional` now maps to `xhigh`; `quality` maps `high` and `exceptional`
  to `xhigh`; route reasons say `effort demand`). Both `--use` and `prefer`
  naming an effort-variant id (e.g. `cursor/claude-sonnet-5-5-high`,
  `prefer daily cursor claude-sonnet-5-5-high`) launch and reserve that
  variant's encoded effort (conflicting preferences warn and fall back to the
  model at the planned effort). A model whose effort cannot be set and whose
  reported default is `none` or `minimal` no longer satisfies a higher demand.
- **Preferred unranked models and older releases.** Missing benchmark data on
  a manually preferred or `--use` model is reported as unknown coverage
  (`coverageNote`) rather than a downgrade or skip, while unranked models stay
  out of automatic routing. A preference or `--use` naming an older release in
  the same family and cost tier routes it while automatic routing still sees
  only the newest release. A preference held back only by `preferRiskLimit`
  that automatic routing never offers (unranked, older release, or effort
  variant) comes back as `decide` with `WAIT` and the preference first under
  `options.use` (`preferred: true`).
- **Usage accuracy, account identity and failed-fetch stand-ins.** A valid 0%
  is fully available; a missing reset time (`resetsAt` `0` or `null`) is kept
  as no reset time rather than skipped; a missing percentage stays unknown,
  never 0. Usage identity follows the account Orca read (including WSL), and
  an older reading never overwrites or deletes a newer snapshot. When Orca
  cannot be read or a single provider's refresh fails (even with no windows
  left) for the same account, the stored snapshot stands in as `retained`
  (medium confidence; known 100% still blocks, settles nothing, shown in
  `status` as `usage retained (<error>), updated …`), whereas `unavailable`
  (signed out) or a newer reading for another account clears it. One agent's
  malformed usage no longer makes every agent unreachable, snapshots without a
  time count as stale, and missing windows keep their last reading until they
  age out. Once Antigravity reports quota groups, obsolete ungrouped
  `session`/`weekly` snapshots are dropped; Antigravity windows of other
  lengths stay separate from 5h/weekly and bucket names are normalized.
  Claude's `monthly` spend window is read and declared; `rateLimits.opencodeGo`
  is ignored for now; selection reasons name windows that could not be read.
- **`status`, `setup`, `verify` and `release` updates.** `status --json`
  `reservations[].buckets` lists the actual reported windows each reservation
  draws on (including dynamic Antigravity group windows such as 1-day, with no
  unreported fallback windows), holding 0 points for inactive or settled
  windows. Explicitly preferred routes stay visible in `status` and `setup`
  even when `upgraded: true` (automatic structural upgrades stay hidden on the
  cheaper tier). The `status` decision line distinguishes routes held only by
  `preferRiskLimit` or last-resort agents from routes above the risk
  threshold. `verify` with an `unknown` verdict (such as `--wait 0`) binds the
  Dispatch while leaving the reservation `pending`; a reservation already
  bound to one Dispatch is never moved to another (`reservationError` in
  `verify`, exit 1 in `release`).
- **Gemini lines, Antigravity `-xhigh` and placements schema 5.** Each Gemini
  line is its own family (`Gemini 4 Neon`, `Carbon`, `Argon`, `Hydrogen`), and
  a new Gemini release with no evidence yet inherits scores and cost tier from
  its line's previous release (`assumed`). Antigravity `-xhigh` model ids are
  grouped with their base model as `xhigh`, and Claude/GPT models in
  Antigravity take their efforts from Orca's model catalog when listed.
  Placement table schema 5 rebuilds automatically on first run.
- Removed config keys, ignored with a warning: `thresholds`,
  `usageRiskLimit`, `handoutMinutes`, `handoutPercent`.
- `npm run build` cleans `dist` first, so deleted modules no longer ship.

## 0.2.5

- Added the OrcaCompass website with a landing page, user guide, examples,
  contributing, changelog and community pages, a custom theme, and site
  verification in CI. Publication remains a manual maintainer action.
- Routing compares every route that covers the job across all cost tiers.
  Among unblocked routes with known usage, the score is the reset-adjusted
  headroom in percentage points minus a price adjustment of
  `5 × p / (p + 4)` points for a blended price of `p` USD per million tokens
  (at most five points), and the highest score wins. Before, the cheapest
  covering cost tier was used first and a pricier tier only when the cheaper
  one was blocked or strained.
- A usage window blocks its routes only when Orca reports it as 100% used.
  `thresholds.longPercent` and `thresholds.sessionPercent` (95 and 90) are now
  warning levels: a pick at or above them carries the warning
  `<window> quota is N% used; resets in …`. Recent hand-outs lower headroom
  but no longer block a window.
- `usageRiskLimit` only adds the warning `selected route is expected to end
  above N% of its usage window` to the pick; it no longer changes which route
  is picked. The warnings `cheaper <tier> cost tier passed over …` and `every
  unblocked route that covers the job is expected to end above …` are gone.
- `upgraded` is `true` only when no route at or below the requested tier
  covers the job. A pricier route picked for its headroom is an ordinary pick.
- With `--effort`, a covering route from any cost tier that can apply the
  effort is used; the result is `none` only when no covering route can.
- Route reasons show `covering routes: N across all cost tiers` in place of
  `fit group: …`, a `selection: …` line with the pick's score, and the price
  of the `next best` route. `alternatives` can span cost tiers.
- `status --json` adds `reportedUsedPercent` to a usage pool whose
  `usedPercent` includes recent hand-outs.
- The message shown when this Node.js cannot read Orca's databases now names
  Node 22.13, the first release where `node:sqlite` works without a flag (it
  said 22.5).

## 0.2.4

- Upgrading no longer keeps older evidence (and its need cuts) for up to
  `evidenceTtlHours`. The evidence loader never uses a snapshot older than the
  one bundled with the installed release: a fresh cache older than it is
  checked against the repository at once, and the bundled snapshot wins when
  the repository is unreachable or lags the release. The bundled snapshot is
  dated from its small manifest, so a fresh cache costs no extra parse.
  `status` and `route` warn if the evidence in use is still older than the
  bundled snapshot.

## 0.2.3

- Lowered the `low` need cuts to coding 60, agentic 35 and reasoning 70 (from
  70, 60 and 76), so simple jobs can go to the good small models, and the
  `mid` cuts to coding 75, agentic 70 and reasoning 80 (from 78, 72 and 84).
  The `high` reasoning cut is 86 (from 89); the other `high` cuts are
  unchanged. The cuts travel with the evidence snapshot, so 0.2.2
  picks them up on its next refresh.
- A route expected to end its usage window above the new `usageRiskLimit`
  (default 90%) is strained. When every covering route in the cheapest cost
  tier is blocked or strained, routing moves to the cheapest pricier tier that
  has a route with known usage below the limit, and warns. When every covering
  route is strained, the one with the most room in the cheapest tier that is
  not fully blocked is used, with a warning, so the job keeps its level. Before,
  the cheapest tier was kept until it was fully blocked, and then the job was
  downgraded even if a pricier covering route still had room.
- Evidence refreshed from LLMBenchmark's 2026-11-15 dataset: Gemini 4 Hydrogen
  and four other models added, Muse Wonder now has agentic and reasoning
  scores, and about 900 more benchmark results.
- New need level `top`, above `high`: coding 87, agentic 82, reasoning 90.
  Pass it with `--need` (there is no tier for it), for the rare job where
  `high` is not enough; the Skill says when. Its cuts are a separate
  `topBands` field in the evidence snapshot, so 0.2.2 keeps reading the
  snapshot.
- The Skill defines every level of each skill (coding: implementation
  difficulty; agentic: autonomy and adaptive execution; reasoning: cognitive
  problem-solving difficulty), so the orchestrator rates jobs more
  consistently.
- Of two routes with the same headroom that both cover the job, the cheaper
  model now wins before the higher score. Routes on one agent share its usage
  pools, so a covering GPT-6.1 Terra is chosen before GPT-6.1 Sol. A model that
  falls short never wins on price.
- Curated models can name a `fallback` model whose score stands in on axes
  they have no evidence for, labelled `assumed`. Composer 2.5 takes its
  agentic score from Kimi K2.5.
- `verify` no longer reports `stalled` for an agent that is idle because the
  task never reached its terminal. It keeps waiting for the prompt, and if it
  never arrives returns `unknown` with `unsent: true` and tells the
  coordinator not to reroute.
- Added `orcacompass --version` (also `-v` and `version`).
- Claude Code's and Codex's model lists now come first from Orca's model
  catalog: the models Orca's model picker offers, with the efforts and default
  effort Orca allows for each. Their own caches come second. Orca saves no
  other agent's list there, so the others keep their own sources. Orca moved
  that catalog from `agent-model-catalog.json` to `agent-model-catalog.db`,
  which 0.2.2 did not read; the JSON file is still read for older Orca
  versions. Reading the database needs `node:sqlite` (Node.js 22.13+ without
  flags); without it the agent's note says the catalog was skipped.
- Muse is routed from a built-in list (Muse Wonder, Muse Spark 1.1, Muse
  Ember, Muse Spark 1.3) with Orca's Muse efforts, `minimal` to `max`. Neither
  Muse nor Orca lists Muse models, so 0.2.2 only detected Muse.

## 0.2.2

- Replaced Model Index and Models.dev sources with a daily
  owner-refreshed evidence snapshot from [LLMBenchmark.ai](https://llmbenchmark.ai)
  (CC BY 4.0).
- Removed `scoreWeight` and `modelsDevTtlHours`; existing keys warn and are ignored.
  `scoreSource` remains for one release as an alias of `evidenceSource`.
- Added `--need`, `needs`, `needsSource`, `quality`, `evidenceSource`, `ranking`
  and `tiers --axis`; `--tier` remains supported.
- Recent hand-outs adjust pool usage. Cursor `auto` is now a fallback.
- Models get a cost tier from their maker price (LLMBenchmark pricing, blended
  3:1, `costBands`); routing takes the cheapest cost tier whose evidence covers
  the job, then the most headroom. `tiers` groups by cost; `ranking` shows
  capability evidence alongside cost. Scores are raw evidence; `classWeight`
  is removed and warns.
- Older generations are hidden only behind a newer release of the same cost
  tier; older models in another cost tier remain routable.
- Placement table schema 4 is rebuilt on first run; snapshot schema stays 1
  with optional pricing.
- The raw LLMBenchmark dataset is committed at `data/llmbenchmark/dataset.json`;
  the refresh script reads it from there (`--fetch` downloads a fresh copy) and the
  workflow rebuilds the snapshot when it changes.
