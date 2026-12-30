// Saved passwords and filling them in, with a fake store and a fake page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { savePassword, savedPassword, forgetPassword, setStoreForTests } from '../src/password.js';
import { autofill } from '../src/sso.js';

const at = (over) => ({ host: 'sso.jcu.edu.au', login: false, empty: false, otherStep: false, ...over });
const LOGIN = at({ login: true, empty: true });
const MFA = at({ otherStep: true });

// Shows each screen for two polls, then aborts.
async function play(screens, opts = {}) {
  const queue = screens.flatMap((s) => [s, s]);
  const stop = new AbortController();
  const log = [];
  const page = {
    evaluate: async () => {
      if (queue.length <= 1) stop.abort();
      return queue.shift();
    },
    fill: async (sel, v) => log.push(`${sel}=${v}`),
    click: async (sel) => log.push(sel),
    waitForTimeout: async () => {},
  };
  await autofill(page, { username: 'jc123456', password: 'made-up', signal: stop.signal, ...opts });
  return log;
}
const FILLED = ['#idToken1=jc123456', '#idToken2=made-up', '#loginButton_0'];

test('fills user name and password once, and leaves MFA alone', async () => {
  let rejected = 0;
  // The form coming back after MFA means MFA failed, not the password.
  assert.deepEqual(await play([LOGIN, MFA, LOGIN], { onRejected: () => rejected++ }), FILLED);
  assert.equal(rejected, 0);
});

test('a refused password is reported and not tried again', async () => {
  let rejected = 0;
  assert.deepEqual(await play([LOGIN, at({ login: true }), LOGIN, LOGIN], { onRejected: () => rejected++ }), FILLED);
  assert.equal(rejected, 1);
});

test('the password is never typed into another site', async () => {
  for (const host of ['sso.jcu.edu.au.example.org', 'example.org', 'evil-sso.jcu.edu.au']) {
    assert.deepEqual(await play([{ ...LOGIN, host }]), []);
  }
});

test('passwords are kept per account, and an unreadable store counts as none', async () => {
  const store = new Map();
  after(() => setStoreForTests(async () => { throw new Error('closed'); }));
  setStoreForTests(async (a) => ({
    setPassword: async (p) => void store.set(a, p),
    getPassword: async () => store.get(a) ?? null,
    deletePassword: async () => store.delete(a),
  }));
  await savePassword('one', 'made-up');
  assert.equal(await savedPassword('one'), 'made-up');
  assert.equal(await savedPassword('two'), null);
  assert.equal(await savedPassword(null), null);
  assert.equal(await forgetPassword('one'), true);
  assert.equal(await forgetPassword('one'), false);
  setStoreForTests(async () => { throw new Error('no store'); });
  assert.equal(await savedPassword('one'), null);
  await assert.rejects(savePassword('one', 'x'), /credential store: no store/);
});
