<script setup lang="ts">
import type { ScriptParamDoc } from '../../server/types.ts';
import { t } from '../i18n/index.ts';
import { exampleValue } from '../params.ts';
import type { ParamValues } from '../params.ts';

const props = defineProps<{ params: ScriptParamDoc[]; values: ParamValues; disabled?: boolean }>();

const textOf = (name: string) => (typeof props.values[name] === 'string' ? (props.values[name] as string) : '');
const listOf = (name: string) => (Array.isArray(props.values[name]) ? (props.values[name] as string[]) : []);
const checked = (event: Event) => (event.target as HTMLInputElement).checked;
const entered = (event: Event) => (event.target as HTMLInputElement).value;

// The values are a shared reactive object, filled in here.
function set(name: string, value: string | boolean | string[]) {
  const values = props.values;
  values[name] = value;
}

/** Keeps the choices in the order they are offered, whatever the order they were ticked in. */
function toggle(param: ScriptParamDoc, option: string, on: boolean) {
  const picked = new Set(listOf(param.name));
  if (on) picked.add(option);
  else picked.delete(option);
  set(param.name, (param.options ?? []).filter((o) => picked.has(o)));
}
</script>

<template>
  <div class="param-list">
    <div v-for="param in params" :key="param.name" class="param">
      <label v-if="param.type === 'flag'" class="param-check">
        <input type="checkbox" :disabled="disabled" :checked="values[param.name] === true" @change="set(param.name, checked($event))" />
        <code class="param-name">{{ param.name }}</code>
      </label>

      <fieldset v-else-if="param.type === 'multiselect'" :disabled="disabled">
        <legend><code class="param-name">{{ param.name }}</code></legend>
        <label v-for="option in param.options" :key="option" class="param-check">
          <input type="checkbox" :checked="listOf(param.name).includes(option)" @change="toggle(param, option, checked($event))" />
          {{ option }}
        </label>
      </fieldset>

      <label v-else class="param-value">
        <code class="param-name">{{ param.name }}</code>
        <select v-if="param.type === 'select'" :disabled="disabled" :value="textOf(param.name)" @change="set(param.name, entered($event))">
          <option value="">{{ param.default ? t.commands.paramDefault(param.default) : t.commands.paramUnset }}</option>
          <option v-for="option in param.options" :key="option" :value="option">{{ option }}</option>
        </select>
        <input
          v-else
          type="text"
          :disabled="disabled"
          :value="textOf(param.name)"
          :placeholder="param.default ? t.commands.paramDefault(param.default) : exampleValue(param)"
          @input="set(param.name, entered($event))"
        />
      </label>

      <p class="small muted">{{ param.description }}</p>
    </div>
  </div>
</template>
