import { goto as navigate, replaceState as replace, pushState as push } from '$app/navigation';
import { appPath } from './paths';
export * from '$app/navigation';
export const goto: typeof navigate = (url, options) => navigate(appPath(url), options);
export const replaceState: typeof replace = (url, state) => replace(appPath(url), state);
export const pushState: typeof push = (url, state) => push(appPath(url), state);
