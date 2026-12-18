<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type { ScriptCategory, ScriptInfo } from '../../server/types.ts';
import { t } from '../i18n/index.ts';

const props = defineProps<{
  scripts: ScriptInfo[];
}>();

const emit = defineEmits<{
  run: [scriptName: string, args: string];
  stop: [scriptName: string];
  logs: [logKey: string, title: string];
}>();

const search = ref('');
const onlyRunnable = ref(false);
const category = ref<'all' | ScriptCategory>('all');
const argsByScript = reactive<Record<string, string>>({});

const categories: ('all' | ScriptCategory)[] = [
  'all',
  'app',
  'quality',
  'perf',
  'assets',
  'data',
  'release',
  'other',
];

const filtered = computed(() => {
  const q = search.value.trim().toLowerCase();
  return props.scripts.filter((s) => {
    if (onlyRunnable.value && !s.runnable) return false;
    if (category.value !== 'all' && s.category !== category.value) return false;
    if (!q) return true;
    return (
      s.name.toLowerCase().includes(q) ||
      s.command.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q)
    );
  });
});

function formatDuration(startedAt?: number, finishedAt?: number): string {
  if (!startedAt) return '0s';
  const end = finishedAt ?? Date.now();
  const sec = Math.max(0, (end - startedAt) / 1000);
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}
</script>

<template>
  <section class="stack">
    <div class="page-head" style="margin-bottom: 4px">
      <div>
        <h1>{{ t.commands.title }}</h1>
        <p class="lede">{{ t.commands.lede }}</p>
      </div>
    </div>

    <div class="row">
      <input
        v-model="search"
        type="search"
        class="grow"
        style="max-width: 340px"
        :placeholder="t.commands.searchPlaceholder"
      />
      <div class="seg">
        <button type="button" :class="{ on: !onlyRunnable }" @click="onlyRunnable = false">
          {{ t.commands.filterAll }}
        </button>
        <button type="button" :class="{ on: onlyRunnable }" @click="onlyRunnable = true">
          {{ t.commands.filterRunnable }}
        </button>
      </div>
      <select v-model="category">
        <option v-for="cat in categories" :key="cat" :value="cat">
          {{ t.commands.categories[cat] }}
        </option>
      </select>
    </div>

    <div v-if="!filtered.length" class="card">
      <p class="muted">{{ t.commands.empty }}</p>
    </div>

    <div v-else class="cmd-list">
      <div
        v-for="script in filtered"
        :key="script.name"
        class="cmd-row"
        :class="{ 'disabled-row': !script.runnable }"
      >
        <div class="grow stack" style="gap: 5px">
          <div class="row">
            <strong class="mono">{{ script.name }}</strong>
            <span class="pill" :title="t.tips.cmdCategory">{{ t.commands.categories[script.category] }}</span>

            <span
              v-if="!script.runnable"
              class="pill"
              :title="script.reason ? t.commands.reasons[script.reason] : t.tips.cmdCliOnly"
            >
              {{ t.commands.cliOnly }}
            </span>

            <span v-if="script.runState?.status === 'running'" class="pill starting">
              <span class="dot starting" />
              {{ t.commands.running }}
            </span>
            <span v-else-if="script.runState?.status === 'passed'" class="pill running">
              {{ t.commands.passed(formatDuration(script.runState.startedAt, script.runState.finishedAt)) }}
            </span>
            <span v-else-if="script.runState?.status === 'failed'" class="pill failed">
              {{
                t.commands.failed(
                  script.runState.exitCode ?? null,
                  formatDuration(script.runState.startedAt, script.runState.finishedAt),
                )
              }}
            </span>
            <span v-else-if="script.runState?.status === 'stopped'" class="pill">
              {{ t.commands.stopped }}
            </span>
          </div>

          <p class="small">{{ script.description }}</p>
          <div class="row small">
            <code class="cmd-code">{{ script.command }}</code>
            <span v-if="!script.runnable && script.reason" class="faint">
              · {{ t.commands.reasons[script.reason] }}
            </span>
          </div>
        </div>

        <div class="row">
          <input
            v-if="script.runnable && script.supportsArgs"
            v-model="argsByScript[script.name]"
            type="text"
            style="width: 190px; min-height: 28px; font-size: 12.5px"
            :placeholder="t.commands.argsPlaceholder"
            :disabled="script.runState?.status === 'running'"
          />

          <button
            v-if="script.runnable && script.runState?.status !== 'running'"
            class="primary sm"
            type="button"
            :title="t.tips.cmdRun"
            @click="emit('run', script.name, argsByScript[script.name] ?? '')"
          >
            {{ t.commands.run }}
          </button>

          <button
            v-if="script.runState?.status === 'running'"
            class="danger sm"
            type="button"
            :title="t.tips.cmdStop"
            @click="emit('stop', script.name)"
          >
            {{ t.commands.stop }}
          </button>

          <button
            v-if="script.runState && script.runState.status !== 'idle'"
            class="ghost sm"
            type="button"
            :title="t.tips.cmdOutput"
            @click="emit('logs', script.runState.logKey, script.name)"
          >
            {{ t.commands.output }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
