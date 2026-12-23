const assert = require('node:assert/strict');
const path = require('node:path');
const Module = require('node:module');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '..'), req = createRequire(root + '/package.json');
const { JSDOM } = req('./uniclub-backend/node_modules/jsdom');
const dom = new JSDOM('<div id="root"></div>', { url: 'http://isolated.test/', pretendToBeVisual: true });
for (const key of ['window', 'document', 'HTMLElement', 'HTMLInputElement', 'HTMLButtonElement', 'HTMLTextAreaElement', 'Element', 'Node', 'NodeFilter', 'Event', 'CustomEvent', 'KeyboardEvent', 'MutationObserver', 'localStorage']) global[key] = dom.window[key];
global.getComputedStyle = dom.window.getComputedStyle;
global.requestAnimationFrame = dom.window.requestAnimationFrame.bind(dom.window);
global.cancelAnimationFrame = dom.window.cancelAnimationFrame.bind(dom.window);
Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
global.IS_REACT_ACT_ENVIRONMENT = true;
const React = req('react'), { act } = React, { createRoot } = req('react-dom/client');
const { MemoryRouter } = req('react-router-dom'), { QueryClient, QueryClientProvider } = req('@tanstack/react-query');
global.__popupApi = { get: async () => ({ data: { success: true, announcement: global.__popupNotice || null } }) };
const notice = { _id: '111111111111111111111111', title: '欢迎来到拾光三班', body: '**加粗通知**\n\n访问 https://example.com\n\n[站内活动](/events)\n\n[不安全](javascript:alert(1))\n\n<img src=x onerror=alert(1)>', bodyFormat: 'markdown', popupVersion: 0, level: 'info', publishedAt: new Date().toISOString(), expiresAt: null, pinned: false };
(async () => {
  const build = await req('esbuild').build({
    stdin: { contents: `export * from './src/lib/announcementPopup';export {default as Body} from './src/components/announcements/AnnouncementBody';export {default as Popup} from './src/components/announcements/GlobalAnnouncementPopup';export {default as Editor} from './src/components/announcements/AnnouncementEditor';`, resolveDir: root, loader: 'tsx' },
    bundle: true, platform: 'node', format: 'cjs', external: ['react', 'react/*', 'react-dom', 'react-dom/*', 'react-router-dom', '@tanstack/react-query', '@radix-ui/*', 'lucide-react'], write: false, jsx: 'automatic',
    plugins: [{ name: 'isolated-api', setup(build) {
      build.onResolve({ filter: /^@\/lib\/axios$/ }, () => ({ path: 'api', namespace: 'fixture' }));
      build.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export default globalThis.__popupApi;', loader: 'js' }));
      build.onLoad({ filter: /\.css$/ }, () => ({ contents: '', loader: 'js' }));
    } }],
  });
  const compiled = new Module(__filename, module); compiled.filename = __filename; compiled.paths = [root + '/node_modules']; compiled._compile(build.outputFiles[0].text, __filename);
  const { Body, Popup, Editor, announcementHref, dismissPopup, hasDismissedPopup } = compiled.exports;
  for (const value of ['javascript:alert(1)', 'data:text/html,x', '//evil.test', '/\\evil.test', 'https://user:pass@example.com', 'https://example.com\n']) assert.equal(announcementHref(value), undefined);
  assert.equal(announcementHref('/events'), '/events'); assert.equal(announcementHref('https://example.com'), 'https://example.com/');
  let host = createRoot(document.getElementById('root'));
  const route = (element, at = '/') => React.createElement(MemoryRouter, { initialEntries: [at], future: { v7_startTransition: true, v7_relativeSplatPath: true } }, element);
  await act(async () => host.render(route(React.createElement(Body, { body: notice.body, format: 'markdown' }))));
  assert.equal(document.querySelector('strong').textContent, '加粗通知');
  assert.equal(document.querySelectorAll('a').length, 2); assert.equal(document.querySelectorAll('img,script').length, 0);
  const external = document.querySelector('a[href="https://example.com/"]'); assert.equal(external.target, '_blank'); assert.match(external.rel, /noopener/);
  await act(async () => host.render(route(React.createElement(Body, { body: '**原样文字**', format: 'plain' }))));
  assert.equal(document.querySelector('strong'), null); assert.match(document.body.textContent, /\*\*原样文字\*\*/);
  assert.equal(hasDismissedPopup(notice), false); dismissPopup(notice); assert.equal(hasDismissedPopup(notice), true);
  assert.equal(hasDismissedPopup({ ...notice, popupVersion: 1 }), false);
  const stored = localStorage.getItem('classhub:announcement-dismissals'); assert.equal(stored.includes('111111111111111111111111:0'), true);
  localStorage.setItem('classhub:announcement-dismissals', '{broken');
  const repaired = { ...notice, _id: 'repaired' }; dismissPopup(repaired);
  assert.ok(JSON.parse(localStorage.getItem('classhub:announcement-dismissals')).includes('repaired:0'));
  const originalGet = dom.window.Storage.prototype.getItem, originalSet = dom.window.Storage.prototype.setItem;
  dom.window.Storage.prototype.getItem = () => { throw new Error('storage blocked'); }; dom.window.Storage.prototype.setItem = () => { throw new Error('storage blocked'); };
  const blocked = { ...notice, _id: 'blocked' }; dismissPopup(blocked); assert.equal(hasDismissedPopup(blocked), true);
  dom.window.Storage.prototype.getItem = originalGet; dom.window.Storage.prototype.setItem = originalSet;
  await act(async () => host.unmount());
  global.__popupNotice = { ...notice, popupVersion: 2 };
  const mount = async (at = '/') => {
    host = createRoot(document.getElementById('root'));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    await act(async () => { host.render(route(React.createElement(QueryClientProvider, { client }, React.createElement(Popup)), at)); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
    return client;
  };
  document.documentElement.setAttribute('data-classhub-preloader', 'waiting');
  const client = await mount(); assert.equal(document.querySelector('[role="dialog"]'), null);
  await act(async () => { document.documentElement.removeAttribute('data-classhub-preloader'); window.dispatchEvent(new Event('classhub:preloader-done')); });
  assert.ok(document.querySelector('[role="dialog"]')); assert.ok(document.querySelector('strong'));
  assert.ok(document.querySelector('button.notice-window__confirm'));
  await act(async () => document.querySelector('.notice-window__confirm').click());
  assert.equal(document.querySelector('[role="dialog"]'), null); assert.equal(hasDismissedPopup(global.__popupNotice), true);
  await act(async () => host.unmount()); client.clear();
  let next = await mount(); assert.equal(document.querySelector('[role="dialog"]'), null);
  await act(async () => host.unmount()); next.clear();
  global.__popupNotice = { ...notice, popupVersion: 3 };
  next = await mount('/admin/notifications'); assert.equal(document.querySelector('[role="dialog"]'), null);
  await act(async () => host.unmount()); next.clear();
  next = await mount(); assert.ok(document.querySelector('[role="dialog"]'));
  await act(async () => host.unmount()); next.clear();
  let value = '需要强调'; let format = 'plain';
  function Edit() { const [text, setText] = React.useState(value); const [style, setStyle] = React.useState(format); return React.createElement(Editor, { value: text, format: style, onChange: next => { value = next; setText(next); }, onFormatChange: next => { format = next; setStyle(next); } }); }
  host = createRoot(document.getElementById('root')); await act(async () => host.render(route(React.createElement(Edit))));
  document.querySelector('textarea').setSelectionRange(0, value.length);
  await act(async () => document.querySelector('button[aria-label="加粗"]').click());
  assert.equal(value, '**需要强调**'); assert.equal(format, 'markdown');
  await act(async () => [...document.querySelectorAll('button')].find(button => button.textContent.includes('预览正文')).click());
  assert.equal(document.querySelector('strong').textContent, '需要强调');
  await act(async () => host.unmount()); dom.window.close();
  console.log('PASS announcement popup: safe rich text/links, plain compatibility, first-visit persistence/revision, blocked storage, preloader coordination, admin exclusion, new reminders, editor toolbar and preview.');
})().catch(error => { console.error(error); dom.window.close(); process.exitCode = 1; });
