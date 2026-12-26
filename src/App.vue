<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import type {
  AccessView,
  DashboardStateSnapshot,
  CustomServiceDef,
  EnvironmentSnapshot,
  LogEntry,
  ServiceSnapshot,
} from '../server/types.ts';
import { dashboardApi, onAccessLost } from './api.ts';
import { resolveClientUrl } from './links.ts';
import { waitForRestart } from './restart.ts';
import { linkChoice, moveLocalPins } from './preferences.ts';
import { formatRoute, parseRoute, type Route, type Tab } from './route.ts';
import { tabTitle } from './title.ts';
import CommandsView from './components/CommandsView.vue';
import UiIcon from './components/UiIcon.vue';
import DevicesView from './components/DevicesView.vue';
import EnvironmentsView from './components/EnvironmentsView.vue';
import LogDrawer from './components/LogDrawer.vue';
import PairingGate from './components/PairingGate.vue';
import ServiceCard from './components/ServiceCard.vue';
import { i18n, t } from './i18n/index.ts';

const state = ref<DashboardStateSnapshot | null>(null);
/** Only the computer that runs the dashboard may restart or stop it, or change folders. */
const isHost = computed(() => state.value?.network?.isLocalClient ?? false);
const initialRoute = parseRoute(window.location);
const activeEnvId = ref(initialRoute.env);
const tab = ref<Tab>(initialRoute.tab);
const connected = ref(false);
const authChecked = ref(false);
const authenticated = ref(true);
const pairTokenFromUrl = ref<string | undefined>(undefined);
const restartingDashboard = ref(false);
const stoppingDashboard = ref(false);
const errorBanner = ref('');
const okBanner = ref('');
const busyKeys = ref(new Set<string>());
const openingKeys = ref(new Set<string>());

const openLogKey = ref<string | null>(initialRoute.log);
/** The service or command the open log belongs to. */
const openLogTitle = computed(() => {
  for (const env of state.value?.environments ?? []) {
    const service = env.services.find((s) => s.status.logKey === openLogKey.value);
    if (service) return service.name;
    const script = env.scripts.find((s) => s.runState?.logKey === openLogKey.value);
    if (script) return script.name;
  }
  return openLogKey.value ?? '';
});
const logEntries = ref<LogEntry[]>([]);

let unsubscribe: (() => void) | undefined;
/** Why the pairing screen is showing again. */
const gateNotice = ref('');

/** Back to the pairing screen, with nothing of the dashboard left on the page. */
function leaveDashboard(notice: string) {
  unsubscribe?.();
  unsubscribe = undefined;
  state.value = null;
  openLogKey.value = null;
  logEntries.value = [];
  connected.value = false;
  gateNotice.value = notice;
  authenticated.value = false;
}

onAccessLost(() => leaveDashboard(t.pairing.revoked));

async function logOut() {
  if (!window.confirm(t.header.confirmLogOut)) return;
  unsubscribe?.();
  unsubscribe = undefined;
  try {
    await dashboardApi.logout();
    leaveDashboard(t.pairing.loggedOut);
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
    startStream();
  }
}

const activeEnv = computed<EnvironmentSnapshot | undefined>(() => {
  const envs = state.value?.environments ?? [];
  return envs.find((e) => e.id === activeEnvId.value) ?? envs[0];
});
/** The browser tab: the server's title for the primary workspace, plus the environment when there are several. */
watch(
  () => tabTitle(state.value?.title, state.value?.environments.length ?? 0, activeEnv.value?.name),
  (title) => {
    document.title = title;
  },
  { immediate: true },
);

const primaryServices = computed(() =>
  (activeEnv.value?.services ?? []).filter(
    (s) => s.kind === 'dev' || s.kind === 'preview' || s.kind === 'api' || s.kind === 'dashboard',
  ),
);
const toolServices = computed(() =>
  (activeEnv.value?.services ?? []).filter((s) => s.kind === 'tool'),
);
const customServices = computed(() =>
  (activeEnv.value?.services ?? []).filter((s) => s.kind === 'custom'),
);

const healthSummary = computed(() => {
  const all = (state.value?.environments ?? []).flatMap((e) => e.services);
  let healthy = 0;
  let starting = 0;
  let issues = 0;
  for (const s of all) {
    if (
      s.status.state === 'running' ||
      s.status.state === 'external' ||
      s.status.state === 'otherEnv' ||
      s.status.state === 'self'
    ) {
      healthy++;
    } else if (s.status.state === 'starting') {
      starting++;
    } else if (s.status.state === 'unhealthy' || s.status.state === 'crashed') {
      issues++;
    }
  }
  return { healthy, starting, issues };
});

function setNotice(kind: 'ok' | 'bad', msg: string) {
  if (kind === 'ok') {
    okBanner.value = msg;
    errorBanner.value = '';
    setTimeout(() => {
      if (okBanner.value === msg) okBanner.value = '';
    }, 3500);
  } else {
    errorBanner.value = msg;
    okBanner.value = '';
  }
}

async function openLogs(logKey: string) {
  openLogKey.value = logKey;
  logEntries.value = [];
  // The stream carries only the open log, so it is reopened for this one.
  startStream();
}

function closeLogs() {
  openLogKey.value = null;
  // No log is open: stop receiving one.
  startStream();
}

async function clearOpenLogs() {
  if (!openLogKey.value) return;
  await dashboardApi.clearLogs(openLogKey.value);
  logEntries.value = [];
}

async function runServiceAction(
  service: ServiceSnapshot,
  action: 'start' | 'stop' | 'restart',
  args?: string,
) {
  const env = activeEnv.value;
  if (!env) return;
  const k = service.status.logKey;
  busyKeys.value = new Set(busyKeys.value).add(k);
  try {
    const res = await dashboardApi.serviceAction(env.id, service.id, action, args);
    state.value = res.state;
    if (action === 'start' || action === 'restart') {
      void openLogs(k);
    }
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  } finally {
    const next = new Set(busyKeys.value);
    next.delete(k);
    busyKeys.value = next;
  }
}

/** `serviceId` picks that tool's choice between localhost and this PC's address. */
function openUrl(url: string, serviceId?: string) {
  const keep = linkChoice.localhost(serviceId);
  window.open(resolveClientUrl(url, window.location.hostname, keep), '_blank', 'noopener,noreferrer');
}

async function startAndOpen(service: ServiceSnapshot, args?: string) {
  const env = activeEnv.value;
  if (!env) return;
  const k = service.status.logKey;
  openingKeys.value = new Set(openingKeys.value).add(k);
  try {
    await runServiceAction(service, 'start', args);
    // Wait up to 25 seconds for the service to report healthy or external.
    const deadline = Date.now() + 25_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 900));
      const snap = await dashboardApi.refreshHealth();
      state.value = snap;
      const updated = snap.environments
        .find((e) => e.id === env.id)
        ?.services.find((s) => s.id === service.id);
      if (!updated) break;
      const url = updated.status.awaitingUrl ? undefined : updated.status.detectedUrl || updated.url;
      if (
        (updated.status.state === 'running' || updated.status.state === 'external') &&
        url
      ) {
        openUrl(url, service.id);
        break;
      }
      if (updated.status.state === 'crashed') break;
    }
  } finally {
    const next = new Set(openingKeys.value);
    next.delete(k);
    openingKeys.value = next;
  }
}

async function handleRunScript(scriptName: string, args: string) {
  const env = activeEnv.value;
  if (!env) return;
  try {
    const res = await dashboardApi.runScript(env.id, scriptName, args);
    state.value = res.state;
    await openLogs(res.runState.logKey);
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function handleStopScript(scriptName: string) {
  const env = activeEnv.value;
  if (!env) return;
  try {
    const res = await dashboardApi.stopScript(env.id, scriptName);
    state.value = res.state;
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function handlePin(scriptName: string, pinned: boolean) {
  try {
    state.value = (await dashboardApi.setPinned(scriptName, pinned)).state;
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

const currentRoute = (): Route => ({ tab: tab.value, env: activeEnvId.value, log: openLogKey.value });
const currentAddress = () => `${window.location.pathname}${window.location.search}`;

// A change on the page adds a history entry. Back and Forward apply the entry, which then matches already.
watch([tab, activeEnvId, openLogKey], () => {
  const address = formatRoute(currentRoute());
  if (address !== formatRoute(parseRoute(window.location))) window.history.pushState({}, '', address);
});

function applyAddress() {
  const route = parseRoute(window.location);
  tab.value = route.tab;
  activeEnvId.value = route.env;
  if (route.log === openLogKey.value) return;
  if (route.log) void openLogs(route.log);
  else closeLogs();
}

// An address may name an environment that has since been removed.
watch(state, (next) => {
  if (!next || next.environments.some((e) => e.id === activeEnvId.value)) return;
  activeEnvId.value = 'primary';
  window.history.replaceState({}, '', formatRoute(currentRoute()));
});

async function handleAddEnv(payload: {
  name?: string;
  path: string;
  customServices?: CustomServiceDef[];
}) {
  try {
    const res = await dashboardApi.addEnvironment(payload);
    state.value = res.state;
    const added = res.state.environments[res.state.environments.length - 1];
    if (added) {
      setNotice('ok', t.environments.registeredOk(added.name));
    }
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function handleUpdateEnv(envId: string, patch: { name?: string; path?: string }, saved: () => void) {
  try {
    const res = await dashboardApi.updateEnvironment(envId, patch);
    state.value = res.state;
    saved();
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function handleRemoveEnv(envId: string) {
  try {
    const res = await dashboardApi.removeEnvironment(envId);
    state.value = res.state;
    if (activeEnvId.value === envId) activeEnvId.value = 'primary';
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function refreshHealth() {
  try {
    state.value = await dashboardApi.refreshHealth();
  } catch (err) {
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
  }
}

async function restartDashboard() {
  if (!window.confirm(t.header.confirmRestart)) return;
  restartingDashboard.value = true;
  connected.value = false;
  unsubscribe?.();
  unsubscribe = undefined;
  // Network settings saved earlier take effect now, and may move the dashboard to HTTPS or back.
  const before = await dashboardApi.getAccess().catch(() => undefined);
  try {
    await dashboardApi.restartDashboard();
  } catch (err) {
    restartingDashboard.value = false;
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
    startStream();
    return;
  }
  const protocol = before ? `${before.pending.protocol}:` : window.location.protocol;
  const outcome = await waitForRestart({
    before: before?.instance,
    changesAddress: protocol !== window.location.protocol,
    // Without the access settings (the dev server), the state answering is all there is to wait for.
    getAccess: before
      ? () => dashboardApi.getAccess()
      : () => dashboardApi.getState().then(() => ({ instance: Date.now() }) as AccessView),
  });
  if (outcome.kind === 'moved') {
    window.location.href = `${protocol}//${window.location.host}/`;
    return;
  }
  restartingDashboard.value = false;
  if (outcome.kind === 'failed') setNotice('bad', t.errors.restartFailed(outcome.reason));
  else if (outcome.kind === 'timeout') setNotice('bad', t.errors.restartTimeout);
  try {
    state.value = await dashboardApi.getState();
  } catch {
    // the stream below reconnects when the dashboard is back
  }
  startStream();
}

async function stopDashboard() {
  if (!window.confirm(t.header.confirmStop)) return;
  stoppingDashboard.value = true;
  connected.value = false;
  unsubscribe?.();
  unsubscribe = undefined;
  try {
    await dashboardApi.stopDashboard();
    setNotice('ok', t.header.stoppedDashboard);
  } catch (err) {
    stoppingDashboard.value = false;
    setNotice('bad', t.errors.actionFailed(err instanceof Error ? err.message : String(err)));
    startStream();
  }
}

function toggleLang() {
  const next = i18n.realCurrentLang === 'es' ? 'en' : 'es';
  i18n.selectLang(next);
  document.documentElement.lang = i18n.realCurrentLang;
}

function startStream() {
  unsubscribe?.();
  unsubscribe = dashboardApi.subscribe({
    onState: (next) => {
      state.value = next;
    },
    onLogs: (key, entries, reset) => {
      if (openLogKey.value !== key) return;
      logEntries.value = (reset ? entries : [...logEntries.value, ...entries]).slice(-500);
    },
    onConnectionChange: (isConn) => {
      connected.value = isConn;
    },
  }, openLogKey.value ?? '');
}

async function initAuthenticatedSession() {
  authenticated.value = true;
  gateNotice.value = '';
  if (pairTokenFromUrl.value) {
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete('pair');
    window.history.replaceState({}, '', cleanUrl.toString());
    pairTokenFromUrl.value = undefined;
  }
  if (currentAddress() !== formatRoute(currentRoute())) window.history.replaceState({}, '', formatRoute(currentRoute()));
  try {
    state.value = await dashboardApi.getState();
    await moveLocalPins((name) => dashboardApi.setPinned(name, true));
  } catch {
    setNotice('bad', t.errors.loadFailed);
  }
  startStream();
}

onMounted(async () => {
  window.addEventListener('popstate', applyAddress);
  const params = new URLSearchParams(window.location.search);
  const token = params.get('pair');
  if (token) pairTokenFromUrl.value = token;

  try {
    const status = await dashboardApi.getAuthStatus();
    authenticated.value = status.authenticated;
    authChecked.value = true;
    // Puts back the cookie the tools check, if this paired browser lost it.
    if (status.device) void dashboardApi.renewToolCookie().catch(() => undefined);
    if (status.authenticated) {
      await initAuthenticatedSession();
    }
  } catch {
    authChecked.value = true;
    setNotice('bad', t.errors.loadFailed);
  }
});

onUnmounted(() => {
  window.removeEventListener('popstate', applyAddress);
  unsubscribe?.();
});
</script>

<template>
  <div class="dcon">
    <PairingGate
      v-if="authChecked && !authenticated"
      :initial-token="pairTokenFromUrl"
      :notice="gateNotice"
      @paired="initAuthenticatedSession"
    />

    <template v-else>
    <header class="bar">
      <div class="bar-in">
        <div class="brand">
          <span class="logo">&gt;_</span>
          <span>{{ t.brand }}</span>
        </div>

        <div class="bar-actions">
          <span
            class="pill live"
            :class="{ running: connected }"
            :title="connected ? t.tips.sseConnected : t.tips.sseReconnecting"
          >
            <span class="dot" :class="{ running: connected }" />
            <span class="live-text">{{ connected ? t.header.connected : t.header.reconnecting }}</span>
          </span>

          <button
            class="icon-btn"
            type="button"
            :aria-label="t.header.refreshHealth"
            :title="t.tips.refreshHealth"
            @click="refreshHealth"
          >
            <UiIcon name="pulse" />
          </button>

          <button
            v-if="isHost"
            class="icon-btn"
            type="button"
            :aria-label="t.header.restartDashboard"
            :title="t.tips.restartDashboard"
            :disabled="restartingDashboard || stoppingDashboard"
            @click="restartDashboard"
          >
            <UiIcon name="restart" :class="{ spin: restartingDashboard }" />
          </button>

          <button
            v-if="isHost"
            class="icon-btn danger"
            type="button"
            :aria-label="t.header.stopDashboard"
            :title="t.tips.stopDashboard"
            :disabled="restartingDashboard || stoppingDashboard"
            @click="stopDashboard"
          >
            <UiIcon name="power" />
          </button>

          <button
            v-if="state?.network && !isHost"
            class="icon-btn"
            type="button"
            :aria-label="t.header.logOut"
            :title="t.tips.logOut"
            @click="logOut"
          >
            <UiIcon name="logout" />
          </button>

          <button
            class="sm ghost mono"
            type="button"
            :title="t.tips.langToggle"
            @click="toggleLang"
          >
            {{ i18n.realCurrentLang === 'es' ? 'ES' : 'EN' }}
          </button>
        </div>

        <nav class="tabs">
          <button
            type="button"
            :class="{ on: tab === 'apps' }"
            :title="t.tips.tabApps"
            @click="tab = 'apps'"
          >
            {{ t.tabs.apps }}
            <span class="count">{{ activeEnv?.services.length ?? 0 }}</span>
          </button>
          <button
            type="button"
            :class="{ on: tab === 'commands' }"
            :title="t.tips.tabCommands"
            @click="tab = 'commands'"
          >
            {{ t.tabs.commands }}
            <span class="count">{{ activeEnv?.scripts.length ?? 0 }}</span>
          </button>
          <button
            type="button"
            :class="{ on: tab === 'environments' }"
            :title="t.tips.tabEnvironments"
            @click="tab = 'environments'"
          >
            {{ t.tabs.environments }}
            <span class="count">{{ state?.environments.length ?? 0 }}</span>
          </button>
          <button
            type="button"
            :class="{ on: tab === 'devices' }"
            :title="t.tips.tabDevices"
            @click="tab = 'devices'"
          >
            {{ t.tabs.devices }}
          </button>
        </nav>

        <div class="bar-status">
          <select
            v-if="state && state.environments.length > 1"
            v-model="activeEnvId"
            :aria-label="t.header.environment"
            :title="t.tips.envSwitcher"
          >
            <option v-for="env in state.environments" :key="env.id" :value="env.id">
              {{ env.name }}
            </option>
          </select>

          <span v-if="healthSummary.healthy > 0" class="pill running" :title="t.tips.healthyPill">
            <span class="dot running" />
            {{ t.header.healthyCount(healthSummary.healthy) }}
          </span>
          <span v-if="healthSummary.starting > 0" class="pill starting" :title="t.tips.startingPill">
            <span class="dot starting" />
            {{ t.header.startingCount(healthSummary.starting) }}
          </span>
          <span v-if="healthSummary.issues > 0" class="pill unhealthy" :title="t.tips.issuePill">
            <span class="dot unhealthy" />
            {{ t.header.issueCount(healthSummary.issues) }}
          </span>

        </div>
      </div>
    </header>

    <main class="page">
      <div v-if="errorBanner" class="banner bad">{{ errorBanner }}</div>
      <div v-if="okBanner" class="banner ok">{{ okBanner }}</div>

      <template v-if="tab === 'apps' && activeEnv">
        <div class="page-head">
          <div>
            <div class="row">
              <h1>{{ t.apps.title }}</h1>
              <span class="pill accent" :title="t.tips.activeEnvBadge">{{ activeEnv.name }}</span>
              <span v-if="activeEnv.git" class="pill mono" :title="t.tips.gitBranch">
                {{ activeEnv.git.branch }}
              </span>
            </div>
            <p class="lede">{{ t.apps.lede }}</p>
          </div>
        </div>

        <div v-if="!activeEnv.exists" class="banner bad">
          {{ t.apps.missingDir }} ({{ activeEnv.path }})
        </div>

        <div v-else-if="!activeEnv.services.length" class="card">
          <p class="muted">{{ t.apps.empty }}</p>
        </div>

        <template v-else>
          <section v-if="primaryServices.length" class="section-block">
            <h4 class="section-title">{{ t.apps.sectionPrimary }}</h4>
            <div class="grid">
              <ServiceCard
                v-for="svc in primaryServices"
                :key="svc.id"
                :service="svc"
                :busy="busyKeys.has(svc.status.logKey)"
                :opening="openingKeys.has(svc.status.logKey)"
                :lan-urls="state?.network?.lanUrls"
                @start="(args?: string) => runServiceAction(svc, 'start', args)"
                @stop="runServiceAction(svc, 'stop')"
                @restart="(args?: string) => runServiceAction(svc, 'restart', args)"
                @open="(url: string) => openUrl(url, svc.id)"
                @start-and-open="(args?: string) => startAndOpen(svc, args)"
                @logs="openLogs(svc.status.logKey)"
              />
            </div>
          </section>

          <section v-if="toolServices.length" class="section-block">
            <h4 class="section-title">{{ t.apps.sectionTools }}</h4>
            <div class="grid">
              <ServiceCard
                v-for="svc in toolServices"
                :key="svc.id"
                :service="svc"
                :busy="busyKeys.has(svc.status.logKey)"
                :opening="openingKeys.has(svc.status.logKey)"
                :lan-urls="state?.network?.lanUrls"
                @start="(args?: string) => runServiceAction(svc, 'start', args)"
                @stop="runServiceAction(svc, 'stop')"
                @restart="(args?: string) => runServiceAction(svc, 'restart', args)"
                @open="(url: string) => openUrl(url, svc.id)"
                @start-and-open="(args?: string) => startAndOpen(svc, args)"
                @logs="openLogs(svc.status.logKey)"
              />
            </div>
          </section>

          <section v-if="customServices.length" class="section-block">
            <h4 class="section-title">{{ t.apps.sectionCustom }}</h4>
            <div class="grid">
              <ServiceCard
                v-for="svc in customServices"
                :key="svc.id"
                :service="svc"
                :busy="busyKeys.has(svc.status.logKey)"
                :opening="openingKeys.has(svc.status.logKey)"
                :lan-urls="state?.network?.lanUrls"
                @start="(args?: string) => runServiceAction(svc, 'start', args)"
                @stop="runServiceAction(svc, 'stop')"
                @restart="(args?: string) => runServiceAction(svc, 'restart', args)"
                @open="(url: string) => openUrl(url, svc.id)"
                @start-and-open="(args?: string) => startAndOpen(svc, args)"
                @logs="openLogs(svc.status.logKey)"
              />
            </div>
          </section>
        </template>
      </template>

      <CommandsView
        v-else-if="tab === 'commands' && activeEnv"
        :scripts="activeEnv.scripts"
        :package-manager="activeEnv.packageManager"
        :pinned="state?.pinnedScripts ?? []"
        @pin="handlePin"
        @run="handleRunScript"
        @stop="handleStopScript"
        @logs="openLogs"
      />

      <EnvironmentsView
        v-else-if="tab === 'environments' && state"
        :environments="state.environments"
        :active-env-id="activeEnvId"
        :can-manage="isHost"
        @select="(id) => { activeEnvId = id; tab = 'apps'; }"
        @add="handleAddEnv"
        @update="handleUpdateEnv"
        @remove="handleRemoveEnv"
      />

      <DevicesView
        v-else-if="tab === 'devices'"
        @notice="setNotice"
      />
    </main>

    <LogDrawer
      v-if="openLogKey"
      :log-key="openLogKey"
      :title="openLogTitle"
      :entries="logEntries"
      @clear="clearOpenLogs"
      @close="closeLogs"
    />
    </template>
  </div>
</template>
