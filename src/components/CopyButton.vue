<script setup lang="ts">
import { ref } from 'vue';
import { copyText } from '../clipboard.ts';
import { t } from '../i18n/index.ts';
import UiIcon from './UiIcon.vue';

const props = defineProps<{ value: string }>();
const copied = ref(false);

async function copy() {
  copied.value = await copyText(props.value);
  if (copied.value) setTimeout(() => (copied.value = false), 1500);
}
</script>

<template>
  <button
    class="ghost icon-btn"
    type="button"
    :aria-label="`${t.apps.copyLink} ${value}`"
    :title="copied ? t.apps.copied : t.apps.copyLink"
    @click="copy"
  >
    <UiIcon :name="copied ? 'check' : 'copy'" />
  </button>
</template>
