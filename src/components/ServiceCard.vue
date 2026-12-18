<script setup lang="ts">
import { computed } from 'vue';
import type { ServiceSnapshot } from '../../server/types.ts';
import { t } from '../i18n/index.ts';

const props = defineProps<{
  service: ServiceSnapshot;
  busy?: boolean;
  opening?: boolean;
}>();

const emit = defineEmits<{
  start: [];
  stop: [];
  restart: [];
  open: [url: string];
  startAndOpen: [];
  logs: [];
}>();

const effectiveUrl = computed(() => {
  const raw = props.service.status.detectedUrl || props.service.url;
  if (!raw) return undefined;
  const host = window.location.hostname;
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') return raw;
  try {
    const parsed = new URL(raw);
    if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
      parsed.hostname = host;
      return parsed.toString();
    }
  } catch {
    // keep raw
  }
  return raw;
});
const isUp = computed(
  () => props.service.status.state === 'running' || props.service.status.state === 'external',
);
const isManaged = computed(() => props.service.status.managed);
const canControl = computed(
  () => isManaged.value || props.service.status.state === 'external',
);
const canStop = computed(
  () => isManaged.value || (props.service.status.state === 'external' && Boolean(props.service.status.pid)),
);
const statusLabel = computed(() => t.status[props.service.status.state]);
</script>

<template>
  <article class="card">
    <div class="spread">
      <div class="grow">
        <div class="row">
          <h3>{{ service.name }}</h3>
          <span class="pill" :class="service.status.state">
            <span class="dot" :class="service.status.state" />
            {{ statusLabel }}
          </span>
        </div>
        <p class="small muted" style="margin-top: 4px">{{ service.description }}</p>
      </div>
    </div>

    <div class="stack" style="gap: 6px">
      <div class="row small">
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

      <p v-if="service.status.state === 'external'" class="small faint">
        {{ t.apps.externalNote }}
      </p>
    </div>

    <div class="row" style="margin-top: auto; padding-top: 4px">
      <button
        v-if="effectiveUrl && isUp"
        class="primary sm"
        type="button"
        @click="emit('open', effectiveUrl)"
      >
        {{ t.apps.open }}
      </button>
      <button
        v-else-if="effectiveUrl && !isManaged"
        class="primary sm"
        type="button"
        :disabled="busy || opening"
        @click="emit('startAndOpen')"
      >
        {{ opening ? t.apps.opening : t.apps.startAndOpen }}
      </button>

      <button
        v-if="!canControl"
        class="ok sm"
        type="button"
        :disabled="busy || opening"
        @click="emit('start')"
      >
        {{ t.apps.start }}
      </button>

      <button
        v-if="canControl"
        class="sm"
        type="button"
        :disabled="busy"
        @click="emit('restart')"
      >
        {{ t.apps.restart }}
      </button>

      <button
        v-if="canStop"
        class="danger sm"
        type="button"
        :disabled="busy"
        @click="emit('stop')"
      >
        {{ t.apps.stop }}
      </button>

      <button class="ghost sm" type="button" style="margin-left: auto" @click="emit('logs')">
        {{ t.apps.logs }}
      </button>
    </div>
  </article>
</template>
