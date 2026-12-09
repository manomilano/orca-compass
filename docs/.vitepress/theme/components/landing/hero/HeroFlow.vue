<script setup lang="ts">
/**
 * Animated diagram beside the hero headline: how one request becomes routed workers.
 *
 * It follows the Skill's own order (skills/orcacompass/SKILL.md, "Route, then launch"), once
 * per worker: the orchestrator asks OrcaCompass about a job (`orcacompass route`), OrcaCompass
 * answers with an agent, model and effort, the orchestrator launches the worker with them
 * (`orca orchestration worker-start`). Each launched worker shows a small grid of squares that
 * ripples while it runs.
 *
 * Between the two sits what OrcaCompass weighs besides the job: how much of each subscription
 * is used. One bar per subscription, told apart by its maker's colour and nothing else. The
 * bars follow the real rule (docs/tiers-and-routing.md, "Ranking eligible routes"): a job goes
 * to the subscription with the most room, and a routed worker takes a share of it. So the bar
 * that was just picked grows, and the next job goes to whichever bar is then the shortest: the
 * same one again when it still has the most room. The order is therefore uneven on purpose, as
 * it is in use: the emptiest subscription takes three jobs and the fullest takes one. A share
 * stays on its bar after the worker is done, as used quota does. Only when all six jobs are
 * routed does the picture rest: the last workers finish, the three bars fall back together, and
 * it starts again. The windows are taken to be equally far along, which makes the shortest bar
 * the one with the most room. A share is larger for a costlier model at a higher effort, as the
 * real buffer is, and is drawn far larger than the 0.5 to 3.5 points a worker reserves.
 *
 * Two colours carry the two halves of the request through the picture: blue for the split
 * into workers, gold for what OrcaCompass picks.
 *
 * Plain SVG in a viewBox, so the server-rendered page already holds the finished picture: the
 * first three workers launched. The motion is CSS only and runs only when the reader allows
 * motion. The jobs are parts of the one job the request names; there are more of them than
 * worker slots, so each slot shows two jobs in turn.
 *
 * The routes and usage figures are illustrative, and each route is one OrcaCompass can return for that job: the model
 * meets the job's needs in the bundled evidence snapshot. Both hard jobs ask for high effort,
 * and only the enemy AI gets Opus: it is rated `high` on all three needs, which Sonnet misses
 * on the agentic axis. The physics engine needs `mid` there, so the cheaper Sonnet covers it.
 * Cursor carries the effort inside the model id, so its routes have no separate effort
 * (docs/effort.md).
 */
import { withBase } from 'vitepress'

/** Width of one character in the mono face, as a share of the font size. */
const MONO = 0.6

/** The two actors: small round portraits, each centred under its name, joined by an ask lane and an answer lane. */
const orchestrator = { x: 50, y: 149, r: 30, art: withBase('/art/flow-orchestrator.webp') }
const compass = { x: 390, y: 149, r: 30, art: withBase('/art/flow-compass.webp') }
const ASK = `M${orchestrator.x + 33},141 H${compass.x - 33}`
const ANSWER = `M${compass.x - 33},157 H${orchestrator.x + 33}`
/** Centre of the lanes, where the question and the answer are written. */
const MID = (orchestrator.x + compass.x) / 2

/** A worker's box, right of the trunk that drops from the orchestrator. */
const BOX = { x: 76, width: 362 }

/** Worker boxes on screen. Job `i` lands in slot `i % SLOTS`. */
const SLOTS = 3

/**
 * In the order they are routed, each with the share of its subscription it takes, in percent.
 * The CSS timing below is written for exactly six, and for this order: the `flow-used-*`
 * keyframes name the jobs each bar grows with.
 */
const jobs = [
  { job: 'Build the physics engine', agent: 'claude', model: 'claude-sonnet-5-5', effort: 'high', share: 28 },
  { job: 'Design the levels', agent: 'codex', model: 'gpt-6.2-sol', effort: 'medium', share: 18 },
  { job: 'Add the start screen', agent: 'codex', model: 'gpt-6.1-terra', effort: 'low', share: 10 },
  { job: 'Write the enemy AI', agent: 'claude', model: 'claude-opus-5-5', effort: 'high', share: 30 },
  { job: 'Save the high scores', agent: 'codex', model: 'gpt-6.1-terra', effort: 'low', share: 10 },
  { job: 'Add keyboard controls', agent: 'cursor', model: 'grok-4.7-medium', effort: null, share: 18 },
]

/** One meter per subscription, side by side over the worker boxes: reported usage in percent. */
const METER = { width: 114, gap: 10, y: 217, height: 10 }
/**
 * Each bar's usage before the first job and after each job routed to it. The starting figures
 * are set so that every job above goes to the shortest bar of its moment; an edit that breaks
 * the rule fails the build instead of drawing a picture the router would not.
 */
const levels: Record<string, number[]> = { claude: [10], codex: [15], cursor: [48] }
const atRest: Record<string, number> = {}
jobs.forEach(({ job, agent, share }, i) => {
  const now = (name: string) => levels[name][levels[name].length - 1]
  const roomiest = Object.keys(levels).reduce((a, b) => (now(b) < now(a) ? b : a))
  if (roomiest !== agent) throw new Error(`HeroFlow: "${job}" would go to ${roomiest}, not ${agent}`)
  levels[agent].push(now(agent) + share)
  /** The finished picture shows the first three workers, so the bars rest where those leave them. */
  if (i === SLOTS - 1) for (const name of Object.keys(levels)) atRest[name] = now(name)
})
const meters = Object.entries(levels).map(([agent, steps], i) => {
  const most = steps[steps.length - 1]
  return {
    agent,
    used: steps[0],
    x: BOX.x + i * (METER.width + METER.gap),
    /** The bar at its longest, after its last job. */
    full: (most / 100) * METER.width,
    /** Each earlier stage as a share of that: `--s0` before any job, `--s1` after the first, and so on. */
    stages: {
      '--rest': atRest[agent] / most,
      ...Object.fromEntries(steps.map((step, n) => [`--s${n}`, step / most])),
    },
  }
})

const workers = jobs.map((worker, i) => {
  const y = 289 + (i % SLOTS) * 58
  const pick = worker.effort ? `${worker.model} · ${worker.effort}` : worker.model
  const route = `${worker.agent} · ${pick}`
  return {
    ...worker,
    y,
    pick,
    pickWidth: pick.length * 11.5 * MONO,
    route,
    routeWidth: route.length * 11 * MONO,
    /** From the orchestrator down the trunk and into this worker's box. */
    launch: `M${orchestrator.x},${orchestrator.y + orchestrator.r} V${y - 8} Q${orchestrator.x},${y} ${orchestrator.x + 8},${y} H${BOX.x}`,
  }
})
/** The running mark in a worker's box: a three by three grid of squares, lit in a wave from one corner. */
const BUSY = { x: 357, size: 3.4, pitch: 4.8 }
const squares = Array.from({ length: 9 }, (_, n) => {
  const column = n % 3
  const row = Math.floor(n / 3)
  return { dx: column * BUSY.pitch, dy: (row - 1) * BUSY.pitch - BUSY.size / 2, wave: column + row }
})

/** One entry per slot, for the parts drawn once per box. */
const slots = workers.slice(0, SLOTS)

/**
 * The request, in three runs. Widths are the runs' measured widths in the text face at 13.5px;
 * `textLength` holds each run to its width so the highlight behind it fits in any fallback font.
 */
const say = {
  job: { text: 'Build a browser game.', x: 14, y: 47, width: 131.3 },
  split: { text: 'Split it across Orca workers.', x: 153, y: 47, width: 177.7 },
  pick: { text: 'Use OrcaCompass to pick each model.', x: 18, y: 68, width: 244.2 },
}

const label =
  `You tell the orchestrator: ${say.job.text} ${say.split.text} ${say.pick.text} ` +
  'For each job it asks OrcaCompass, gets back an agent, model and effort, and launches an Orca ' +
  'worker with them. Each job goes to the subscription with the most room and takes a share of ' +
  'it, so the emptiest subscription gets the most jobs. ' +
  `Illustrative usage: ${meters.map((m) => `${m.agent} ${m.used}% used`).join(', ')}. ` +
  `Illustrative routes: ${workers
    .map((w) => `${w.job} runs on ${w.agent} with ${w.model}${w.effort ? ` at ${w.effort} effort` : ''}`)
    .join('; ')}.`
</script>

<template>
  <svg class="flow" viewBox="0 0 440 468" role="img" :aria-label="label" focusable="false">
    <defs>
      <clipPath id="flow-clip-orchestrator"><circle :cx="orchestrator.x" :cy="orchestrator.y" :r="orchestrator.r" /></clipPath>
      <clipPath id="flow-clip-compass"><circle :cx="compass.x" :cy="compass.y" :r="compass.r" /></clipPath>
    </defs>

    <!-- The request -->
    <rect class="flow__shadow" x="6" y="17" width="432" height="70" rx="2" />
    <rect class="flow__box flow__box--ink" x="1" y="12" width="432" height="70" rx="2" />
    <rect class="flow__tag" x="1" y="12" width="74" height="21" />
    <text class="flow__tag-text" x="38" y="23" text-anchor="middle">You say</text>
    <text class="flow__say" :x="say.job.x" :y="say.job.y" :textLength="say.job.width">{{ say.job.text }}</text>
    <rect class="flow__mark flow__mark--split" :x="say.split.x - 4" :y="say.split.y - 9" :width="say.split.width + 8" height="18" rx="2" />
    <text class="flow__marked" :x="say.split.x" :y="say.split.y" :textLength="say.split.width">{{ say.split.text }}</text>
    <rect class="flow__mark flow__mark--pick" :x="say.pick.x - 4" :y="say.pick.y - 9" :width="say.pick.width + 8" height="18" rx="2" />
    <text class="flow__marked" :x="say.pick.x" :y="say.pick.y" :textLength="say.pick.width">{{ say.pick.text }}</text>

    <!-- Everything under the request, moved down as one so the request stands apart from it -->
    <g transform="translate(0 18)">
      <!-- Fixed lines: the two lanes to OrcaCompass, the trunk to the workers -->
      <path class="flow__line" :d="ASK" />
      <path class="flow__line" :d="ANSWER" />
      <path class="flow__line" :d="`M${compass.x - 40},136 l7,5 l-7,5 M${orchestrator.x + 40},152 l-7,5 l7,5`" />
      <path v-for="slot in slots" :key="`line-${slot.job}`" class="flow__line" :d="slot.launch" />

      <!-- One round per worker: ask, answer, launch -->
      <g v-for="(worker, i) in workers" :key="worker.job" :class="{ 'flow__curtain': i >= SLOTS }" :style="{ '--i': i }">
        <circle class="flow__pulse" :cx="compass.x" :cy="compass.y" :r="compass.r" />
        <path class="flow__trail" :class="{ 'flow__trail--last': i >= SLOTS }" :d="worker.launch" pathLength="1" />
        <circle class="flow__dot flow__dot--ask" :style="{ offsetPath: `path('${ASK}')` }" r="5.5" />
        <circle class="flow__dot flow__dot--answer" :style="{ offsetPath: `path('${ANSWER}')` }" r="5.5" />
        <circle class="flow__dot flow__dot--launch" :style="{ offsetPath: `path('${worker.launch}')` }" r="5.5" />
        <text class="flow__ask" :class="{ 'flow__first': i === 0 }" :x="MID" y="127" text-anchor="middle">{{ worker.job }}?</text>
        <g class="flow__answer" :class="{ 'flow__first': i === 0 }">
          <rect class="flow__mark flow__mark--pick" :x="MID - worker.pickWidth / 2 - 5" y="165" :width="worker.pickWidth + 10" height="18" rx="2" />
          <text class="flow__pick" :x="MID" y="174" text-anchor="middle" :textLength="worker.pickWidth">{{ worker.pick }}</text>
        </g>
      </g>

      <!-- Orchestrator -->
      <text class="flow__heading" :x="orchestrator.x" y="104" text-anchor="middle">Orchestrator</text>
      <image :href="orchestrator.art" :x="orchestrator.x - orchestrator.r" :y="orchestrator.y - orchestrator.r" :width="orchestrator.r * 2" :height="orchestrator.r * 2" clip-path="url(#flow-clip-orchestrator)" preserveAspectRatio="xMidYMid slice" />
      <circle class="flow__ring" :cx="orchestrator.x" :cy="orchestrator.y" :r="orchestrator.r" />

      <!-- OrcaCompass -->
      <text class="flow__heading" :x="compass.x" y="104" text-anchor="middle">OrcaCompass</text>
      <image :href="compass.art" :x="compass.x - compass.r" :y="compass.y - compass.r" :width="compass.r * 2" :height="compass.r * 2" clip-path="url(#flow-clip-compass)" preserveAspectRatio="xMidYMid slice" />
      <circle class="flow__ring" :cx="compass.x" :cy="compass.y" :r="compass.r" />

      <!-- Usage limits: one bar per subscription, in its maker's colour -->
      <text class="flow__heading" :x="BOX.x" y="205">Usage limits</text>
      <g v-for="meter in meters" :key="`meter-${meter.agent}`">
        <rect class="flow__meter" :x="meter.x" :y="METER.y" :width="METER.width" :height="METER.height" rx="1" />
        <!-- Drawn at its longest and scaled down, so one bar can grow job by job and fall back once -->
        <rect
          class="flow__used"
          :class="`flow__used--${meter.agent}`"
          :style="meter.stages"
          :x="meter.x"
          :y="METER.y"
          :width="meter.full"
          :height="METER.height"
          rx="1"
        />
      </g>

      <!-- Workers -->
      <text class="flow__heading flow__heading--split" :x="BOX.x" y="250">Orca workers</text>
      <text class="flow__command" x="438" y="250" text-anchor="end">orca orchestration worker-start</text>
      <rect v-for="slot in slots" :key="`slot-${slot.job}`" class="flow__slot" :x="BOX.x" :y="slot.y - 25" :width="BOX.width" height="50" rx="2" />
      <g v-for="(worker, i) in workers" :key="`worker-${worker.job}`" :class="{ 'flow__curtain': i >= SLOTS }">
      <g class="flow__worker" :class="{ 'flow__later': i >= SLOTS, 'flow__worker--last': i >= SLOTS }" :style="{ '--i': i }">
        <rect class="flow__box flow__box--split" :x="BOX.x" :y="worker.y - 25" :width="BOX.width" height="50" rx="2" />
        <text class="flow__job" :x="BOX.x + 14" :y="worker.y - 10">{{ worker.job }}</text>
        <rect class="flow__mark flow__mark--pick" :x="BOX.x + 10" :y="worker.y + 2" :width="worker.routeWidth + 8" height="17" rx="2" />
        <text class="flow__route" :x="BOX.x + 14" :y="worker.y + 10.5" :textLength="worker.routeWidth">{{ worker.route }}</text>
        <rect
          v-for="(square, n) in squares"
          :key="n"
          class="flow__busy"
          :style="{ '--wave': square.wave }"
          :x="BUSY.x + square.dx"
          :y="worker.y + square.dy"
          :width="BUSY.size"
          :height="BUSY.size"
          rx="0.6"
        />
        <text class="flow__state" x="377" :y="worker.y">running</text>
      </g>
      </g>
      <text class="flow__command" x="438" y="443" text-anchor="end">Illustrative routes and usage</text>
    </g>
  </svg>
</template>

<style scoped>
.flow {
  /* One job is routed every step: six steps of jobs, then a rest of a step and a half. */
  --flow-step: 4s;
  --flow-loop: calc(var(--flow-step) * 7.5);
  /* Lines and frames; the highlights behind text are fixed so ink stays readable on them. */
  --flow-split: var(--oc-color-link);
  --flow-pick: var(--oc-color-route);
  display: block;
  width: 100%;
  height: auto;
  overflow: visible;
}

.flow text { dominant-baseline: central; fill: var(--oc-color-text); }
.flow__box { fill: var(--oc-color-surface); stroke: var(--oc-color-line); stroke-width: 2; }
.flow__box--ink { stroke-width: 3; }
.flow__box--split { stroke: var(--flow-split); }
.flow__shadow { fill: var(--oc-color-shadow); }
.flow__ring { fill: none; stroke: var(--oc-color-line); stroke-width: 2.5; }
/* Fixed colours, like every caption box. */
.flow__tag { fill: var(--oc-caption); stroke: var(--oc-ink); stroke-width: 2; }
.flow .flow__tag-text { fill: var(--oc-ink); font: 700 10.5px var(--oc-font-caption); letter-spacing: 0.04em; text-transform: uppercase; }
.flow .flow__say { fill: var(--oc-color-text-muted); font: 13.5px var(--oc-font-text); }
.flow__mark--split { fill: var(--oc-sky); }
.flow__mark--pick { fill: var(--oc-gold); }
.flow .flow__marked { fill: var(--oc-ink); font: 700 13.5px var(--oc-font-text); }

.flow__line { fill: none; stroke: var(--oc-color-text-subtle); stroke-width: 1.25; opacity: 0.55; }
.flow__trail { fill: none; stroke: var(--flow-split); stroke-width: 3; stroke-dasharray: 1; }
/* Shown only while travelling; without motion the finished picture says it all. */
.flow__dot { fill: var(--flow-pick); stroke: var(--oc-color-text); stroke-width: 1.5; opacity: 0; }
.flow__dot--launch { fill: var(--flow-split); }
.flow__pulse { fill: none; stroke: var(--flow-pick); stroke-width: 3; opacity: 0; transform-box: fill-box; transform-origin: center; }

.flow .flow__heading { fill: var(--oc-color-text-subtle); font: 700 11px var(--oc-font-mono); letter-spacing: 0.14em; text-transform: uppercase; }
.flow .flow__heading--split { fill: var(--flow-split); }
.flow .flow__command { fill: var(--oc-color-text-subtle); font: 10px var(--oc-font-mono); }
.flow .flow__ask { font: 600 12.5px var(--oc-font-text); opacity: 0; }
.flow__answer { opacity: 0; }
.flow .flow__pick { fill: var(--oc-ink); font: 700 11.5px var(--oc-font-mono); }
.flow .flow__first { opacity: 1; }
/* Jobs past the first three share a slot with an earlier one, so they wait their turn. */
.flow__later { opacity: 0; }

.flow__meter { fill: none; stroke: var(--oc-color-text-subtle); stroke-width: 1.25; }
/* Fixed maker colours: Anthropic orange, OpenAI blue, Cursor black. The edge keeps black visible on a dark page. */
/* Without motion the bars show the shares of the three workers in the finished picture. */
.flow__used {
  stroke: var(--oc-color-text-subtle);
  stroke-width: 1.25;
  vector-effect: non-scaling-stroke;
  transform-box: fill-box;
  transform-origin: left center;
  transform: scaleX(var(--rest));
}
.flow__used--claude { fill: #d97757; }
.flow__used--codex { fill: #2f6fed; }
.flow__used--cursor { fill: #0b0b0b; }

.flow__slot { fill: none; stroke: var(--oc-color-text-subtle); stroke-width: 1.25; stroke-dasharray: 4 4; opacity: 0.55; }
.flow .flow__job { font: 600 13.5px var(--oc-font-text); }
.flow .flow__route { fill: var(--oc-ink); font: 11px var(--oc-font-mono); }
/* Without motion the wave is frozen: brightest in one corner, fading to the opposite one. */
.flow__busy { fill: var(--flow-pick); opacity: calc(1 - var(--wave) * 0.18); }
.flow .flow__state { font: 700 11px var(--oc-font-mono); }

/*
 * One loop is 30 s. Each job runs it on its own clock, starting one 4 s step after the job
 * before it: in its first step it is asked about, answered and launched. A worker of the first
 * three jobs stays up for two more steps and leaves as the other job of its slot is asked
 * about. The last three stay until the rest at the end, when they leave together and the bars
 * fall back, so every loop starts from the same empty picture. Everything above is the finished
 * picture, which is what a reader who prefers reduced motion sees.
 */
@media (prefers-reduced-motion: no-preference) {
  .flow__trail, .flow__dot, .flow__ask, .flow__answer, .flow__worker, .flow__pulse {
    animation: var(--flow-loop) linear calc(var(--i) * var(--flow-step)) infinite backwards;
  }
  .flow__trail { animation-name: flow-trail; }
  .flow__trail--last { animation-name: flow-trail-last; }
  .flow__ask { animation-name: flow-ask; }
  .flow__answer { animation-name: flow-answer; }
  .flow__worker { animation-name: flow-worker; }
  .flow__worker--last { animation-name: flow-worker-last; }
  .flow__pulse { animation-name: flow-pulse; }
  /* On the loop's own clock, not a job's: the rest at the end is one moment for all of them. */
  .flow__curtain { animation: flow-curtain var(--flow-loop) linear infinite; }
  .flow__used--claude { animation: flow-used-claude var(--flow-loop) linear infinite; }
  .flow__used--codex { animation: flow-used-codex var(--flow-loop) linear infinite; }
  .flow__used--cursor { animation: flow-used-cursor var(--flow-loop) linear infinite; }
  .flow__busy { animation: flow-busy 1.2s ease-in-out calc(var(--wave) * 0.12s) infinite; }
  @supports (offset-path: path('M0,0')) {
    .flow__dot--ask { animation-name: flow-dot-ask; }
    .flow__dot--answer { animation-name: flow-dot-answer; }
    .flow__dot--launch { animation-name: flow-dot-launch; }
  }
}

@keyframes flow-dot-ask {
  0% { offset-distance: 0%; opacity: 0; }
  0.4%, 2.8% { opacity: 1; }
  3.2%, 100% { offset-distance: 100%; opacity: 0; }
}
@keyframes flow-dot-answer {
  0%, 5% { offset-distance: 0%; opacity: 0; }
  5.4%, 7.6% { opacity: 1; }
  8%, 100% { offset-distance: 100%; opacity: 0; }
}
@keyframes flow-dot-launch {
  0%, 8% { offset-distance: 0%; opacity: 0; }
  8.4%, 10.8% { opacity: 1; }
  11.2%, 100% { offset-distance: 100%; opacity: 0; }
}
@keyframes flow-ask {
  0%, 8.4%, 100% { opacity: 0; }
  0.8%, 7.2% { opacity: 1; }
}
@keyframes flow-answer {
  0%, 4.8%, 13.2%, 100% { opacity: 0; }
  5.6%, 12% { opacity: 1; }
}
/* OrcaCompass weighs the job between the question and the answer. */
@keyframes flow-pulse {
  0%, 2.9% { opacity: 0; transform: scale(1); }
  3.5% { opacity: 0.9; transform: scale(1); }
  5.3%, 100% { opacity: 0; transform: scale(1.35); }
}
@keyframes flow-trail {
  0%, 8% { stroke-dashoffset: 1; opacity: 1; }
  11.2%, 36.8% { stroke-dashoffset: 0; opacity: 1; }
  40%, 100% { stroke-dashoffset: 0; opacity: 0; }
}
@keyframes flow-worker {
  0%, 10.4%, 40%, 100% { opacity: 0; }
  12%, 36.8% { opacity: 1; }
}
/* The last three have no job waiting for their slot; the curtain below ends them together. */
@keyframes flow-trail-last {
  0%, 8% { stroke-dashoffset: 1; opacity: 1; }
  11.2%, 53.3% { stroke-dashoffset: 0; opacity: 1; }
  55%, 100% { stroke-dashoffset: 0; opacity: 0; }
}
@keyframes flow-worker-last {
  0%, 10.4%, 55%, 100% { opacity: 0; }
  12%, 53.3% { opacity: 1; }
}
/* Open from the fourth job (12 s) until the rest (26.5 s), then closed across the restart. */
@keyframes flow-curtain {
  0%, 40% { opacity: 0; }
  40.1%, 88.3% { opacity: 1; }
  91.7%, 100% { opacity: 0; }
}
/*
 * A bar grows by one share as each of its two answers arrives (1.7 s into jobs n and n + 3)
 * and keeps both. All three fall back together in the rest, from 27 s to 28.8 s.
 */
/*
 * A bar grows while its job's answer comes back: job k answers from 13.33k + 5.6% of the loop,
 * for two points. Claude takes jobs 1 and 4, Codex jobs 2, 3 and 5, Cursor job 6.
 */
@keyframes flow-used-claude {
  0%, 5.6% { transform: scaleX(var(--s0)); }
  7.6%, 45.6% { transform: scaleX(var(--s1)); }
  47.6%, 90% { transform: scaleX(var(--s2)); }
  96%, 100% { transform: scaleX(var(--s0)); }
}
@keyframes flow-used-codex {
  0%, 18.9% { transform: scaleX(var(--s0)); }
  20.9%, 32.3% { transform: scaleX(var(--s1)); }
  34.3%, 58.9% { transform: scaleX(var(--s2)); }
  60.9%, 90% { transform: scaleX(var(--s3)); }
  96%, 100% { transform: scaleX(var(--s0)); }
}
@keyframes flow-used-cursor {
  0%, 72.3% { transform: scaleX(var(--s0)); }
  74.3%, 90% { transform: scaleX(var(--s1)); }
  96%, 100% { transform: scaleX(var(--s0)); }
}
@keyframes flow-busy {
  0%, 100% { opacity: 0.2; }
  40% { opacity: 1; }
}
</style>
