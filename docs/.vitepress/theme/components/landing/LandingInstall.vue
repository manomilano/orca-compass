<script setup lang="ts">
/**
 * Landing section "install": the three first steps as stops on one route, each beside the
 * command to copy. The command boxes are the hero's, so a command looks the same wherever the
 * page shows one.
 */
import { withBase } from 'vitepress'
import HeroInstall from './hero/HeroInstall.vue'
</script>

<template>
  <section id="install" class="landing-section landing-section--alt" aria-labelledby="install-title">
    <div class="oc-container">
      <SectionHeading id="install-title" title="Get started in three steps" />
      <aside class="install-requirements" aria-labelledby="install-requirements-title">
        <h3 id="install-requirements-title" class="oc-sr-only">Before you begin</h3>
        <p>Use Node.js 24 (recommended), signed-in agent CLIs and running Orca; <a :href="withBase('/getting-started.html#requirements')">check requirements</a>.</p>
      </aside>
      <ol class="steps">
        <li class="step">
          <span class="step__number" aria-hidden="true">1</span>
          <div class="step__text">
            <h3>Install</h3>
            <p>
              Installs the shared CLI and the Skill. To use it in every project, pick Global when asked, or
              keep Project for this one. You can also
              <a :href="withBase('/getting-started.html#with-your-agent')">ask your agent to install it</a>.
            </p>
          </div>
          <HeroInstall class="step__command" label="" />
        </li>
        <li class="step">
          <span class="step__number" aria-hidden="true">2</span>
          <div class="step__text">
            <h3>Set your preferences <span class="step__tag">optional</span></h3>
            <p>Choose agents, favorites and bans, then confirm the settings.</p>
          </div>
          <HeroInstall class="step__command" label="" name="Setup command" command="orcacompass setup" />
        </li>
        <li class="step">
          <span class="step__number" aria-hidden="true">3</span>
          <div class="step__text">
            <h3>Read your first route</h3>
            <p>Request an everyday route for your orchestrator to launch with the returned arguments.</p>
          </div>
          <HeroInstall class="step__command" label="" name="Route command" command="orcacompass route --tier daily --json" />
        </li>
      </ol>
      <div class="install-more">
        <CompassButton href="/getting-started#other-options" variant="secondary" arrow>More install options</CompassButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
.landing-section { --oc-section-pad: var(--oc-space-6); }
@media (min-width: 768px) {
  .landing-section { --oc-section-pad: var(--oc-space-8); }
}

.install-requirements { margin-bottom: var(--oc-space-5); }
p { margin: 0; color: var(--oc-color-text-muted); }
p a { color: var(--oc-color-link); text-decoration: underline; text-underline-offset: 3px; }
p a:hover { color: var(--oc-color-link-hover); }

/* One framed panel, like the agent list above: the steps are rows in it. */
.steps {
  --step-mark: 44px;
  --step-gap: var(--oc-space-6);
  display: grid;
  gap: var(--step-gap);
  margin: 0;
  padding: var(--oc-space-4) var(--oc-space-3);
  border: var(--oc-border-strong) solid var(--oc-color-line);
  background: var(--oc-color-surface);
  list-style: none;
}

/* The number, then the words, then the command: under the words on a phone, beside them from 960 px. */
.step {
  position: relative;
  display: grid;
  grid-template-columns: var(--step-mark) minmax(0, 1fr);
  align-items: start;
  gap: var(--oc-space-3) var(--oc-space-4);
}

/* The route from one number down to the next. */
.step:not(:last-child)::before {
  content: '';
  position: absolute;
  top: var(--step-mark);
  bottom: calc(var(--step-gap) * -1);
  left: calc(var(--step-mark) / 2 - 1.5px);
  border-left: 3px dotted var(--oc-color-route);
}

/* A caption box in the fixed colours of every caption box. */
.step__number {
  display: grid;
  place-items: center;
  box-sizing: border-box;
  width: var(--step-mark);
  height: var(--step-mark);
  border: var(--oc-border-strong) solid var(--oc-ink);
  border-radius: var(--oc-radius-sm);
  background: var(--oc-gold);
  color: var(--oc-ink);
  font-family: var(--oc-font-display);
  font-size: 1.75rem;
  line-height: 1;
}

.step__text { display: grid; gap: var(--oc-space-1); min-width: 0; }
h3 { margin: 0; font-size: var(--oc-text-lg); line-height: var(--oc-leading-snug); font-weight: 700; }

.step__tag {
  margin-left: var(--oc-space-2);
  color: var(--oc-color-text-muted);
  font: 400 var(--oc-text-sm) var(--oc-font-mono);
  vertical-align: middle;
}

/* Full width under the words on a phone, over the route line, so the command has room. */
.step__command { position: relative; z-index: 1; grid-column: 1 / -1; }
/*
 * One size down from the hero's, so the longest of the three commands shows whole beside its words.
 * It keeps that size on a phone, where the hero's command shrinks: here it has the full row. The
 * doubled class makes that hold whatever order the two components' styles load in.
 */
.step__command.step__command :deep(.install__command) { font-size: var(--oc-text-sm); }

.install-more { margin-top: var(--oc-space-5); }

/* On the narrowest phones the panel thins, so the install command shows whole. */
@media (max-width: 359px) {
  .steps { padding-inline: var(--oc-space-2); }
}

@media (min-width: 480px) {
  .steps { padding: var(--oc-space-5); }
}

@media (min-width: 960px) {
  .steps { padding: var(--oc-space-6); }
  .step { grid-template-columns: var(--step-mark) minmax(0, 1fr) minmax(0, 28rem); column-gap: var(--oc-space-5); }
  .step__command { grid-column: 3; }
}
</style>
