// Which control a declared parameter gets. Its name is written as in a usage line (`--headed`, `--map <id>`,
// `--target <web | android>`, `<port>`), so most can be told apart without saying more in dev-dashboard.json.
import type { ScriptParamDoc } from './types.ts';

/** One plain word, as a choice in a list is; a placeholder such as SERIAL is not. */
const CHOICE_RE = /^[a-z0-9][a-z0-9._-]*$/;

function choicesIn(name: string): string[] | undefined {
  const inside = /[<[{]([^<>[\]{}]*\|[^<>[\]{}]*)[>\]}]/.exec(name)?.[1];
  const choices = inside?.split('|').map((c) => c.trim());
  return choices?.every((c) => CHOICE_RE.test(c)) ? choices : undefined;
}

/** The parameter with its `type` (and `options`) filled in. What the manifest says is kept. */
export function typedParam(param: ScriptParamDoc): ScriptParamDoc {
  if (param.type) return param;
  if (param.options?.length) return { ...param, type: 'select' };
  const choices = choicesIn(param.name);
  if (choices) return { ...param, type: 'select', options: choices };
  // A flag is an option that nothing says takes a value: no placeholder, default or example.
  const bare = /^--?[\w-]+$/.test(param.name.trim());
  const takesValue = param.default !== undefined || param.example !== undefined;
  return { ...param, type: bare && !takesValue ? 'flag' : 'text' };
}

export function typedParams(params: ScriptParamDoc[] | undefined): ScriptParamDoc[] | undefined {
  return Array.isArray(params) && params.length ? params.map(typedParam) : undefined;
}
