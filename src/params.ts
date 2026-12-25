import { reactive, watch } from 'vue';
import type { ScriptParamDoc } from '../server/types.ts';

/** What was picked for each parameter, by parameter name: true for a flag, a list for several choices. */
export type ParamValues = Record<string, string | boolean | string[]>;

const STORAGE_KEY = 'web-dev-dashboard-params';
/** The entry of a command's values that holds what was typed in its free field. */
export const EXTRA = '';

function load(): Record<string, ParamValues> {
  try {
    const found: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}');
    return found && typeof found === 'object' ? (found as Record<string, ParamValues>) : {};
  } catch {
    return {}; // blocked storage, or not what was saved here
  }
}

const saved = reactive(load());
watch(saved, () => {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {
    // blocked storage: remembered until the page is closed
  }
});

/**
 * The choices for one command or service, which this browser remembers. Keys start with `cmd:` or `svc:`, then
 * the script name or service id, so they hold in every environment.
 */
export function paramValues(key: string): ParamValues {
  saved[key] ??= {};
  return saved[key];
}

export function clearValues(key: string): void {
  delete saved[key];
}

/** What will be run: npm passes a script only what follows `--`. */
export function commandPreview(command: string, args: string): string {
  if (!args) return command;
  return `${command}${/^npm\b/.test(command) && !command.includes(' -- ') ? ' -- ' : ' '}${args}`;
}

/** An example as typed in the parameter's field, which adds the option's name itself. */
export function exampleValue(param: ScriptParamDoc): string {
  const flag = /^--?[\w-]+/.exec(param.name)?.[0];
  const example = param.example ?? '';
  return flag && (example.startsWith(`${flag} `) || example.startsWith(`${flag}=`)) ? example.slice(flag.length + 1) : example;
}

/** The arguments the choices stand for, in the order the parameters are declared. */
export function composeArgs(params: ScriptParamDoc[] | undefined, values: ParamValues, extra = ''): string {
  const parts: string[] = [];
  for (const param of params ?? []) {
    // `in`, unlike `Object.hasOwn`, is watched by Vue: a value picked for the first time must be noticed.
    const value = param.name in values && Object.hasOwn(values, param.name) ? values[param.name] : undefined;
    // `--map <id>` and `--reach=<km>` are options; `<port>` is given by its place alone.
    const [, flag, equals] = /^(--?[\w-]+)(=)?/.exec(param.name) ?? [];
    if (param.type === 'flag') {
      if (value === true) parts.push(flag ?? param.name);
      continue;
    }
    const text = (Array.isArray(value) ? value.join(param.separator ?? ',') : typeof value === 'string' ? value : '').trim();
    if (!text) continue;
    if (!flag) parts.push(text);
    else parts.push(equals ? `${flag}=${text}` : `${flag} ${text}`);
  }
  if (extra.trim()) parts.push(extra.trim());
  return parts.join(' ');
}
