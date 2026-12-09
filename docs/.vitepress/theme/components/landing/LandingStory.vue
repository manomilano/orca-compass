<script setup lang="ts">
/**
 * Three-panel graphic-novel strip, the plain-words version of it, then the agents the routes
 * lead to. Panels stack on phones and sit side by side from 900 px.
 */
import LandingAgents from './LandingAgents.vue'
import StoryPanel from './story/StoryPanel.vue'
</script>

<template>
  <section id="story" class="landing-section story" aria-labelledby="story-title">
    <div class="oc-container">
      <SectionHeading id="story-title" title="Every worker needs a route" />

      <ol class="story__strip">
        <StoryPanel
          name="story-1"
          alt="Five orcas travel together through blue northern water beneath a bright mountain sky."
        >
          The pod trusted their leader to match each job to its best model.
        </StoryPanel>
        <StoryPanel
          name="story-2"
          caption-placement="bottom"
          alt="A lone orca faces intersecting ocean currents beneath storm clouds and distant mountains."
        >
          But the leader wasn't sure which model fit each job, or how to share the load.
        </StoryPanel>
        <StoryPanel
          name="story-3"
          alt="A golden compass lights three sea routes, each followed by an orca toward a separate island."
        >
          With OrcaCompass, every worker had a route.
        </StoryPanel>
      </ol>

      <p class="story__after">
        OrcaCompass uses regularly updated model benchmarks to match each task's complexity and
        factors in the quota left on each subscription.
      </p>

      <LandingAgents class="story__agents" />
    </div>
  </section>
</template>

<style scoped>
.story__strip {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--oc-panel-gutter);
  max-width: 36rem;
  margin: 0 auto;
  padding: 0;
  list-style: none;
}

/* The closing sentence, under the strip and as wide as it. */
.story__after {
  max-width: 36rem;
  margin: var(--oc-space-6) auto 0;
  font-size: var(--oc-text-md);
  line-height: var(--oc-leading-body);
  color: var(--oc-color-text-muted);
  text-wrap: pretty;
}

.story__agents {
  margin-top: var(--oc-space-6);
}

@media (min-width: 900px) {
  .story__strip {
    grid-template-columns: repeat(3, minmax(0, 1fr));
    max-width: none;
    /* Room for the panel shadows at the edge of the grid. */
    padding-right: 5px;
    padding-bottom: 5px;
  }

  .story__after {
    max-width: none;
    margin-inline: 0;
  }
}
</style>
