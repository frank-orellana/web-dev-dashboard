<script setup lang="ts">
/** The few icons the page uses, as outlines in the text color. The button around one carries its name. */
const paths = {
  pulse: 'M3 12h4l3-8 4 16 3-8h4',
  restart: 'M20 12a8 8 0 1 1-2.34-5.66M20 3v5h-5',
  power: 'M12 3v9M7 6.5a8 8 0 1 0 10 0',
  logout: 'M15 4h4a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-4M10 17l-5-5 5-5M5 12h11',
  star: 'M12 3l2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-3-5.6 3 1.1-6.2L3 9.6l6.2-.9z',
  chevronDown: 'M6 9l6 6 6-6',
  chevronRight: 'M9 6l6 6-6 6',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  check: 'M5 13l4 4L19 7',
};

defineProps<{ name: keyof typeof paths; filled?: boolean }>();
</script>

<template>
  <svg class="icon" viewBox="0 0 24 24" aria-hidden="true" :fill="filled ? 'currentColor' : 'none'">
    <path :d="paths[name]" />
  </svg>
</template>
