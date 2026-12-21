<script setup lang="ts">
import { computed, reactive, ref } from 'vue';
import type { ScriptCategory, ScriptInfo } from '../../server/types.ts';
import { t } from '../i18n/index.ts';
import { collapsedCommands } from '../preferences.ts';
import UiIcon from './UiIcon.vue';

const props = defineProps<{
  scripts: ScriptInfo[];
  /** Favorite script names. */
  pinned: string[];
}>();

const emit = defineEmits<{
  run: [scriptName: string, args: string];
  stop: [scriptName: string];
  logs: [logKey: string];
  pin: [scriptName: string, pinned: boolean];
}>();

const search = ref('');
const onlyRunnable = ref(false);
const category = ref<'all' | ScriptCategory>('all');
const argsByScript = reactive<Record<string, string>>({});
const expanded = reactive<Record<string, boolean>>({});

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
    const paramMatch = (s.params ?? []).some(
      (p) => p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q),
    );
    return (
      s.name.toLowerCase().includes(q) ||
      s.command.toLowerCase().includes(q) ||
      s.description.toLowerCase().includes(q) ||
      (s.details ?? '').toLowerCase().includes(q) ||
      paramMatch
    );
  });
});

const isPinned = (name: string) => props.pinned.includes(name);
/** Favorites first, then the rest, each in the order of package.json. Titled only when there are favorites. */
const sections = computed(() => {
  const favorites = filtered.value.filter((s) => isPinned(s.name));
  const others = filtered.value.filter((s) => !isPinned(s.name));
  const titled = props.scripts.some((s) => isPinned(s.name));
  return [
    { id: 'favorites', title: t.commands.favorites, scripts: favorites },
    { id: 'others', title: titled ? t.commands.others : '', scripts: others },
  ].filter((section) => section.scripts.length);
});
const shown = computed(() => sections.value.flatMap((section) => section.scripts));
const allCollapsed = computed(() => shown.value.every((s) => collapsedCommands.has(s.name)));

function toggleAll() {
  collapsedCommands.setAll(shown.value.map((s) => s.name), !allCollapsed.value);
}

function formatDuration(startedAt?: number, finishedAt?: number): string {
  if (!startedAt) return '0s';
  const end = finishedAt ?? Date.now();
  const sec = Math.max(0, (end - startedAt) / 1000);
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}

function skipReasonText(script: ScriptInfo): string | undefined {
  if (script.reasonText) return script.reasonText;
  if (script.reason) return t.commands.reasons[script.reason];
  return undefined;
}

function applyExample(scriptName: string, example: string) {
  argsByScript[scriptName] = example;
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
        class="grow cmd-search"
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
      <button v-if="shown.length" type="button" class="sm" @click="toggleAll">
        {{ allCollapsed ? t.commands.expandAll : t.commands.collapseAll }}
      </button>
    </div>

    <div v-if="!filtered.length" class="card">
      <p class="muted">{{ t.commands.empty }}</p>
    </div>

    <section v-for="section in sections" v-else :key="section.id" class="section-block">
      <h4 v-if="section.title" class="section-title">{{ section.title }}</h4>
      <div class="cmd-list">
      <div
        v-for="script in section.scripts"
        :key="script.name"
        class="cmd-row"
        :class="{ 'disabled-row': !script.runnable }"
      >
        <div class="cmd-info stack" style="gap: 5px">
          <div class="row">
            <button
              type="button"
              class="ghost icon-btn"
              :aria-expanded="!collapsedCommands.has(script.name)"
              :aria-label="t.commands.toggleDetails(script.name)"
              :title="t.commands.toggleDetails(script.name)"
              @click="collapsedCommands.toggle(script.name)"
            >
              <UiIcon :name="collapsedCommands.has(script.name) ? 'chevronRight' : 'chevronDown'" />
            </button>
            <strong class="mono cmd-name">{{ script.name }}</strong>
            <button
              type="button"
              class="ghost icon-btn pin"
              :class="{ on: isPinned(script.name) }"
              :aria-pressed="isPinned(script.name)"
              :aria-label="t.commands.pin(script.name)"
              :title="t.commands.pin(script.name)"
              @click="emit('pin', script.name, !isPinned(script.name))"
            >
              <UiIcon name="star" :filled="isPinned(script.name)" />
            </button>
            <span class="pill" :title="t.tips.cmdCategory">
              {{ t.commands.categories[script.category] }}
            </span>
            <span v-if="script.tool" class="pill mono" :title="t.tips.cmdTool">{{ script.tool }}</span>

            <span
              v-if="!script.runnable"
              class="pill"
              :title="skipReasonText(script) || t.tips.cmdCliOnly"
            >
              {{ t.commands.cliOnly }}
            </span>

            <button
              v-if="script.params?.length"
              type="button"
              class="sm ghost"
              :title="t.tips.cmdParams"
              @click="expanded[script.name] = !expanded[script.name]"
            >
              {{ t.commands.paramsToggle(script.params.length) }}
              {{ expanded[script.name] ? '▴' : '▾' }}
            </button>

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

          <p v-if="!collapsedCommands.has(script.name)" class="small">{{ script.description }}</p>
          <p v-if="script.details && !collapsedCommands.has(script.name)" class="small muted">{{ script.details }}</p>
          <div v-if="!collapsedCommands.has(script.name)" class="row small">
            <code class="cmd-code">{{ script.command }}</code>
            <span v-if="!script.runnable && skipReasonText(script)" class="faint">
              · {{ skipReasonText(script) }}
            </span>
          </div>
        </div>

        <div class="row cmd-actions">
          <input
            v-if="script.runnable && script.supportsArgs"
            v-model="argsByScript[script.name]"
            type="text"
            class="cmd-args"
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
            v-if="script.runState && (script.runnable || script.runState.status !== 'idle')"
            class="ghost sm"
            type="button"
            :title="t.tips.cmdOutput"
            @click="emit('logs', script.runState.logKey)"
          >
            {{ t.commands.output }}
          </button>
        </div>

        <div v-if="expanded[script.name] && script.params?.length" class="cmd-params">
          <h4>{{ t.commands.paramsTitle }}</h4>
          <div class="param-grid">
            <template v-for="param in script.params" :key="param.name">
              <code class="param-name">{{ param.name }}</code>
              <div>
                <span>{{ param.description }}</span>
                <span v-if="param.default" class="faint">
                  ({{ t.commands.paramDefault(param.default) }})
                </span>
                <button
                  v-if="script.runnable && param.example"
                  type="button"
                  class="example-chip ghost"
                  style="margin-left: 6px"
                  :title="t.tips.cmdExample"
                  @click="applyExample(script.name, param.example)"
                >
                  {{ param.example }}
                </button>
              </div>
            </template>
          </div>

          <div v-if="script.runnable && script.examples?.length" class="row" style="margin-top: 4px">
            <span class="small muted">{{ t.commands.examplesTitle }}:</span>
            <button
              v-for="(ex, idx) in script.examples"
              :key="idx"
              type="button"
              class="example-chip"
              :title="t.tips.cmdExample"
              @click="applyExample(script.name, ex)"
            >
              {{ ex || t.commands.defaultExample }}
            </button>
          </div>
        </div>
      </div>
      </div>
    </section>
  </section>
</template>
