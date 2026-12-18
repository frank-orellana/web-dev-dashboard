import { reactive } from 'vue';
import { I18N } from 'simple-i18n-ts';
import { en } from './locales/en.ts';
import { es } from './locales/es.ts';

export const i18n = reactive(new I18N(en));
i18n.add('es', es);
export const t = i18n.msg;
