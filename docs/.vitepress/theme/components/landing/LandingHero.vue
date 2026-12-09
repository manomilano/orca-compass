<script setup lang="ts">
/**
 * Landing hero: the headline, actions and install command, with an animated diagram of how
 * one request becomes routed workers. The diagram sits beside the text from 1024 px and
 * under it below that. The section follows the light or dark theme.
 */
import { ref } from 'vue'
import { useData, withBase } from 'vitepress'
import HeroFlow from './hero/HeroFlow.vue'
import HeroInstall from './hero/HeroInstall.vue'

const { theme } = useData()

/** The install box shows the shell command, or a sentence to paste to a coding agent. */
const how = ref<'terminal' | 'agent'>('terminal')
const agentPrompt = `Install OrcaCompass for me. Follow ${theme.value.siteUrl}getting-started.html#with-your-agent`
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
            When Orca assigns a task, OrcaCompass recommends the agent, model and reasoning effort for
            the job. It uses regularly updated model benchmarks to match each task's complexity and
            factors in the quota left on each subscription.
          </template>
        </SectionHeading>

        <div class="hero__steps">
          <HeroInstall
            label="Install with"
            :command="how === 'agent' ? agentPrompt : undefined"
            :prompt="how === 'agent'"
          >
            <template #options>
              <div class="hero__how" role="group" aria-label="How to install">
                <button type="button" class="hero__how-option" :aria-pressed="how === 'terminal'" @click="how = 'terminal'">
                  Terminal
                </button>
                <button type="button" class="hero__how-option" :aria-pressed="how === 'agent'" @click="how = 'agent'">
                  Your agent
                </button>
              </div>
            </template>
          </HeroInstall>
          <p v-if="how === 'terminal'" class="hero__hint">
            Pick <strong>Global</strong> when asked, to use it in every project.
          </p>
          <p v-else class="hero__hint">Paste this into Claude Code, Codex or any other coding agent.</p>
          <p class="hero__hint">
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
              Add <code>--global</code> for a user-wide Skill.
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

/*
 * The two methods are tabs on the command box, as on a code sample with several variants. The
 * chosen one takes the box's own colours and so runs into it; the other stays pale.
 */
.hero__how {
  display: flex;
}

.hero__how-option {
  box-sizing: border-box;
  min-height: 30px;
  padding: 0 var(--oc-space-3);
  border: var(--oc-border-strong) solid var(--oc-color-line);
  border-bottom: 0;
  border-radius: var(--oc-radius-sm) var(--oc-radius-sm) 0 0;
  background: var(--oc-color-surface);
  color: var(--oc-color-text-muted);
  font-family: var(--oc-font-text);
  font-size: var(--oc-text-sm);
  font-weight: 700;
  letter-spacing: 0.01em;
  white-space: nowrap;
  cursor: pointer;
}

/* The two share the frame line between them. */
.hero__how-option + .hero__how-option {
  margin-left: calc(var(--oc-border-strong) * -1);
}

.hero__how-option:hover {
  color: var(--oc-color-text);
}

.hero__how-option[aria-pressed='true'] {
  background: var(--oc-abyss-deep);
  color: var(--oc-foam);
}

.hero__how-option:focus-visible {
  outline-offset: -4px;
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

.hero__update a {
  color: var(--oc-color-link);
  text-decoration: underline;
}

/* Capped so the diagram's text stays near body size on wide screens. */
.hero__flow {
  max-width: 30rem;
}

/* On phones the label, the switch and the release number tighten to stay on one row. */
@media (max-width: 479px) {
  .hero__how-option {
    padding-inline: var(--oc-space-2);
    font-size: var(--oc-text-xs);
  }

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
