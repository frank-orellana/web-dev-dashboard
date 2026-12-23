<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import QRCode from 'qrcode';
import type {
  AccessView,
  EffectiveAccess,
  NetworkInfo,
  PairingChallenge,
  TrustedDeviceInfo,
} from '../../server/types.ts';
import { dashboardApi } from '../api.ts';
import { waitForRestart } from '../restart.ts';
import { t } from '../i18n/index.ts';
import { isLocalPage } from '../links.ts';
import { linkChoice } from '../preferences.ts';

const emit = defineEmits<{
  notice: [kind: 'ok' | 'bad', message: string];
}>();

/** While a pairing code is on screen, the device list refreshes this often, so a phone that just paired shows up. */
const AUTO_REFRESH_MS = 30_000;
/** Lifetimes offered in the menus, in days. Null means the device never expires. */
const LIFETIME_CHOICES: (number | null)[] = [1, 7, 30, 90, 365, null];
/** Hosts that only reach this PC, and hosts that listen on every interface. */
const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'];
const ALL_INTERFACE_HOSTS = ['0.0.0.0', '::'];

const devices = ref<TrustedDeviceInfo[]>([]);
const defaultLifetime = ref<number | null>(30);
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

const access = ref<AccessView | null>(null);
const accessLan = ref(false);
const accessTls = ref(false);
const accessCert = ref('');
const accessKey = ref('');
const savingAccess = ref(false);
const creatingCert = ref(false);
const useAuthority = ref(false);
const restarting = ref(false);
/** The dashboard's new address after a restart that changed it, offered in case the browser stays here. */
const movedTo = ref('');

/** Only the computer that runs the dashboard may change devices, network access and folders. */
const isHost = computed(() => network.value?.isLocalClient === true);
// Where links point only differs on a page opened at this PC's network address.
const remotePage = !isLocalPage(window.location.hostname);
const setLocalhostLinks = (event: Event) => linkChoice.setAll((event.target as HTMLInputElement).checked);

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

// Opening this link on a phone pairs it: the dashboard redeems the one-time token in the URL.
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

/** A saved setting that an environment variable overrides has no effect; say so next to the form. */
const accessOverridden = computed(
  () => !!access.value && (access.value.pending.hostOverridden || access.value.pending.tlsOverridden),
);

/** Network access is saved but takes a restart to run. */
const lanPending = computed(() => !!access.value?.restartRequired && access.value.pending.lanEnabled);

/** Why pairing is not offered yet, and what to do next. */
const lanOffMessage = computed(() => {
  if (lanPending.value) return t.devices.lanPendingHint;
  if (accessLan.value && access.value && !access.value.settings.lan) return t.devices.lanUnsavedHint;
  return t.devices.lanOffHint;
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
    const res = await dashboardApi.getDevices();
    devices.value = res.devices;
    network.value = res.network;
    defaultLifetime.value = res.settings.defaultLifetimeDays;
    // Paired devices get the challenges without their codes, so only the host keeps one on screen.
    if (version === challengeVersion && isHost.value) {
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
    const res = await dashboardApi.createPairingChallenge(label.value.trim() || undefined);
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
    const res = await dashboardApi.revokeDevice(dev.id);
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
    const res = await dashboardApi.renameDevice(dev.id, name);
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
    const res = await dashboardApi.setDeviceLifetime(dev.id, value);
    devices.value = res.devices;
    emit('notice', 'ok', t.devices.lifetimeUpdated(dev.name));
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function changeDefault(event: Event) {
  const select = event.target as HTMLSelectElement;
  try {
    const res = await dashboardApi.setDefaultLifetime(parseChoice(select.value));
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

function applyAccess(view: AccessView) {
  access.value = view;
  accessLan.value = view.settings.lan;
  accessTls.value = view.settings.tls.enabled;
  accessCert.value = view.settings.tls.certFile ?? '';
  accessKey.value = view.settings.tls.keyFile ?? '';
  useAuthority.value = Boolean(view.authority);
}

async function loadAccess() {
  try {
    applyAccess(await dashboardApi.getAccess());
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function saveAccess() {
  savingAccess.value = true;
  try {
    const view = await dashboardApi.updateAccess({
      lan: accessLan.value,
      tls: {
        enabled: accessTls.value,
        certFile: accessCert.value.trim() || null,
        keyFile: accessKey.value.trim() || null,
      },
    });
    applyAccess(view);
    emit('notice', 'ok', t.devices.accessSaved);
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  } finally {
    savingAccess.value = false;
  }
}

/** Makes a certificate for this PC and fills in its paths. The host still saves them, like any other change. */
async function createCertificate() {
  creatingCert.value = true;
  try {
    const made = await dashboardApi.createAccessCertificate(useAuthority.value);
    if (access.value) access.value.authority = (await dashboardApi.getAccess()).authority;
    accessCert.value = made.certFile;
    accessKey.value = made.keyFile;
    emit('notice', 'ok', t.devices.certCreated(made.names.join(', '), formatDate(made.expiresAt)));
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  } finally {
    creatingCert.value = false;
  }
}

/** Restarts the dashboard with the saved settings, then opens it at the address those settings use. */
async function restartNow() {
  restarting.value = true;
  movedTo.value = '';
  try {
    const before = await dashboardApi.getAccess();
    const protocol = before.pending.protocol;
    const address = `${protocol}://${window.location.hostname}:${network.value?.port}${window.location.pathname}`;
    await dashboardApi.restartDashboard();
    const outcome = await waitForRestart({
      before: before.instance,
      changesAddress: `${protocol}:` !== window.location.protocol,
      getAccess: () => dashboardApi.getAccess(),
    });
    if (outcome.kind === 'up') window.location.href = address;
    else if (outcome.kind === 'moved') {
      movedTo.value = address;
      window.location.href = address;
    } else {
      emit('notice', 'bad', outcome.kind === 'failed' ? t.errors.restartFailed(outcome.reason) : t.errors.restartTimeout);
      await loadAccess();
    }
  } catch (err) {
    emit('notice', 'bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
  restarting.value = false;
}

function describeAccess(e: EffectiveAccess): string {
  let where: string;
  if (LOOPBACK_HOSTS.includes(e.host)) where = t.devices.accessThisPc;
  else if (ALL_INTERFACE_HOSTS.includes(e.host)) where = t.devices.accessAll(network.value?.port ?? 0);
  else where = e.host;
  return `${where} · ${e.protocol === 'https' ? t.devices.accessHttps : t.devices.accessHttp}`;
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

onMounted(async () => {
  await load();
  // Network settings are read once, not on every device refresh, so edits in the form are not overwritten.
  if (isHost.value) await loadAccess();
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
        <p v-if="network && !isHost" class="small muted">{{ t.devices.hostOnly }}</p>
      </div>
    </div>

    <div v-if="remotePage" class="card">
      <h2>{{ t.devices.browserTitle }}</h2>
      <label class="row small" style="cursor: pointer">
        <input type="checkbox" style="min-height: 0" :checked="linkChoice.all()" @change="setLocalhostLinks" />
        {{ t.devices.localhostLinks }}
      </label>
      <p class="small muted">{{ t.devices.localhostLinksHint }}</p>
    </div>

    <div v-if="isHost && access" class="card">
      <div class="spread">
        <h3>{{ t.devices.accessTitle }}</h3>
        <span class="small muted">
          {{ t.devices.accessRunning }}: {{ describeAccess(access.running) }}
        </span>
      </div>
      <p class="small muted">{{ t.devices.accessLede }}</p>
      <p class="small" style="color: var(--warn)">{{ t.devices.accessPairingReset }}</p>
      <p v-if="accessOverridden" class="small" style="color: var(--warn)">{{ t.devices.accessOverridden }}</p>

      <form class="stack" style="gap: 10px; margin-top: 8px" @submit.prevent="saveAccess">
        <div>
          <label class="row small">
            <input v-model="accessLan" type="checkbox" />
            <span>{{ t.devices.accessLan }}</span>
          </label>
          <p class="small muted" style="margin: 2px 0 0 24px">{{ t.devices.accessLanHint }}</p>
        </div>

        <div>
          <label class="row small">
            <input v-model="accessTls" type="checkbox" />
            <span>{{ t.devices.accessTls }}</span>
          </label>
          <p class="small muted" style="margin: 2px 0 0 24px">{{ t.devices.accessTlsHint }}</p>
        </div>

        <div v-if="accessTls" class="stack" style="gap: 6px">
          <p class="small muted" style="margin: 0">{{ t.devices.certHint }}</p>
          <div>
            <label class="row small">
              <input v-model="useAuthority" type="checkbox" />
              <span>{{ t.devices.useAuthority }}</span>
            </label>
            <p class="small muted" style="margin: 2px 0 0 24px">{{ t.devices.useAuthorityHint }}</p>
          </div>
          <div class="row">
            <button class="sm" type="button" :disabled="creatingCert" @click="createCertificate">
              {{ creatingCert ? t.devices.creatingCert : t.devices.createCert }}
            </button>
          </div>
        </div>

        <div v-if="accessTls" class="row" style="align-items: flex-end">
          <label class="field grow">
            {{ t.devices.certFile }}
            <input v-model="accessCert" type="text" />
          </label>
          <label class="field grow">
            {{ t.devices.keyFile }}
            <input v-model="accessKey" type="text" />
          </label>
        </div>

        <div class="row">
          <button class="primary" type="submit" :disabled="savingAccess">
            {{ savingAccess ? t.devices.saving : t.devices.saveAccess }}
          </button>
        </div>
      </form>

      <div v-if="access.authority" class="stack" style="gap: 4px; margin-top: 10px">
        <p class="small" style="margin: 0">
          <a href="/dashboard-api/ca.crt" download="dev-dashboard-ca.crt">{{ t.devices.downloadAuthority }}</a>
          · {{ t.devices.authorityExpires(formatDate(access.authority.expiresAt)) }}
        </p>
        <p class="small muted" style="margin: 0">{{ t.devices.authorityInstall }}</p>
        <p class="small muted" style="margin: 0; overflow-wrap: anywhere">
          SHA-256: <code>{{ access.authority.fingerprint }}</code>
        </p>
      </div>

      <div v-if="access.restartRequired" class="row" style="margin-top: 10px">
        <span class="small" style="color: var(--warn)">{{ t.devices.restartNeeded }}</span>
        <button class="sm" type="button" :disabled="restarting" @click="restartNow">
          {{ restarting ? t.devices.restartingNow : t.devices.restartNow }}
        </button>
      </div>
      <p v-if="movedTo" class="small" style="margin-top: 8px">
        {{ t.devices.movedTo }} <a :href="movedTo">{{ movedTo }}</a>
      </p>
    </div>

    <div v-if="network?.lanEnabled" class="card">
      <h3>{{ t.devices.lanTitle }}</h3>
      <div v-if="network.protocol === 'http'" class="banner warn">{{ t.devices.httpWarning }}</div>
      <p v-if="!network.lanUrls.length" class="small muted">{{ t.devices.lanEmpty }}</p>
      <div v-else class="stack" style="gap: 8px">
        <div v-for="url in network.lanUrls" :key="url" class="row">
          <code class="cmd-code">{{ url }}</code>
          <button class="sm" type="button" @click="copyText(url, url)">
            {{ copiedKey === url ? t.devices.copied : t.devices.copy }}
          </button>
        </div>
      </div>
    </div>

    <form v-if="isHost && network?.lanEnabled" class="card" @submit.prevent="generate">
      <h3>{{ t.devices.pairTitle }}</h3>
      <div class="banner warn">{{ t.devices.pairWarning }}</div>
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
    <div v-else-if="isHost" class="card">
      <p class="small muted">{{ lanOffMessage }}</p>
      <button v-if="lanPending" class="primary" type="button" :disabled="restarting" @click="restartNow">
        {{ restarting ? t.devices.restartingNow : t.devices.restartNow }}
      </button>
    </div>

    <div v-if="isHost" class="card">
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
            <div v-if="isHost" class="row">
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
            v-if="isHost && editingId === dev.id"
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

          <div v-if="isHost" class="row" style="margin-top: 8px">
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
