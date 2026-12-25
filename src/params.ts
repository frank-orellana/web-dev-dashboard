import { reactive } from 'vue';
import type { ScriptParamDoc } from '../server/types.ts';

/** What was picked for each parameter, by parameter name: true for a flag, a list for several choices. */
export type ParamValues = Record<string, string | boolean | string[]>;

const saved = reactive(new Map<string, ParamValues>());

/** The choices for one command or service, kept while the page is open. */
export function paramValues(key: string): ParamValues {
  if (!saved.has(key)) saved.set(key, {});
  return saved.get(key) as ParamValues;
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
    const value = Object.hasOwn(values, param.name) ? values[param.name] : undefined;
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
