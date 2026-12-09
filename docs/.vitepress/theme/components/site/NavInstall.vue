<script setup lang="ts">
/**
 * The one action in the navigation: a gold button to the three first steps on the home page. It is
 * there on every page, so the hero and the docs need no button of their own.
 *
 * From 768 px it sits in the top bar. Below that the bar has no room for it, so it leads the
 * menu behind the three lines instead (`screen`).
 */
import { withBase } from 'vitepress'

defineProps<{
  /** The copy inside the three-line menu: full width. */
  screen?: boolean
}>()

/**
 * The home page does not change when only the anchor does, so an open menu would stay over it.
 * Either copy can be followed with the menu open: between 768 px and 960 px the bar has both
 * this button and the three lines.
 */
function closeMenu() {
  document.querySelector<HTMLElement>('.VPNavBarHamburger.active')?.click()
}
</script>

<template>
  <a
    class="nav-install"
    :class="{ 'nav-install--screen': screen }"
    :href="withBase('/#install')"
    @click="closeMenu()"
  >Get started</a>
</template>

<style scoped>
.nav-install {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: center;
  flex: none;
  min-height: 34px;
  margin-left: var(--oc-space-3);
  padding: 0 0.9em;
  border: var(--oc-border-strong) solid var(--oc-ink);
  border-radius: var(--oc-radius-md);
  background-color: var(--oc-gold);
  color: var(--oc-ink);
  box-shadow: 2px 2px 0 var(--oc-color-shadow);
  font-family: var(--oc-font-text);
  font-size: var(--oc-text-sm);
  font-weight: 700;
  line-height: 1;
  text-decoration: none;
  white-space: nowrap;
  transition:
    background-color var(--oc-duration-fast) var(--oc-ease-out),
    box-shadow var(--oc-duration-fast) var(--oc-ease-out),
    transform var(--oc-duration-fast) var(--oc-ease-out);
}

.nav-install:hover {
  background-color: var(--oc-glow);
  box-shadow: 3px 3px 0 var(--oc-color-shadow);
  transform: translate(-1px, -1px);
}

.nav-install:active {
  box-shadow: 1px 1px 0 var(--oc-color-shadow);
  transform: translate(1px, 1px);
}

.nav-install--screen {
  display: flex;
  min-height: 48px;
  margin: var(--oc-space-5) 0 var(--oc-space-2);
  font-size: var(--oc-text-base);
}

/* One copy at a time: the menu's below 768 px, the bar's from there up. */
@media (max-width: 767.98px) {
  .nav-install:not(.nav-install--screen) {
    display: none;
  }
}

@media (min-width: 768px) {
  .nav-install--screen {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .nav-install,
  .nav-install:hover,
  .nav-install:active {
    transform: none;
  }
}
</style>
