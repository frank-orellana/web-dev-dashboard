<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { LogEntry } from '../../server/types.ts';
import { t } from '../i18n/index.ts';

const props = defineProps<{
  title: string;
  entries: LogEntry[];
}>();

const emit = defineEmits<{
  clear: [];
  close: [];
}>();

const filter = ref('');
const autoScroll = ref(true);
const copied = ref(false);
const bodyEl = ref<HTMLElement | null>(null);

const filtered = computed(() => {
  const q = filter.value.trim().toLowerCase();
  if (!q) return props.entries;
  return props.entries.filter((e) => e.line.toLowerCase().includes(q));
});

watch(
  () => props.entries.length,
  async () => {
    if (!autoScroll.value) return;
    await nextTick();
    if (bodyEl.value) {
      bodyEl.value.scrollTop = bodyEl.value.scrollHeight;
    }
  },
);

function formatTs(ts: number): string {
  return new Date(ts).toTimeString().slice(0, 8);
}

async function copyAll() {
  const text = filtered.value.map((e) => `[${formatTs(e.ts)}] ${e.line}`).join('\n');
  try {
    await navigator.clipboard.writeText(text);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1500);
  } catch {
    // clipboard unavailable
  }
}
</script>

<template>
  <aside class="log-drawer">
    <div class="log-head">
      <strong class="small">{{ t.logs.title }}: {{ title }}</strong>
      <input
        v-model="filter"
        type="search"
        style="min-height: 28px; font-size: 12.5px; width: 220px"
        :placeholder="t.logs.filterPlaceholder"
      />
      <label class="row small muted" style="cursor: pointer">
        <input v-model="autoScroll" type="checkbox" style="min-height: 0" />
        {{ t.logs.autoScroll }}
      </label>
      <div class="row" style="margin-left: auto">
        <button class="sm" type="button" :title="t.tips.logCopy" @click="copyAll">
          {{ copied ? t.logs.copied : t.logs.copy }}
        </button>
        <button class="sm" type="button" :title="t.tips.logClear" @click="emit('clear')">
          {{ t.logs.clear }}
        </button>
        <button class="sm ghost" type="button" :title="t.tips.logClose" @click="emit('close')">
          {{ t.logs.close }}
        </button>
      </div>
    </div>

    <div ref="bodyEl" class="log-body">
      <p v-if="!filtered.length" class="faint">{{ t.logs.empty }}</p>
      <div v-for="(entry, i) in filtered" :key="i" class="log-line" :class="entry.stream">
        <span class="log-ts">{{ formatTs(entry.ts) }}</span>
        <span class="log-text">{{ entry.line }}</span>
      </div>
    </div>
  </aside>
</template>
