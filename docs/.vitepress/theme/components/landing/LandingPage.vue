<script setup lang="ts">
/**
 * Landing page composition. Each section is self-contained: it owns its
 * <section class="landing-section" id="..."> root and everything inside.
 * Keep the section ids stable; other pages may link to #install etc.
 *
 * The order follows a first visit: what it is, which agents it works with, how a route is made
 * and read, how to install, then where to read more. The agents and docs sections trade places
 * without breaking the alternating bands, since both are tinted (`landing-section--alt`).
 */
import LandingAgents from './LandingAgents.vue'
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
    <LandingAgents />
    <LandingWorkflow />
    <LandingRouteDemo />
    <LandingInstall />
    <LandingDocsMap />
    <LandingCommunity />
  </div>
</template>
