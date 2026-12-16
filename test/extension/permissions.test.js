import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  originPatternFor, classifyUrl, isRestricted, patternCovers, registeredMatches, accessState, syncRegisteredScripts,
  afterPermissionChange, STATIC_MATCHES, SCRIPT_ID,
} from '../../extension/background/permissions.js';
import { accessView } from '../../extension/popup/view.js';

const manifest = JSON.parse(fs.readFileSync('extension/manifest.json', 'utf8'));
const REQ = manifest.host_permissions;

test('origin pattern from URL', () => {
  assert.equal(originPatternFor('https://example.com/a?b#c'), 'https://example.com/*');
  assert.equal(originPatternFor('http://sub.example.org:8080/x'), 'http://sub.example.org/*');
  assert.equal(originPatternFor('https://user:pw@example.com/'), 'https://example.com/*');
  assert.equal(originPatternFor('chrome://extensions'), null);
  assert.equal(originPatternFor(undefined), null);
});

test('restricted detection', () => {
  for (const u of ['chrome://settings', 'chrome-extension://abc/x.html', 'https://chromewebstore.google.com/detail/x',
    'https://chrome.google.com/webstore/detail/x', 'https://openrouter.ai/chat', 'https://generativelanguage.googleapis.com/v1beta/x', 'file:///etc/hosts', 'about:blank', 'data:text/html,hi', 'edge://flags', 'view-source:https://a.com', 'ftp://a.com/', '']) {
    assert.ok(isRestricted(u), u);
    assert.equal(originPatternFor(u), null, u);
  }
  assert.equal(classifyUrl(undefined), 'unknown');
  assert.equal(classifyUrl('https://example.com/'), 'ok');
  assert.equal(classifyUrl('https://chrome.google.com/other'), 'ok');
});

test('patternCovers', () => {
  assert.ok(patternCovers('*://*.youtube.com/*', 'https://www.youtube.com/watch?v=1'));
  assert.ok(patternCovers('*://*.youtube.com/*', 'https://youtube.com/'));
  assert.ok(!patternCovers('*://*.youtube.com/*', 'https://notyoutube.com/'));
  assert.ok(patternCovers('*://www.amazon.com/*', 'https://www.amazon.com/dp/x'));
  assert.ok(!patternCovers('*://www.amazon.com/*', 'https://smile.amazon.com/'));
  assert.ok(patternCovers('https://*/*', 'https://example.com/x'));
  assert.ok(!patternCovers('https://*/*', 'http://example.com/x'));
  assert.ok(patternCovers('https://example.com/*', 'https://example.com/'));
  assert.ok(!patternCovers('https://example.com/*', 'https://a.example.com/'));
});

test('registered match list = granted minus required', () => {
  assert.deepEqual(registeredMatches([...REQ, 'https://b.com/*', 'https://a.com/*', 'https://a.com/*'], REQ), ['https://a.com/*', 'https://b.com/*']);
  assert.deepEqual(registeredMatches(REQ, REQ), []);
  assert.deepEqual(registeredMatches(undefined, REQ), []);
  assert.deepEqual(registeredMatches([...REQ, 'https://*/*', 'http://*/*'], REQ), ['http://*/*', 'https://*/*']);
});

test('static content script matches are excluded from the dynamic script and equal the manifest', () => {
  assert.deepEqual(STATIC_MATCHES, manifest.content_scripts[0].matches);
  assert.ok(manifest.permissions.includes('activeTab'));
  assert.deepEqual(manifest.optional_host_permissions, ['https://*/*', 'http://*/*']);
});

test('accessState', () => {
  const st = (url, granted = REQ) => accessState({ url, granted, required: REQ });
  assert.equal(st('https://www.youtube.com/').state, 'builtin');
  assert.equal(st('https://example.com/x').state, 'needed');
  assert.equal(st('https://example.com/x').pattern, 'https://example.com/*');
  assert.equal(st('https://example.com/x', [...REQ, 'https://example.com/*']).state, 'granted');
  assert.equal(st('http://example.com/x', [...REQ, 'https://example.com/*']).state, 'needed');
  assert.equal(st('https://example.com/x', [...REQ, 'https://*/*', 'http://*/*']).state, 'all');
  assert.equal(st('chrome://extensions').state, 'restricted');
  assert.equal(st(undefined).state, 'unknown');
});

test('popup accessView for each state', () => {
  const v = (state, host = 'example.com') => accessView({ state, host });
  const needed = v('needed');
  assert.deepEqual(needed.buttons, ['enableSite', 'enableAll']);
  assert.equal(needed.labels.enableSite, 'Enable on this site (example.com)');
  assert.equal(needed.labels.enableAll, 'Enable on all sites');
  assert.match(needed.hint, /all websites/);
  assert.equal(v('granted').text, 'Enabled on example.com');
  assert.deepEqual(v('granted').buttons, ['remove']);
  assert.equal(v('all').text, 'Enabled on all sites');
  assert.deepEqual(v('all').buttons, ['remove']);
  assert.deepEqual(v('builtin', 'www.youtube.com').buttons, []);
  assert.match(v('restricted').text, /can't be controlled/);
  assert.deepEqual(v('restricted').buttons, []);
  assert.deepEqual(accessView(undefined).buttons, []);
});

function fakeApi({ origins = [...REQ], registered = false, tabUrl = 'https://example.com/' } = {}) {
  const calls = [];
  return {
    calls,
    permissions: { getAll: async () => ({ origins }) },
    runtime: { getManifest: () => manifest },
    scripting: {
      getRegisteredContentScripts: async () => (registered ? [{ id: SCRIPT_ID }] : []),
      registerContentScripts: async (s) => { calls.push(['register', s]); },
      updateContentScripts: async (s) => { calls.push(['update', s]); },
      unregisterContentScripts: async (o) => { calls.push(['unregister', o]); },
      executeScript: async (o) => { calls.push(['exec', o]); },
    },
    tabs: { get: async (id) => ({ id, url: tabUrl }), query: async () => [{ id: 7, url: tabUrl }] },
  };
}

test('syncRegisteredScripts register / update / unregister / none', async () => {
  let api = fakeApi({ origins: [...REQ, 'https://a.com/*'] });
  assert.equal((await syncRegisteredScripts(api)).action, 'registered');
  const s = api.calls[0][1][0];
  assert.deepEqual(s.matches, ['https://a.com/*']);
  assert.equal(s.id, SCRIPT_ID); assert.equal(s.allFrames, true); assert.equal(s.runAt, 'document_idle'); assert.equal(s.persistAcrossSessions, true);
  assert.deepEqual(s.excludeMatches, STATIC_MATCHES);
  assert.ok(s.js.includes('content/core.js'));
  api = fakeApi({ origins: [...REQ, 'https://a.com/*'], registered: true });
  assert.equal((await syncRegisteredScripts(api)).action, 'updated');
  api = fakeApi({ registered: true });
  assert.equal((await syncRegisteredScripts(api)).action, 'unregistered');
  assert.deepEqual(api.calls[0], ['unregister', { ids: [SCRIPT_ID] }]);
  api = fakeApi();
  assert.equal((await syncRegisteredScripts(api)).action, 'none');
  assert.equal(api.calls.length, 0);
});

test('afterPermissionChange injects into all frames (or not on removal)', async () => {
  let api = fakeApi({ origins: [...REQ, 'https://example.com/*'] });
  const r = await afterPermissionChange(undefined, {}, api);
  assert.ok(r.injected.ok);
  const ex = api.calls.find((c) => c[0] === 'exec')[1];
  assert.deepEqual(ex.target, { tabId: 7, allFrames: true });
  api = fakeApi({ origins: [...REQ, 'https://example.com/*'] });
  assert.equal((await afterPermissionChange(3, { inject: false }, api)).injected, null);
  assert.ok(!api.calls.some((c) => c[0] === 'exec'));
  api = fakeApi({ tabUrl: 'chrome://extensions' });
  assert.equal((await afterPermissionChange(3, {}, api)).injected.ok, false);
});
