/** Name of the hooks in which the browser commands send what they collected. */
export const FLUSH_HOOK_NAME = 'send to Orangebeard';

/** These hooks are not part of the user's tests, so they are not reported. */
export function isFlushHook(hook: { title?: string } | null | undefined): boolean {
  return Boolean(hook?.title?.endsWith(`hook: ${FLUSH_HOOK_NAME}`));
}
