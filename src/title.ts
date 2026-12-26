/** The tab title before the dashboard's state arrives, and when the server sends none. */
export const DEFAULT_TITLE = 'WDD';

/**
 * The browser tab title: the server's title for the primary workspace ("WDD - <project name>"), then the name of
 * the environment on screen, but only when there is more than one environment to tell apart.
 */
export function tabTitle(serverTitle: string | undefined, environmentCount: number, environmentName?: string): string {
  const base = serverTitle || DEFAULT_TITLE;
  const name = environmentName?.trim();
  return environmentCount > 1 && name ? `${base} - ${name}` : base;
}
