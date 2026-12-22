<script setup lang="ts">
import { ref } from 'vue';
import type { CustomServiceDef, EnvironmentSnapshot } from '../../server/types.ts';
import { t } from '../i18n/index.ts';

defineProps<{
  environments: EnvironmentSnapshot[];
  activeEnvId: string;
  /** Only the computer that runs the dashboard can add or remove folders. */
  canManage?: boolean;
}>();

const emit = defineEmits<{
  select: [envId: string];
  add: [payload: { name?: string; path: string; customServices?: CustomServiceDef[] }];
  update: [envId: string, patch: { name?: string; path?: string }, saved: () => void];
  remove: [envId: string];
}>();

const editingId = ref('');
const editName = ref('');
const editPath = ref('');

function startEdit(env: EnvironmentSnapshot) {
  editingId.value = env.id;
  editName.value = env.name;
  editPath.value = env.path;
}

function saveEdit(env: EnvironmentSnapshot) {
  const patch: { name?: string; path?: string } = {};
  if (editName.value.trim() !== env.name) patch.name = editName.value.trim();
  if (!env.builtIn && editPath.value.trim() !== env.path) patch.path = editPath.value.trim();
  const done = () => {
    editingId.value = '';
  };
  if (Object.keys(patch).length) emit('update', env.id, patch, done);
  else done();
}

const name = ref('');
const path = ref('');
const customCmd = ref('');
const customUrl = ref('');
const submitting = ref(false);

function runningCount(env: EnvironmentSnapshot): number {
  return env.services.filter(
    (s) => s.status.state === 'running' || s.status.state === 'external',
  ).length;
}

function submit() {
  if (!path.value.trim()) return;
  submitting.value = true;
  const customServices: CustomServiceDef[] = customCmd.value.trim()
    ? [
        {
          id: 'custom-1',
          name: name.value.trim() || 'App',
          command: customCmd.value.trim(),
          url: customUrl.value.trim() || undefined,
        },
      ]
    : [];

  emit('add', {
    name: name.value.trim() || undefined,
    path: path.value.trim(),
    customServices: customServices.length ? customServices : undefined,
  });

  name.value = '';
  path.value = '';
  customCmd.value = '';
  customUrl.value = '';
  submitting.value = false;
}

function confirmRemove(env: EnvironmentSnapshot) {
  if (window.confirm(t.environments.confirmRemove(env.name))) {
    emit('remove', env.id);
  }
}
</script>

<template>
  <section class="stack">
    <div class="page-head" style="margin-bottom: 4px">
      <div>
        <h1>{{ t.environments.title }}</h1>
        <p class="lede">{{ t.environments.lede }}</p>
      </div>
    </div>

    <div class="grid">
      <article
        v-for="env in environments"
        :key="env.id"
        class="card"
        :class="{ 'active-env': env.id === activeEnvId }"
      >
        <div class="spread">
          <div class="row">
            <h3>{{ env.name }}</h3>
            <span v-if="env.builtIn" class="pill accent" :title="t.tips.envPrimary">
              {{ t.environments.primaryBadge }}
            </span>
            <span v-if="!env.exists" class="pill unhealthy" :title="t.tips.envMissing">
              {{ t.environments.missingBadge }}
            </span>
          </div>
          <span
            v-if="env.git"
            class="pill mono"
            :title="env.git.dirty ? t.tips.gitDirty : t.tips.gitBranch"
          >
            {{ env.git.branch }}
            <span v-if="env.git.dirty" style="color: var(--warn)">· {{ t.environments.dirtyBadge }}</span>
          </span>
        </div>

        <code class="cmd-code small">{{ env.path }}</code>

        <form v-if="canManage && editingId === env.id" class="stack" @submit.prevent="saveEdit(env)">
          <label class="field">
            {{ t.environments.editNameLabel }}
            <input v-model="editName" type="text" />
          </label>
          <label v-if="!env.builtIn" class="field">
            {{ t.environments.pathLabel }}
            <input v-model="editPath" type="text" required />
          </label>
          <div class="row">
            <button class="primary sm" type="submit">{{ t.environments.save }}</button>
            <button class="sm ghost" type="button" @click="editingId = ''">{{ t.environments.cancel }}</button>
          </div>
        </form>

        <div class="row small muted">
          <span
            class="pill"
            :class="{ running: runningCount(env) > 0 }"
            :title="t.tips.envServicesSummary"
          >
            {{ t.environments.servicesSummary(runningCount(env), env.services.length) }}
          </span>
          <span class="pill" :title="t.tips.envScriptsCount">
            {{ t.environments.scriptsCount(env.scripts.length) }}
          </span>
          <span class="pill mono" :title="t.tips.envPackageManager">{{ env.packageManager }}</span>
        </div>

        <div class="row" style="margin-top: auto; padding-top: 4px">
          <button
            class="sm"
            :class="env.id === activeEnvId ? 'ok' : 'primary'"
            type="button"
            :title="t.tips.envSwitch"
            @click="emit('select', env.id)"
          >
            {{ env.id === activeEnvId ? t.environments.active : t.environments.switchTo }}
          </button>

          <button
            v-if="canManage && editingId !== env.id"
            class="sm"
            type="button"
            style="margin-left: auto"
            @click="startEdit(env)"
          >
            {{ t.environments.edit }}
          </button>

          <button
            v-if="canManage && !env.builtIn"
            class="danger sm"
            type="button"
            :title="t.tips.envRemove"
            @click="confirmRemove(env)"
          >
            {{ t.environments.remove }}
          </button>
        </div>
      </article>
    </div>

    <p v-if="!canManage" class="small muted" style="margin-top: 10px">{{ t.environments.hostOnly }}</p>

    <form v-else class="card" style="margin-top: 10px" @submit.prevent="submit">
      <h2>{{ t.environments.addTitle }}</h2>
      <div class="form-grid">
        <label class="field">
          {{ t.environments.pathLabel }}
          <input
            v-model="path"
            type="text"
            required
            :placeholder="t.environments.pathPlaceholder"
          />
        </label>

        <label class="field">
          {{ t.environments.nameLabel }}
          <input v-model="name" type="text" :placeholder="t.environments.namePlaceholder" />
        </label>

        <label class="field">
          {{ t.environments.customCmdLabel }}
          <input
            v-model="customCmd"
            type="text"
            :placeholder="t.environments.customCmdPlaceholder"
          />
        </label>

        <label class="field">
          {{ t.environments.customUrlLabel }}
          <input
            v-model="customUrl"
            type="text"
            :placeholder="t.environments.customUrlPlaceholder"
          />
        </label>
      </div>

      <div class="row">
        <button class="primary" type="submit" :disabled="submitting || !path.trim()">
          {{ submitting ? t.environments.registering : t.environments.register }}
        </button>
      </div>
    </form>
  </section>
</template>
