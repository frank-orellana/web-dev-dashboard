<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import QRCode from 'qrcode';
import type { NetworkInfo, PairingChallenge, TrustedDeviceInfo } from '../../server/types.ts';
import { consoleApi } from '../api.ts';
import { t } from '../i18n/index.ts';

const emit = defineEmits<{
  notice: [kind: 'ok' | 'bad', message: string];
}>();

/** While a pairing code is on screen, the device list refreshes this often, so a phone that just paired shows up. */
const AUTO_REFRESH_MS = 30_000;
/** Lifetimes offered in the menus, in days. Null means the device never expires. */
const LIFETIME_CHOICES: (number | null)[] = [1, 7, 30, 90, 365, null];

const devices = ref<TrustedDeviceInfo[]>([]);
const defaultLifetime = ref<number | null>(7);
const activeChallenge = ref<PairingChallenge | null>(null);
const network = ref<NetworkInfo | null>(null);
const label = ref('');
const generating = ref(false);
const copiedKey = ref('');
const selectedLan = ref('');
const qrSrc = ref('');
const lastUpdated = ref<number | null>(null);
const refreshing = ref(false);
const editingId = ref('');
const editName = ref('');

/** Bumped when a pairing code is created. A list fetched before that must not drop the new code. */
let challengeVersion = 0;
let refreshTimer: ReturnType<typeof setInterval> | undefined;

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

/** The default lifetime menu, with the current value added if it is not one of the usual choices. */
const defaultChoices = computed<(number | null)[]>(() => {
  const list = [...LIFETIME_CHOICES];
  if (!list.includes(defaultLifetime.value)) list.splice(list.length - 1, 0, defaultLifetime.value);
  return list;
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

// Refresh the list on a timer only while a pairing code is shown. The timer stops when the code is gone.
watch(
  () => activeChallenge.value?.token,
  (token) => {
    stopAutoRefresh();
    if (token) refreshTimer = setInterval(() => void load(), AUTO_REFRESH_MS);
  },
);

function stopAutoRefresh() {
  if (refreshTimer !== undefined) clearInterval(refreshTimer);
  refreshTimer = undefined;
}

async function load() {
  const version = challengeVersion;
  try {
    const res = await consoleApi.getDevices();
    devices.value = res.devices;
    network.value = res.network;
    defaultLifetime.value = res.settings.defaultLifetimeDays;
    if (version === challengeVersion) {
      // The server lists only codes that are still valid. Drop the one on screen once it is gone.
      const current = activeChallenge.value;
      if (current) {
        activeChallenge.value = res.challenges.find((c) => c.token === current.token) ?? null;
      } else if (res.challenges.length) {
        activeChallenge.value = res.challenges[res.challenges.length - 1];
      }
    }
    lastUpdated.value = Date.now();
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function refreshNow() {
  refreshing.value = true;
  try {
    await load();
  } finally {
    refreshing.value = false;
  }
}

async function generate() {
  generating.value = true;
  try {
    const res = await consoleApi.createPairingChallenge(label.value.trim() || undefined);
    challengeVersion++;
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

function startRename(dev: TrustedDeviceInfo) {
  editingId.value = dev.id;
  editName.value = dev.name;
}

function cancelRename() {
  editingId.value = '';
  editName.value = '';
}

async function saveRename(dev: TrustedDeviceInfo) {
  const name = editName.value.trim();
  if (!name || name === dev.name) {
    cancelRename();
    return;
  }
  try {
    const res = await consoleApi.renameDevice(dev.id, name);
    devices.value = res.devices;
    cancelRename();
    emit('notice', 'ok', t.devices.renamedOk(res.device.name));
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

function choiceValue(days: number | null): string {
  return days === null ? 'never' : String(days);
}

function parseChoice(value: string): number | null {
  return value === 'never' ? null : Number(value);
}

function choiceLabel(days: number | null): string {
  return days === null ? t.devices.neverExpires : t.devices.daysOption(days);
}

async function changeLifetime(dev: TrustedDeviceInfo, event: Event) {
  const select = event.target as HTMLSelectElement;
  const value = parseChoice(select.value);
  // Show the menu's placeholder again: the lifetime is set, not selected.
  select.value = '';
  try {
    const res = await consoleApi.setDeviceLifetime(dev.id, value);
    devices.value = res.devices;
    emit('notice', 'ok', t.devices.lifetimeUpdated(dev.name));
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function changeDefault(event: Event) {
  const select = event.target as HTMLSelectElement;
  try {
    const res = await consoleApi.setDefaultLifetime(parseChoice(select.value));
    defaultLifetime.value = res.settings.defaultLifetimeDays;
    emit('notice', 'ok', t.devices.defaultSaved);
  } catch (err) {
    select.value = choiceValue(defaultLifetime.value);
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

function lifetimeStatus(dev: TrustedDeviceInfo): string {
  if (dev.expired) return t.devices.expired;
  if (dev.expiresAt === null) return t.devices.neverExpires;
  return t.devices.expiresOn(formatDate(dev.expiresAt));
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

function formatTime(ts: number): string {
  return new Date(ts).toLocaleTimeString();
}

onMounted(() => {
  void load();
});

onUnmounted(() => {
  stopAutoRefresh();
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

    <div class="card">
      <h3>{{ t.devices.defaultTitle }}</h3>
      <p class="small muted">{{ t.devices.defaultLede }}</p>
      <label class="field small" style="max-width: 320px">
        {{ t.devices.lifetimeLabel }}
        <select :value="choiceValue(defaultLifetime)" @change="changeDefault">
          <option v-for="days in defaultChoices" :key="choiceValue(days)" :value="choiceValue(days)">
            {{ choiceLabel(days) }}
          </option>
        </select>
      </label>
    </div>

    <div class="stack" style="gap: 10px">
      <div class="spread">
        <h4>{{ t.devices.registeredTitle }}</h4>
        <div class="row">
          <span v-if="lastUpdated !== null" class="small faint">
            {{ t.devices.updatedAt(formatTime(lastUpdated)) }}
          </span>
          <button class="sm" type="button" :disabled="refreshing" @click="refreshNow">
            {{ refreshing ? t.devices.refreshing : t.devices.refresh }}
          </button>
        </div>
      </div>
      <div v-if="!devices.length" class="card">
        <p class="muted small">{{ t.devices.empty }}</p>
      </div>
      <div v-else class="grid">
        <article v-for="dev in devices" :key="dev.id" class="card">
          <div class="spread">
            <div class="row">
              <h3 v-if="editingId !== dev.id">{{ dev.name }}</h3>
              <span
                v-if="network?.currentDeviceId === dev.id"
                class="pill accent"
                :title="t.tips.devThisDevice"
              >
                {{ t.devices.thisDevice }}
              </span>
            </div>
            <div class="row">
              <button
                v-if="editingId !== dev.id"
                class="sm"
                type="button"
                @click="startRename(dev)"
              >
                {{ t.devices.rename }}
              </button>
              <button class="danger sm" type="button" :title="t.tips.devRevoke" @click="revoke(dev)">
                {{ t.devices.revoke }}
              </button>
            </div>
          </div>

          <form
            v-if="editingId === dev.id"
            class="row"
            style="margin-top: 8px; align-items: flex-end"
            @submit.prevent="saveRename(dev)"
          >
            <label class="field grow" style="max-width: 320px">
              {{ t.devices.renameLabel }}
              <input v-model="editName" type="text" maxlength="60" />
            </label>
            <button class="primary sm" type="submit" :disabled="!editName.trim()">
              {{ t.devices.save }}
            </button>
            <button class="sm" type="button" @click="cancelRename">{{ t.devices.cancel }}</button>
          </form>

          <div class="stack small muted" style="gap: 3px; margin-top: 8px">
            <span>{{ t.devices.pairedAt(formatDate(dev.createdAt)) }}</span>
            <span>{{ t.devices.lastSeen(formatDate(dev.lastSeenAt)) }}</span>
            <span :style="dev.expired ? 'color: var(--warn)' : undefined">{{ lifetimeStatus(dev) }}</span>
            <span v-if="dev.userAgent" class="faint" style="word-break: break-word">
              {{ dev.userAgent }}
            </span>
          </div>

          <div class="row" style="margin-top: 8px">
            <select
              class="sm"
              :aria-label="t.devices.lifetimeLabel"
              @change="changeLifetime(dev, $event)"
            >
              <option value="">{{ t.devices.setLifetime }}</option>
              <option v-for="days in LIFETIME_CHOICES" :key="choiceValue(days)" :value="choiceValue(days)">
                {{ choiceLabel(days) }}
              </option>
            </select>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>
