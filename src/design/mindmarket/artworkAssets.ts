import wasmUrl from '../../../public/mindmarket/wasm/rive.wasm?url';
import heroPosterUrl from '../../../public/mindmarket/posters/hero.webp?url';

// Vite emits versioned /static/ URLs; existing public URLs remain compatible.
const files = import.meta.glob<string>([
  '../../../public/mindmarket/rive/*.riv',
  '!../../../public/mindmarket/rive/traditional.riv',
], {
  eager: true, query: '?url', import: 'default',
});
const animations = new Map(Object.entries(files).map(([file, url]) => [file.split('/').pop()!, url]));

const publicAsset = (file: string) => `${import.meta.env.BASE_URL}mindmarket/${file}`;
export const RIVE_WASM_URL = import.meta.env.PROD ? wasmUrl : publicAsset('wasm/rive.wasm');
export const HERO_POSTER_URL = import.meta.env.PROD ? heroPosterUrl : publicAsset('posters/hero.webp');

export function riveAssetUrl(source: string): string {
  if (!import.meta.env.PROD) return source;
  const prefix = `${import.meta.env.BASE_URL}mindmarket/rive/`;
  return source.startsWith(prefix) ? animations.get(source.slice(prefix.length)) || source : source;
}
