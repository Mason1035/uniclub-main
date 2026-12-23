import { page as original } from '$app/stores';
import { derived } from 'svelte/store';
export { navigating, updated, getStores } from '$app/stores';
// Existing workspace route checks remain relative to its own root.
export const page = derived(original, value => {
  const url = new URL(value.url);
  url.pathname = url.pathname.replace(/^\/LLM(?=\/|$)/, '') || '/';
  return { ...value, url };
});
