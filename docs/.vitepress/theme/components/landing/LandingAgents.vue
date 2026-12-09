<script setup lang="ts">
/**
 * The agents OrcaCompass routes to, as one framed list. It closes the story section: the comic
 * ends with every worker on a route, and this says to which agents those routes lead. The
 * default slot sits between the list and its links, for the section's closing sentence.
 */
import { withBase } from 'vitepress'
import agentsIcon from '../../../../public/brand/icons/agents.svg?raw'

// Sources: docs/models-and-agents.md and src/placements/agents/<agent>.ts.
const crew = [
  { name: 'Claude Code', id: 'claude', status: 'Supported' },
  { name: 'Codex', id: 'codex', status: 'Supported' },
  { name: 'Cursor', id: 'cursor', status: 'Supported' },
  { name: 'Grok Build', id: 'grok', status: 'Supported' },
  { name: 'Antigravity', id: 'antigravity', status: 'Supported (Orca 1.4.288 or newer)' },
  { name: 'Muse', id: 'muse', status: 'Basic support' },
  { name: 'OpenCode', id: 'opencode', status: 'Last resort by default' },
]
</script>

<template>
  <div id="agents" class="agents" role="group" aria-labelledby="agents-title">
    <div class="manifest">
      <div class="manifest__masthead">
        <span class="manifest__symbol" aria-hidden="true" v-html="agentsIcon" />
        <h3 id="agents-title">Agent support</h3>
      </div>
      <ul class="manifest__list">
        <li v-for="agent in crew" :key="agent.id" class="manifest__entry">
          <h4>{{ agent.name }}</h4>
          <p class="manifest__status">{{ agent.status }}</p>
        </li>
      </ul>
    </div>
    <slot />
    <p class="agents__footer">
      See <a :href="withBase('/models-and-agents.html')">model discovery and usage windows</a>
      and <a :href="withBase('/orca-agents.html')">Orca agent support</a>.
    </p>
  </div>
</template>

<style scoped>
/* Clear of the sticky top bar when the page jumps to #agents. */
.agents { scroll-margin-top: calc(var(--vp-nav-height) + var(--oc-space-5)); }

.manifest { border: var(--oc-border-strong) solid var(--oc-color-line); background: var(--oc-color-surface); }
.manifest__masthead { display: flex; align-items: center; gap: var(--oc-space-3); padding: var(--oc-space-3) var(--oc-space-4); border-bottom: var(--oc-border-strong) solid var(--oc-color-line); background: var(--oc-color-bg-soft); }
.manifest__masthead h3 { margin: 0; line-height: var(--oc-leading-snug); font-family: var(--oc-font-caption); font-size: var(--oc-text-sm); font-weight: 700; text-transform: uppercase; }
.manifest__symbol { display: inline-flex; flex: none; color: var(--oc-color-text); }
.manifest__list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); list-style: none; margin: 0; padding: 0; }
.manifest__entry { display: flex; flex-direction: column; gap: var(--oc-space-1); padding: var(--oc-space-4); min-width: 0; border-bottom: var(--oc-border-hair) solid var(--oc-color-rule); }
.manifest__entry h4 { margin: 0; font-size: var(--oc-text-base); font-weight: 700; line-height: var(--oc-leading-snug); overflow-wrap: anywhere; }
.manifest__status { margin: 0; font-size: var(--oc-text-sm); line-height: var(--oc-leading-snug); color: var(--oc-color-text-muted); }
.agents__footer { margin: var(--oc-space-3) 0 0; color: var(--oc-color-text-muted); }
.agents__footer a { color: var(--oc-color-link); text-decoration: underline; text-underline-offset: 3px; }
.agents__footer a:hover { color: var(--oc-color-link-hover); }
@media (min-width: 768px) {
  .manifest__list { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .manifest__entry { padding: var(--oc-space-5); }
}
</style>
