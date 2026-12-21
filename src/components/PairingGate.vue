<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { ApiError, dashboardApi } from '../api.ts';
import { t } from '../i18n/index.ts';

const props = defineProps<{
  initialToken?: string;
  /** Why the page came back here: access was revoked, or the person logged out. */
  notice?: string;
}>();

const unencrypted = window.location.protocol === 'http:';

const emit = defineEmits<{
  paired: [];
}>();

const name = ref('');
const code = ref('');
const submitting = ref(false);
const error = ref('');

async function redeem(payload: { code?: string; token?: string; name?: string }) {
  submitting.value = true;
  error.value = '';
  try {
    await dashboardApi.pairDevice(payload);
    emit('paired');
  } catch (err) {
    error.value =
      err instanceof ApiError && err.code === 'too_many_attempts'
        ? t.pairing.pausedAfterWrongCodes(Math.ceil((err.retryAfter ?? 600) / 60))
        : err instanceof Error
          ? err.message
          : String(err);
  } finally {
    submitting.value = false;
  }
}

function submit() {
  if (!code.value.trim()) return;
  void redeem({ code: code.value.trim(), name: name.value.trim() || undefined });
}

onMounted(() => {
  if (props.initialToken) {
    void redeem({ token: props.initialToken });
  }
});
</script>

<template>
  <main class="gate-wrap">
    <form class="card gate-card" @submit.prevent="submit">
      <div class="brand" style="margin-bottom: 4px">
        <span class="logo">&gt;_</span>
        <span>{{ t.brand }}</span>
      </div>
      <h1>{{ t.pairing.title }}</h1>
      <p class="small muted">{{ t.pairing.lede }}</p>

      <div v-if="notice && !error && !submitting" class="banner bad" style="margin-bottom: 0">{{ notice }}</div>
      <div v-if="unencrypted" class="banner warn">{{ t.pairing.httpWarning }}</div>
      <div v-if="error" class="banner bad" style="margin-bottom: 0">{{ error }}</div>
      <div v-if="submitting && initialToken" class="banner ok" style="margin-bottom: 0">
        {{ t.pairing.autoPairing }}
      </div>

      <label class="field">
        {{ t.pairing.deviceName }}
        <input
          v-model="name"
          type="text"
          :placeholder="t.pairing.deviceNamePlaceholder"
          :disabled="submitting"
        />
      </label>

      <label class="field">
        {{ t.pairing.codeLabel }}
        <input
          v-model="code"
          type="text"
          inputmode="numeric"
          autocomplete="one-time-code"
          required
          :placeholder="t.pairing.codePlaceholder"
          :disabled="submitting"
        />
      </label>

      <button class="primary" type="submit" :disabled="submitting || !code.trim()">
        {{ submitting ? t.pairing.submitting : t.pairing.submit }}
      </button>
    </form>
  </main>
</template>
