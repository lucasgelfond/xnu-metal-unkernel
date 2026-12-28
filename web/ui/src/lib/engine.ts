// The engine modules (web/main.ts, web/compat.ts, ...) are served next to the built page and load at run time,
// unbundled: they start the Worker relative to themselves, and the engine changes without rebuilding the page.
export const engineUrl = (name) => new URL(name, document.baseURI).href;
export const loadEngine = () => import(/* @vite-ignore */ engineUrl('main.ts'));
export const loadCompat = () => import(/* @vite-ignore */ engineUrl('compat.ts'));
