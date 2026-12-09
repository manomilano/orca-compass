<script setup lang="ts">
/**
 * Landing page composition. Each section is self-contained: it owns its
 * <section class="landing-section" id="..."> root and everything inside.
 * Keep the section ids stable; other pages may link to #install etc.
 *
 * The order follows a first visit: what it is and which agents it works with, how a route is
 * made and read, how to install, then where to read more. The story section ends with the agent
 * list. Tinted bands (`landing-section--alt`) alternate with plain ones from the hero down, so a
 * section added or removed means flipping the ones after it.
 */
import LandingCommunity from './LandingCommunity.vue'
import LandingDocsMap from './LandingDocsMap.vue'
import LandingHero from './LandingHero.vue'
import LandingInstall from './LandingInstall.vue'
import LandingRouteDemo from './LandingRouteDemo.vue'
import LandingStory from './LandingStory.vue'
import LandingWorkflow from './LandingWorkflow.vue'
</script>

<template>
  <div class="landing">
    <LandingHero />
    <LandingStory />
    <LandingWorkflow />
    <LandingRouteDemo />
    <LandingInstall />
    <LandingDocsMap />
    <LandingCommunity />
  </div>
</template>
