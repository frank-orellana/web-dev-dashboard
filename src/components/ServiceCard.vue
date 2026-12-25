<script setup lang="ts">
import { computed } from 'vue';
import type { ServiceSnapshot } from '../../server/types.ts';
import { t } from '../i18n/index.ts';
import { isLocalPage, resolveClientUrl } from '../links.ts';
import { clearValues, commandPreview, composeArgs, EXTRA, paramValues } from '../params.ts';
import { linkChoice } from '../preferences.ts';
import CopyButton from './CopyButton.vue';
import ParamFields from './ParamFields.vue';
import type { ToolLinks } from '../preferences.ts';

const props = defineProps<{
  service: ServiceSnapshot;
  busy?: boolean;
  opening?: boolean;
  /** The dashboard's network addresses, when network access is on. */
  lanUrls?: string[];
}>();

const emit = defineEmits<{
  start: [args?: string];
  stop: [];
  restart: [args?: string];
  open: [url: string];
  startAndOpen: [args?: string];
  logs: [];
}>();

const effectiveUrl = computed(() => {
  if (props.service.status.awaitingUrl) return undefined;
  const raw = props.service.status.detectedUrl || props.service.url;
  if (!raw) return undefined;
  return resolveClientUrl(raw, window.location.hostname, linkChoice.localhost(props.service.id));
});
// Where links point only differs on a page opened at this PC's network address.
const remotePage = !isLocalPage(window.location.hostname);
const setLinks = (event: Event) => {
  linkChoice.setTool(props.service.id, (event.target as HTMLSelectElement).value as ToolLinks);
};
const values = computed(() => paramValues(`svc:${props.service.id}`));
const extra = computed(() => (typeof values.value[EXTRA] === 'string' ? (values.value[EXTRA] as string) : ''));
const pickedArgs = computed(() => composeArgs(props.service.params, values.value, extra.value));
const setExtra = (event: Event) => {
  const chosen = values.value;
  chosen[EXTRA] = (event.target as HTMLInputElement).value;
};
const reset = () => clearValues(`svc:${props.service.id}`);
// On the PC itself the links say localhost, so the addresses for other devices are listed too.
const otherAddresses = computed(() => {
  const url = effectiveUrl.value;
  if (!url || remotePage) return [];
  const all = (props.lanUrls ?? []).map((lan) => resolveClientUrl(url, new URL(lan).hostname));
  return all.filter((address) => address !== url);
});
const isUp = computed(
  () =>
    props.service.status.state === 'running' ||
    props.service.status.state === 'external' ||
    props.service.status.state === 'otherEnv' ||
    props.service.status.state === 'self',
);
// The dashboard itself is not started or stopped from its own page: it has Open and nothing else.
const isSelf = computed(() => props.service.status.state === 'self');
// Colors of the pill and dot: the dashboard's own state is shown as a running service.
const tone = computed(() => (isSelf.value ? 'running' : props.service.status.state));
const isManaged = computed(() => props.service.status.managed);
const isExternalLike = computed(
  () => props.service.status.state === 'external' || props.service.status.state === 'otherEnv',
);
const inOtherEnv = computed(() => props.service.status.state === 'otherEnv');
const canControl = computed(() => isManaged.value || isExternalLike.value);
const canStop = computed(
  () => isManaged.value || (isExternalLike.value && Boolean(props.service.status.pid)),
);
const statusLabel = computed(() => t.status[props.service.status.state]);
const statusTip = computed(() => t.statusTips[props.service.status.state]);
const otherEnvTarget = computed(
  () => props.service.status.externalEnvName || props.service.status.externalPath || '',
);
</script>

<template>
  <article class="card">
    <div class="spread">
      <div class="grow">
        <div class="row">
          <h3>{{ service.name }}</h3>
          <span class="pill" :class="tone" :title="statusTip">
            <span class="dot" :class="tone" />
            {{ statusLabel }}
          </span>
        </div>
        <p class="small muted" style="margin-top: 4px">{{ service.description }}</p>
      </div>
    </div>

    <div class="stack" style="gap: 6px">
      <div v-if="service.command" class="row small">
        <code class="cmd-code">{{ service.command }}</code>
      </div>

      <div class="row small muted">
        <a
          v-if="effectiveUrl && isUp"
          :href="effectiveUrl"
          target="_blank"
          rel="noopener noreferrer"
          class="mono"
        >
          {{ effectiveUrl }}
        </a>
        <span v-else-if="effectiveUrl" class="mono faint">{{ effectiveUrl }}</span>
        <CopyButton v-if="effectiveUrl" :value="effectiveUrl" />

        <span v-if="service.status.health?.ok && service.status.health.statusCode">
          · {{ t.apps.http(service.status.health.statusCode, service.status.health.latencyMs ?? 0) }}
        </span>
        <span v-else-if="service.status.managed && service.status.health?.error" class="faint">
          · {{ t.apps.probeError(service.status.health.error) }}
        </span>
        <span v-if="service.status.pid" class="faint">
          · {{ t.apps.pid(service.status.pid) }}
        </span>
        <span
          v-else-if="service.status.lastExitCode !== undefined && service.status.lastExitCode !== null"
          class="faint"
        >
          · {{ t.apps.exitCode(service.status.lastExitCode) }}
        </span>
      </div>

      <p v-if="service.status.awaitingUrl" class="small faint">{{ t.apps.awaitingUrl }}</p>

      <p v-if="service.status.state === 'external'" class="small faint">
        {{ t.apps.externalNote }}
      </p>
      <p v-else-if="service.status.state === 'otherEnv'" class="small" style="color: var(--other)">
        {{ t.apps.otherEnvNote(otherEnvTarget || '?') }}
      </p>

      <details v-if="otherAddresses.length" class="small">
        <summary class="muted">{{ t.apps.otherAddresses }}</summary>
        <div v-for="address in otherAddresses" :key="address" class="row">
          <a :href="address" target="_blank" rel="noopener noreferrer" class="mono">{{ address }}</a>
          <CopyButton :value="address" />
        </div>
      </details>

      <details v-if="!isSelf" class="small">
        <summary class="muted">{{ t.apps.options }}</summary>
        <ParamFields v-if="service.params?.length" :params="service.params" :values="values" />
        <label class="field" style="margin-top: 6px">
          {{ t.apps.extraArgs }}
          <input type="text" :value="extra" :placeholder="t.commands.argsPlaceholder" @input="setExtra" />
        </label>
        <p class="faint">{{ t.apps.willRun }} <code class="cmd-code">{{ commandPreview(service.command, pickedArgs) }}</code></p>
        <button v-if="pickedArgs" class="sm ghost" type="button" @click="reset">{{ t.apps.resetOptions }}</button>
      </details>
      <p v-if="pickedArgs && !isSelf" class="small">
        {{ t.apps.willRun }} <code class="cmd-code">{{ commandPreview(service.command, pickedArgs) }}</code>
      </p>
      <p v-if="service.status.args" class="small faint">{{ t.apps.startedWith }} <code class="cmd-code">{{ service.status.args }}</code></p>

      <details v-if="remotePage && !isSelf && service.url" class="small">
        <summary class="muted">{{ t.apps.advanced }}</summary>
        <label class="field" style="margin-top: 6px">
          {{ t.apps.linksLabel }}
          <select :value="linkChoice.tool(service.id)" @change="setLinks">
            <option value="">{{ t.apps.linksDefault(linkChoice.all()) }}</option>
            <option value="address">{{ t.apps.linksAddress }}</option>
            <option value="localhost">localhost</option>
          </select>
        </label>
      </details>
    </div>

    <div class="row" style="margin-top: auto; padding-top: 4px">
      <button
        v-if="effectiveUrl && isUp"
        class="primary sm"
        type="button"
        :title="t.tips.openApp"
        @click="emit('open', effectiveUrl)"
      >
        {{ t.apps.open }}
      </button>
      <button
        v-else-if="effectiveUrl && !isManaged"
        class="primary sm"
        type="button"
        :title="t.tips.startAndOpen"
        :disabled="busy || opening"
        @click="emit('startAndOpen', pickedArgs)"
      >
        {{ opening ? t.apps.opening : t.apps.startAndOpen }}
      </button>

      <button
        v-if="(!canControl && !isSelf) || inOtherEnv"
        class="ok sm"
        type="button"
        :title="inOtherEnv ? t.tips.startAlongside : t.tips.startService"
        :disabled="busy || opening"
        @click="emit('start', pickedArgs)"
      >
        {{ inOtherEnv ? t.apps.startAlongside : t.apps.start }}
      </button>

      <button
        v-if="canControl"
        class="sm"
        type="button"
        :title="inOtherEnv ? t.tips.takeOver : t.tips.restartService"
        :disabled="busy"
        @click="emit('restart', pickedArgs)"
      >
        {{ inOtherEnv ? t.apps.takeOver : t.apps.restart }}
      </button>

      <button
        v-if="canStop"
        class="danger sm"
        type="button"
        :title="t.tips.stopService"
        :disabled="busy"
        @click="emit('stop')"
      >
        {{ t.apps.stop }}
      </button>

      <button
        v-if="!isSelf"
        class="ghost sm"
        type="button"
        style="margin-left: auto"
        :title="t.tips.logsService"
        @click="emit('logs')"
      >
        {{ t.apps.logs }}
      </button>
    </div>
  </article>
</template>
