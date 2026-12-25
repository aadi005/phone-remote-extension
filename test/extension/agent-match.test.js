import test from 'node:test';
import assert from 'node:assert/strict';
import { rankMatches, orderResults, isRisky, unsaidWord, pagePath } from '../../extension/agent/match.js';

let n = 0;
const item = (label, o = {}) => ({ id: `c${++n}`, role: 'link', label, region: 'main', inView: true, rect: { x: 0, y: n * 10 }, href: '', ...o });
const labels = (list) => list.map((x) => (x.item ?? x).label);

test('ranking: exact, prefix, word overlap, search boost, role', () => {
  const items = [item('Watch the history of jazz'), item('History of art'), item('History'), item('Music')];
  assert.deepEqual(labels(rankMatches(items, 'history')), ['History', 'History of art', 'Watch the history of jazz']);
  const search = [item('Search bar help'), item('Find', { role: 'combobox', search: true })];
  assert.equal(labels(rankMatches(search, 'search bar'))[0], 'Find');
  assert.deepEqual(labels(rankMatches(search, 'find', 'textbox')), ['Find']);
  assert.deepEqual(rankMatches(items, '?!'), []);
});

const at = (y, x = 0) => ({ rect: { x, y } });
const sites = {
  youtube: [[
    item('Home', { region: 'nav', href: 'https://y.test/' }), item('Ad video', { ad: true, heading: true, href: 'https://y.test/watch?v=ad', ...at(50) }),
    item('12:04', { href: 'https://y.test/watch?v=a&pp=1', ...at(100) }), item('First knot', { heading: true, href: 'https://y.test/watch?v=a&pp=2', ...at(100, 300) }),
    item('Knot Channel', { href: 'https://y.test/@knots', ...at(120) }), item('Second knot', { heading: true, href: 'https://y.test/watch?v=b', ...at(200) }),
    item('Third knot', { heading: true, href: 'https://y.test/watch?v=c', ...at(300) }),
  ], ['First knot', 'Second knot', 'Third knot', 'Knot Channel']],
  wikipedia: [[ // no <main>: region "other"
    item('Main page', { region: 'nav', href: 'https://w.test/wiki/Main' }),
    item('Jazz (music)', { region: 'other', heading: true, href: 'https://w.test/wiki/Jazz', ...at(200) }),
    item('Jazz (band)', { region: 'other', heading: true, href: 'https://w.test/wiki/Band', ...at(100) }),
  ], ['Jazz (band)', 'Jazz (music)']],
  github: [[
    item('Star', { role: 'button' }), item('owner/right', { heading: true, href: 'https://g.test/owner/right', ...at(100, 500) }),
    item('owner/left', { heading: true, href: 'https://g.test/owner/left', ...at(100) }), item('TypeScript', { href: 'https://g.test/search?l=ts', ...at(20) }),
  ], ['owner/left', 'owner/right', 'TypeScript']],
  amazon: [[
    item('Sponsored kettle', { ad: true, heading: true, href: 'https://a.test/dp/X' }), item('', { href: 'https://a.test/dp/K1', ...at(100) }),
    item('Steel kettle 1.7 L', { heading: true, href: 'https://a.test/dp/K1', ...at(110) }), item('Glass kettle', { heading: true, href: 'https://a.test/dp/K2', ...at(300) }),
  ], ['Steel kettle 1.7 L', 'Glass kettle']],
};

test('ordinals on YouTube, Wikipedia, GitHub and Amazon-like pages', () => {
  for (const [name, [items, want]] of Object.entries(sites)) assert.deepEqual(labels(orderResults(items)), want, name);
  assert.deepEqual(labels(orderResults(sites.youtube[0], 'video')), ['First knot', 'Second knot', 'Third knot']);
});

test('risky, word guard and page path', () => {
  for (const it of [{ label: 'Buy  now' }, { label: 'Place your order' }, { label: 'x', risky: true }, { label: 'Sign in', secret_submit: true },
    { label: 'B\u200buy' }, { label: 'Ｐｏｓｔ' }, { label: 'Publish' }, { label: 'Reply' }, { label: 'Comment' }, { label: 'Sub\u00adscribe' }]) {
    assert.equal(isRisky(it), true, it.label);
  }
  for (const label of ['Log out', 'Logout', 'Sign out', 'Sign-out', 'Unsubscribe', 'Deactivate account', 'Revoke']) assert.equal(isRisky({ label }), true, label);
  for (const label of ['Buyer guide', 'Sign in', 'Log in', 'Blog outline']) assert.equal(isRisky({ label }), false, label);
  assert.equal(unsaidWord('How to tie a tie!', 'search "how to tie a tie", please'), null);
  assert.equal(unsaidWord('tie evil.com', 'search tie'), 'evil');
  assert.equal(unsaidWord('!!!', 'type !!!'), '');
  assert.equal(pagePath('https://u:p@x.test:8/a/b?token=1#frag'), 'x.test:8/a/b');
  assert.equal(pagePath('data:text/html,secret'), '');
  assert.equal(pagePath('nonsense'), '');
});

test('rankMatches: covered only breaks a tie, so an exact label under a sticky header still ranks first', () => {
  const it = (label, covered) => ({ label, role: 'link', region: 'main', inView: !covered, ...(covered && { covered }) });
  const found = rankMatches([it('Sort by price'), it('Sort', true), it('Sort')], 'sort');
  assert.deepEqual(found.map((m) => [m.item.label, !!m.item.covered]), [['Sort', false], ['Sort', true], ['Sort by price', false]]);
});
