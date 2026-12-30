// Saved credentials and filling them in, with a fake store and a fake page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-password-test-'));
process.env.LEARNJCU_MCP_HOME = home;
after(() => fs.rmSync(home, { recursive: true, force: true }));
const { saveCredentials, savedCredentials, forgetCredentials, setStoreForTests } = await import('../src/password.js');
const { loginAccount } = await import('../src/auth.js');
const { autofill, CredentialsRejected, JCU_SSO, STUDENTFIRST_FORM } = await import('../src/sso.js');

const SERVICES = ['learnjcu', 'mystudent', 'studentfirst'];

// Shows each screen for two polls, then aborts.
async function play(form, screens) {
  const queue = screens.flatMap((s) => [s, s]);
  const stop = new AbortController();
  const log = [];
  const page = {
    evaluate: async () => {
      if (queue.length <= 1) stop.abort();
      return queue.shift();
    },
    locator: (sel) => ({
      first: () => ({
        fill: async (v) => log.push(`${sel}=${v}`),
        click: async () => log.push(sel),
        evaluate: async () => {},
      }),
    }),
    waitForTimeout: async () => {},
  };
  await autofill(page, form, { username: 'jc123456', password: 'made-up', signal: stop.signal });
  return log;
}

for (const [name, form] of [['JCU single sign-on', JCU_SSO], ['StudentFirst', STUDENTFIRST_FORM]]) {
  const at = (over) => ({ host: form.host, login: false, fresh: false, otherStep: false, ...over });
  const LOGIN = at({ login: true, fresh: true });
  const FILLED = [`${form.username}=jc123456`, `${form.password}=made-up`, form.submit];

  test(`${name}: fills username and password once, and leaves MFA alone`, async () => {
    // The form coming back after MFA means MFA failed, not the password.
    assert.deepEqual(await play(form, [LOGIN, at({ login: true }), at({ otherStep: true }), LOGIN, LOGIN]), FILLED);
  });

  test(`${name}: a refused password ends the sign-in after one try`, async () => {
    await assert.rejects(play(form, [LOGIN, at({ login: true }), LOGIN, LOGIN]), CredentialsRejected);
  });

  test(`${name}: the password is never typed into another site`, async () => {
    for (const host of [`${form.host}.example.org`, 'example.org', `evil-${form.host}`]) {
      assert.deepEqual(await play(form, [{ ...LOGIN, host }]), []);
    }
  });
}

function fakeStore() {
  const store = new Map();
  setStoreForTests(async (key) => ({
    setPassword: async (p) => void store.set(key, p),
    getPassword: async () => store.get(key) ?? null,
    deletePassword: async () => store.delete(key),
  }));
  return store;
}
const broken = async () => {
  throw new Error('no store');
};
after(() => setStoreForTests(broken));

test('credentials are kept per account, and an unreadable store counts as none', async () => {
  fakeStore();
  const c = { username: 'someone', password: 'pä ss"1\\' };
  await saveCredentials('one', c);
  assert.deepEqual(await savedCredentials('one'), c);
  assert.equal(await savedCredentials('two'), null);
  assert.equal(await savedCredentials(null), null);
  assert.equal(await forgetCredentials('one'), true);
  assert.equal(await forgetCredentials('one'), false);
  setStoreForTests(broken);
  assert.equal(await savedCredentials('one'), null);
  await assert.rejects(saveCredentials('one', c), /credential store: no store/);
});

test('without saved credentials no browser opens: they have to be typed in the terminal', async () => {
  fakeStore();
  fs.mkdirSync(path.join(home, 'accounts', 'ab12cd'), { recursive: true });
  for (const service of SERVICES) {
    const r = await loginAccount(service, { account: 'ab12cd', silent: false, onOpen: () => assert.fail('opened a window') });
    assert.equal(r.signedIn, false);
    assert.equal(r.needsCredentials, true);
  }
  assert.equal((await loginAccount(SERVICES[0], { newAccount: true })).needsCredentials, true);
  assert.deepEqual(fs.readdirSync(path.join(home, 'accounts')), ['ab12cd'], 'no half-made account is left behind');
  assert.ok(!fs.existsSync(path.join(home, 'accounts', 'ab12cd', 'browser-profile')));
});
