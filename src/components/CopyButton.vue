<script setup lang="ts">
import { ref } from 'vue';
import { copyText } from '../clipboard.ts';
import { t } from '../i18n/index.ts';

const props = defineProps<{ value: string }>();
const copied = ref(false);

async function copy() {
  copied.value = await copyText(props.value);
  if (copied.value) setTimeout(() => (copied.value = false), 1500);
}
</script>

<template>
  <button class="sm ghost" type="button" :aria-label="`${t.apps.copyLink} ${value}`" @click="copy">
    {{ copied ? t.apps.copied : t.apps.copyLink }}
  </button>
</template>
