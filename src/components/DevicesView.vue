<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import QRCode from 'qrcode';
import type { NetworkInfo, PairingChallenge, TrustedDeviceInfo } from '../../server/types.ts';
import { consoleApi } from '../api.ts';
import { t } from '../i18n/index.ts';

const emit = defineEmits<{
  notice: [kind: 'ok' | 'bad', message: string];
}>();

const devices = ref<TrustedDeviceInfo[]>([]);
const activeChallenge = ref<PairingChallenge | null>(null);
const network = ref<NetworkInfo | null>(null);
const label = ref('');
const generating = ref(false);
const copiedKey = ref('');
const selectedLan = ref('');
const qrSrc = ref('');

/** The LAN address the pairing link uses: the one picked for the QR code, else the first found. */
const pairBase = computed(() => {
  const urls = network.value?.lanUrls ?? [];
  if (!urls.length) return '';
  return urls.includes(selectedLan.value) ? selectedLan.value : urls[0];
});

const formattedCode = computed(() => {
  const c = activeChallenge.value?.code ?? '';
  return c.length === 6 ? `${c.slice(0, 3)} ${c.slice(3)}` : c;
});

// Opening this link on a phone pairs it: the console redeems the one-time token in the URL.
const directPairUrl = computed(() => {
  if (!activeChallenge.value || !pairBase.value) return '';
  return `${pairBase.value}/?pair=${encodeURIComponent(activeChallenge.value.token)}`;
});

watch(
  directPairUrl,
  async (url) => {
    let next = '';
    if (url) {
      try {
        next = await QRCode.toDataURL(url, { width: 200, margin: 1, errorCorrectionLevel: 'M' });
      } catch {
        next = '';
      }
    }
    // A newer link may have replaced this one while the code was being drawn.
    if (url === directPairUrl.value) qrSrc.value = next;
  },
  { immediate: true },
);

async function load() {
  try {
    const res = await consoleApi.getDevices();
    devices.value = res.devices;
    network.value = res.network;
    if (res.challenges.length) {
      activeChallenge.value = res.challenges[res.challenges.length - 1];
    }
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function generate() {
  generating.value = true;
  try {
    const res = await consoleApi.createPairingChallenge(label.value.trim() || undefined);
    activeChallenge.value = res.challenge;
    network.value = res.network;
    label.value = '';
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  } finally {
    generating.value = false;
  }
}

async function revoke(dev: TrustedDeviceInfo) {
  if (!window.confirm(t.devices.confirmRevoke(dev.name))) return;
  try {
    const res = await consoleApi.revokeDevice(dev.id);
    devices.value = res.devices;
    emit('notice', 'ok', t.devices.revokedOk(dev.name));
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function copyText(key: string, value: string) {
  try {
    await navigator.clipboard.writeText(value);
    copiedKey.value = key;
    setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = '';
    }, 1500);
  } catch {
    // ignore clipboard errors
  }
}

function formatDate(ts: number): string {
  return new Date(ts).toLocaleString();
}

onMounted(() => {
  void load();
});
</script>

<template>
  <section class="stack">
    <div class="page-head" style="margin-bottom: 4px">
      <div>
        <h1>{{ t.devices.title }}</h1>
        <p class="lede">{{ t.devices.lede }}</p>
      </div>
    </div>

    <div class="card">
      <h3>{{ t.devices.lanTitle }}</h3>
      <p v-if="!network?.lanUrls.length" class="small muted">{{ t.devices.lanEmpty }}</p>
      <div v-else class="stack" style="gap: 8px">
        <div v-for="url in network.lanUrls" :key="url" class="row">
          <code class="cmd-code">{{ url }}</code>
          <button class="sm" type="button" @click="copyText(url, url)">
            {{ copiedKey === url ? t.devices.copied : t.devices.copy }}
          </button>
        </div>
      </div>
    </div>

    <form class="card" @submit.prevent="generate">
      <h3>{{ t.devices.pairTitle }}</h3>
      <div class="row" style="align-items: flex-end">
        <label class="field grow" style="max-width: 320px">
          {{ t.devices.labelField }}
          <input v-model="label" type="text" :placeholder="t.devices.labelPlaceholder" />
        </label>
        <button class="primary" type="submit" :disabled="generating">
          {{ generating ? t.devices.generating : t.devices.generateCode }}
        </button>
      </div>

      <div v-if="activeChallenge" class="pair-box">
        <div class="qr-layout">
          <img
            v-if="qrSrc"
            :src="qrSrc"
            :alt="t.devices.qrAlt"
            class="qr-img"
            width="200"
            height="200"
          />
          <div class="stack" style="gap: 6px; flex: 1; min-width: 240px">
            <div class="small muted">{{ t.devices.codeReady }}</div>
            <div class="pair-code mono">{{ formattedCode }}</div>
            <p class="small muted">{{ t.devices.pairInstructions }}</p>

            <template v-if="pairBase">
              <label v-if="network && network.lanUrls.length > 1" class="field small" style="max-width: 360px">
                {{ t.devices.qrAddress }}
                <select v-model="selectedLan">
                  <option v-for="url in network.lanUrls" :key="url" :value="url">{{ url }}</option>
                </select>
              </label>
              <div class="row" style="margin-top: 6px">
                <code class="cmd-code small">{{ directPairUrl }}</code>
                <button
                  class="sm primary"
                  type="button"
                  @click="copyText('direct', directPairUrl)"
                >
                  {{ copiedKey === 'direct' ? t.devices.copied : t.devices.copy }}
                </button>
              </div>
            </template>
            <p v-else class="small" style="color: var(--warn)">{{ t.devices.qrNeedsLan }}</p>
          </div>
        </div>
      </div>
    </form>

    <div class="stack" style="gap: 10px">
      <h4>{{ t.devices.registeredTitle }}</h4>
      <div v-if="!devices.length" class="card">
        <p class="muted small">{{ t.devices.empty }}</p>
      </div>
      <div v-else class="grid">
        <article v-for="dev in devices" :key="dev.id" class="card">
          <div class="spread">
            <div class="row">
              <h3>{{ dev.name }}</h3>
              <span
                v-if="network?.currentDeviceId === dev.id"
                class="pill accent"
                :title="t.tips.devThisDevice"
              >
                {{ t.devices.thisDevice }}
              </span>
            </div>
            <button class="danger sm" type="button" :title="t.tips.devRevoke" @click="revoke(dev)">
              {{ t.devices.revoke }}
            </button>
          </div>
          <div class="stack small muted" style="gap: 3px">
            <span>{{ t.devices.pairedAt(formatDate(dev.createdAt)) }}</span>
            <span>{{ t.devices.lastSeen(formatDate(dev.lastSeenAt)) }}</span>
            <span v-if="dev.userAgent" class="faint" style="word-break: break-word">
              {{ dev.userAgent }}
            </span>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>
