<script setup lang="ts">
import { withBase } from 'vitepress'
import arrowIcon from '../../../../public/brand/icons/arrow-right.svg?raw'

// Shortcuts into the full documentation index and sidebar, as four columns of one framed panel.
const groups = [
  { title: 'Start', summary: 'Install and set up.', pages: [
    ['getting-started', 'Getting started'],
    ['skill-workflow', 'Skill workflow'],
  ] },
  { title: 'Use', summary: 'Commands and settings.', pages: [
    ['commands', 'Commands'],
    ['configuration', 'Configuration'],
  ] },
  { title: 'Understand', summary: 'How routing works.', pages: [
    ['how-it-works', 'How it works'],
    ['tiers-and-routing', 'Tiers and routing'],
  ] },
  { title: 'Get help', summary: 'Fixes and limitations.', pages: [
    ['troubleshooting', 'Troubleshooting'],
    ['roadmap', 'Roadmap and limitations'],
  ] },
]
</script>

<template>
  <section id="docs" class="landing-section landing-section--alt" aria-labelledby="docs-title">
    <div class="oc-container">
      <SectionHeading id="docs-title" title="Explore the docs" />
      <nav class="chart-index" aria-label="Documentation by task">
        <section v-for="group in groups" :key="group.title" class="chart-index__group" :aria-labelledby="`docs-${group.title.toLowerCase().replace(/\s+/g, '-')}`">
          <header class="chart-index__heading">
            <h3 :id="`docs-${group.title.toLowerCase().replace(/\s+/g, '-')}`">{{ group.title }}</h3>
            <p>{{ group.summary }}</p>
          </header>
          <ul>
            <li v-for="[path, title] in group.pages" :key="path">
              <a class="chart-index__link" :href="withBase(`/${path}.html`)">
                <span class="chart-index__title">{{ title }}</span>
                <span class="chart-index__arrow" aria-hidden="true" v-html="arrowIcon" />
              </a>
            </li>
          </ul>
        </section>
      </nav>
      <div class="docs__more">
        <CompassButton href="/guide" variant="secondary" arrow>All documentation</CompassButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* One ink-framed panel, like the agent list: each group is a column in it, ruled off from the next. */
.chart-index {
  display: grid;
  overflow: hidden;
  border: var(--oc-border-strong) solid var(--oc-color-line);
  background: var(--oc-color-surface);
}

/* Every group draws a rule on its right and under it; the frame hides the ones on the outer edge. */
.chart-index__group {
  display: grid;
  align-content: start;
  gap: var(--oc-space-4);
  margin: 0 -1px -1px 0;
  padding: var(--oc-space-5);
  border-right: var(--oc-border-hair) solid var(--oc-color-rule);
  border-bottom: var(--oc-border-hair) solid var(--oc-color-rule);
}

.chart-index__heading { display: grid; justify-items: start; gap: var(--oc-space-3); }

/* The group's name as a caption box, in the fixed colours of every caption box. */
.chart-index h3 {
  margin: 0;
  padding: 0.4em 0.7em 0.35em;
  border: var(--oc-border-strong) solid var(--oc-ink);
  border-radius: var(--oc-radius-sm);
  background: var(--oc-caption);
  color: var(--oc-ink);
  font-family: var(--oc-font-caption);
  font-size: var(--oc-text-sm);
  font-weight: 700;
  line-height: var(--oc-leading-snug);
  letter-spacing: var(--oc-tracking-caption);
  text-transform: uppercase;
}

.chart-index__heading p { margin: 0; color: var(--oc-color-text-muted); }
.chart-index ul { margin: 0; padding: 0; list-style: none; min-width: 0; }
.chart-index li { border-top: var(--oc-border-hair) solid var(--oc-color-rule); }

/* A whole row is the link: the page name, and an arrow at the far end that steps forward on hover. */
.chart-index__link {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--oc-space-3);
  min-height: 48px;
  padding-block: var(--oc-space-2);
  color: var(--oc-color-link);
  font-weight: 700;
  text-decoration: none;
}

.chart-index__title { text-decoration: underline; text-underline-offset: 3px; }
.chart-index__arrow { display: inline-flex; flex: none; transition: transform var(--oc-duration-fast) var(--oc-ease-out); }
.chart-index__link:hover { color: var(--oc-color-link-hover); }
.chart-index__link:hover .chart-index__arrow { transform: translateX(4px); }

.docs__more { margin-top: var(--oc-space-5); }

@media (min-width: 640px) {
  .chart-index { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}

@media (min-width: 1024px) {
  .chart-index { grid-template-columns: repeat(4, minmax(0, 1fr)); }
}

@media (prefers-reduced-motion: reduce) {
  .chart-index__link:hover .chart-index__arrow { transform: none; }
}
</style>
