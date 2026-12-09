<script setup lang="ts">
/**
 * Landing hero: the headline, actions and install command, with an animated diagram of how
 * one request becomes routed workers. The diagram sits beside the text from 1024 px and
 * under it below that. The section follows the light or dark theme.
 */
import { useData, withBase } from 'vitepress'
import HeroFlow from './hero/HeroFlow.vue'
import HeroInstall from './hero/HeroInstall.vue'

const { theme } = useData()
</script>

<template>
  <section id="hero" class="landing-section landing-section--alt hero" aria-labelledby="hero-title">
    <div class="oc-container hero__inner">
      <div class="hero__copy">
        <SectionHeading
          id="hero-title"
          :level="1"
          eyebrow="An Agent Skill for Orca"
          title="Pick the right model for every job."
        >
          <template #lead>
            <span class="hero__lead-line">
              When Orca assigns a task, OrcaCompass recommends the agent, model and reasoning effort
              for the job.
            </span>
            <span class="hero__lead-line">
              It uses regularly updated model benchmarks to match each task's complexity and factors
              in the quota left on each subscription.
            </span>
          </template>
        </SectionHeading>

        <div class="hero__steps">
          <HeroInstall label="Install" />
          <p class="hero__hint">
            <strong>To use it in every project, pick Global when asked.</strong> (or just ask your
            agent to do it)<br />
            Optional: run <code>orcacompass setup</code> to choose your agents, favorite models and
            bans, or ask your orchestrator to set it up.
          </p>
          <section id="hero-update" class="hero__update" aria-label="Update OrcaCompass">
            <HeroInstall update label="Already installed? Stay up to date" command="npx orcacompass@latest update">
              <template #aside>
                <p class="hero__version">
                  <span>Latest<span class="hero__version-more"> release</span></span>
                  <strong>{{ theme.packageVersion }}</strong>
                </p>
              </template>
            </HeroInstall>
            <p class="hero__hint">
              Add <code>--global</code> for a user-wide Skill. (or just ask your agent to do it)
              <a :href="withBase('/getting-started.html#update')">Update guide</a>
            </p>
          </section>
        </div>
      </div>

      <HeroFlow class="hero__flow" />
    </div>
  </section>
</template>

<style scoped>
/* The tinted band, with a soft light behind the diagram on the right. */
.hero {
  --oc-text-display: clamp(2.75rem, 2rem + 2.6vw, 4.25rem);
  padding-block: var(--oc-space-7);
  background-image:
    radial-gradient(60rem 34rem at 82% 30%, var(--oc-color-band-glow), transparent 70%),
    radial-gradient(var(--oc-color-halftone) 1px, transparent 1.4px);
  background-size: auto, 7px 7px;
}

.hero__inner {
  display: grid;
  align-items: center;
  gap: var(--oc-space-7);
}

.hero__copy {
  display: flex;
  flex-direction: column;
  gap: var(--oc-space-5);
  min-width: 0;
}

.hero__copy :deep(.oc-heading) {
  margin-bottom: 0;
}

/* Two sentences, one size under the usual lead: each starts its own line and breaks evenly. */
.hero__copy :deep(.oc-heading--h1 .oc-heading__lead) {
  font-size: var(--oc-text-md);
}

.hero__lead-line {
  display: block;
  text-wrap: pretty;
}

.hero__lead-line + .hero__lead-line {
  margin-top: var(--oc-space-2);
}

/* The install command, then one line on the optional setup step. */
.hero__steps {
  display: grid;
  /* A long command scrolls inside its box instead of widening the page. */
  grid-template-columns: minmax(0, 1fr);
  gap: var(--oc-space-3);
  max-width: 34rem;
}

.hero__hint {
  margin: 0;
  font-size: var(--oc-text-sm);
  color: var(--oc-color-text-muted);
}

.hero__update {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--oc-space-2);
  min-width: 0;
  margin-top: var(--oc-space-3);
  container-type: inline-size;
}

/* The release number, quiet beside the label: plain text with no frame or fill. */
.hero__version {
  display: flex;
  align-items: center;
  gap: 0.45em;
  margin: 0;
  color: var(--oc-color-text-muted);
  font-family: var(--oc-font-text);
  font-size: var(--oc-text-sm);
  font-weight: 600;
  white-space: nowrap;
}

.hero__version strong {
  color: var(--oc-color-text);
  font-family: var(--oc-font-mono);
  font-weight: 700;
}

/* Below the full width of the command box, the tag keeps only "Latest" and the number. */
@container (max-width: 33rem) {
  .hero__version-more {
    display: none;
  }
}

.hero__hint a {
  color: var(--oc-color-link);
  text-decoration: underline;
}

/* Capped so the diagram's text stays near body size on wide screens. */
.hero__flow {
  max-width: 30rem;
}

/* On phones the release number tightens to stay on the label's row. */
@media (max-width: 479px) {
  .hero__version {
    font-size: var(--oc-text-xs);
  }
}

@media (min-width: 1024px) {
  .hero {
    padding-block: var(--oc-space-8);
  }

  .hero__inner {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  .hero__flow {
    justify-self: end;
  }
}
</style>
