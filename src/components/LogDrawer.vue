<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { LogEntry, RunSummary } from '../../server/types.ts';
import { dashboardApi } from '../api.ts';
import { t } from '../i18n/index.ts';
import { linkParts, resolveClientUrl } from '../links.ts';
import { linkChoice } from '../preferences.ts';

const props = defineProps<{
  title: string;
  logKey: string;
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

/** The earlier run on screen; empty for the live log. */
const runId = ref('');
const runs = ref<RunSummary[]>([]);
const runEntries = ref<LogEntry[]>([]);

async function loadRuns() {
  const key = props.logKey;
  try {
    const res = await dashboardApi.getRuns(key);
    if (key === props.logKey) runs.value = res.runs;
  } catch {
    // the live log still works
  }
}

watch(
  () => props.logKey,
  () => {
    runId.value = '';
    runs.value = [];
    void loadRuns();
  },
  { immediate: true },
);

watch(runId, async (id) => {
  runEntries.value = [];
  if (!id) return;
  try {
    const res = await dashboardApi.getRunLog(props.logKey, id);
    if (id === runId.value) runEntries.value = res.entries;
  } catch {
    if (id === runId.value) runId.value = '';
  }
});

const shown = computed(() => (runId.value ? runEntries.value : props.entries));

function runLabel(run: RunSummary): string {
  const when = new Date(run.startedAt).toLocaleString();
  return run.exitCode === null ? when : `${when} · ${t.logs.exit(run.exitCode)}`;
}

const filtered = computed(() => {
  const q = filter.value.trim().toLowerCase();
  if (!q) return shown.value;
  return shown.value.filter((e) => e.line.toLowerCase().includes(q));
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

const pageHost = window.location.hostname;
// A service's log follows that tool's choice. Its key is `svc:<environment>:<service id>`.
const keepLocalhost = computed(() => {
  const [kind, , ...id] = props.logKey.split(':');
  return linkChoice.localhost(kind === 'svc' ? id.join(':') : undefined);
});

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
      <select
        v-if="runs.length"
        v-model="runId"
        :aria-label="t.logs.runs"
        style="min-height: 28px; font-size: 12.5px"
        @focus="loadRuns"
      >
        <option value="">{{ t.logs.live }}</option>
        <option v-for="run in runs" :key="run.id" :value="run.id">{{ runLabel(run) }}</option>
      </select>
      <label class="row small muted" style="cursor: pointer">
        <input v-model="autoScroll" type="checkbox" style="min-height: 0" />
        {{ t.logs.autoScroll }}
      </label>
      <div class="row" style="margin-left: auto">
        <button class="sm" type="button" :title="t.tips.logCopy" @click="copyAll">
          {{ copied ? t.logs.copied : t.logs.copy }}
        </button>
        <button v-if="!runId" class="sm" type="button" :title="t.tips.logClear" @click="emit('clear')">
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
        <span class="log-text"><template v-for="(part, p) in linkParts(entry.line)" :key="p"><a
          v-if="part.url"
          :href="resolveClientUrl(part.url, pageHost, keepLocalhost)"
          target="_blank"
          rel="noopener noreferrer"
        >{{ part.text }}</a><template v-else>{{ part.text }}</template></template></span>
      </div>
    </div>
  </aside>
</template>
