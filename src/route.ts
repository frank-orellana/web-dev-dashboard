// The part of the page's state that lives in the address, so a refresh or Back shows what the address says:
// the tab as the path, the environment and the open log as the query.
export const TABS = ['apps', 'commands', 'environments', 'devices'] as const;
export type Tab = (typeof TABS)[number];

export interface Route {
  tab: Tab;
  env: string;
  log: string | null;
}

export function parseRoute(location: { pathname: string; search: string }): Route {
  const segment = location.pathname.split('/')[1] ?? '';
  const query = new URLSearchParams(location.search);
  return {
    tab: TABS.find((tab) => tab === segment) ?? 'apps',
    env: query.get('env') || 'primary',
    log: query.get('log') || null,
  };
}

export function formatRoute({ tab, env, log }: Route): string {
  const query = new URLSearchParams();
  if (env !== 'primary') query.set('env', env);
  if (log) query.set('log', log);
  const search = query.toString();
  return `${tab === 'apps' ? '/' : `/${tab}`}${search ? `?${search}` : ''}`;
}
