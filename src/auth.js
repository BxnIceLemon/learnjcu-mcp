// Sign-in flows shared by the CLIs and the MCP server. Each login first tries
// a silent refresh in a hidden window (the browser profile usually still has
// the JCU sign-in state). Otherwise it signs in with the username and password
// saved in the system's credential store (src/password.js), which are filled
// into the site's form in a window of the default browser (src/sso.js); there
// the user only completes MFA. With nothing saved, or when they are refused,
// the result says needsCredentials: the user types them in a terminal, never
// in the browser, and they are saved once they have worked. StudentFirst has
// its own username and password, saved apart, and no MFA, so its silent
// refresh uses them too.
import { BASE_URL, MYSTUDENT_BASE, MYSTUDENT_HOST, MYSTUDENT_LOGON_URL, STUDENTFIRST_BASE, STUDENTFIRST_HOST } from './config.js';
import { saveSession, loadSession, siteCookies, cookiesFor, bbRouterField } from './session.js';
import {
  sessionFile,
  currentAccount,
  accountExists,
  listAccounts,
  withAccount,
  isPending,
  startNewAccount,
  finishNewAccount,
  discardNewAccount,
} from './accounts.js';
import { launch, waitFor, plainCookies, chooseBrowser, hasDisplay, LOGIN_TIMEOUT_MS } from './browser.js';
import { autofill, CredentialsRejected, JCU_SSO, STUDENTFIRST_FORM } from './sso.js';
import { saveCredentials, savedCredentials, forgetCredentials } from './password.js';

const SILENT_TIMEOUT_MS = 20 * 1000;
export const PASSWORD_REJECTED = 'The saved username or password was refused, so they were deleted.';
/** What to type where, for the prompts. */
export const passwordLabel = (service) => (service === 'studentfirst' ? 'StudentFirst' : 'JCU');
// LearnJCU and MyStudent share one sign-in; StudentFirst has its own.
const credentialKey = (service, account) => account && (service === 'studentfirst' ? `${account}/studentfirst` : account);
/** Deletes what is saved for an account. Resolves to whether there was anything. */
export async function forgetAll(account) {
  const done = [await forgetCredentials(account), await forgetCredentials(credentialKey('studentfirst', account))];
  return done.some(Boolean);
}
const FALLBACK_TTL_MS = 3 * 60 * 60 * 1000;

const sameName = (a, b) => String(a ?? '').trim().toLowerCase().replace(/\s+/g, ' ') === String(b ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

// A cookie's expiry as an ISO date, or `fallbackMs` from now for a session cookie.
function cookieExpiry(cookies, name, fallbackMs) {
  const c = cookies.find((k) => k.name === name);
  return new Date(c?.expires > 0 ? c.expires * 1000 : Date.now() + fallbackMs).toISOString();
}

const services = {
  learnjcu: {
    label: 'LearnJCU',
    form: JCU_SSO,
    startUrl: `${BASE_URL}/ultra`,
    async check(context) {
      const r = await context.request.get(`${BASE_URL}/learn/api/public/v1/users/me`, {
        headers: { Accept: 'application/json' },
        failOnStatusCode: false,
      });
      return r.ok() ? r.json() : null;
    },
    async save(context, user) {
      // An account's folder only ever holds that person's sign-in.
      const account = currentAccount();
      const before = loadSession()?.userName;
      if (!isPending(account) && before && user.userName && before !== user.userName) {
        throw new Error(
          `Signed in as ${user.userName}, but this is the sign-in for account ${account}. ` +
            `Nothing was saved. To add ${user.userName}, sign in as a new account (--new-account, or newAccount: true).`,
        );
      }
      const cookies = siteCookies(await context.cookies());
      const expiresSec = Number(bbRouterField(cookies, 'expires'));
      const expiresAt = new Date(expiresSec > 0 ? expiresSec * 1000 : Date.now() + FALLBACK_TTL_MS).toISOString();
      saveSession(
        {
          cookies: plainCookies(cookies),
          xsrf: bbRouterField(cookies, 'xsrf') ?? null,
          userId: user.id,
          userName: user.userName,
          displayName: [user.name?.given, user.name?.family].filter(Boolean).join(' ') || user.userName,
          savedAt: new Date().toISOString(),
          expiresAt,
        },
        sessionFile('learnjcu'),
      );
      return { userName: user.userName, expiresAt };
    },
  },

  // MyStudent signs in through JCU's single sign-on. Its CiAnywhere.Auth
  // cookie lasts several days, and the browser profile usually still has the
  // single sign-on session after that.
  mystudent: {
    label: 'MyStudent',
    form: JCU_SSO,
    startUrl: MYSTUDENT_LOGON_URL,
    async prepare(page) {
      // The log-on page offers "Log on using JCU SSO"; take it.
      await page.click('#BtnSaml', { timeout: 8000 });
    },
    async check(context) {
      const r = await context.request.post(`${MYSTUDENT_BASE}/Workplace/FrontOffice/GetWorkplaceData`, {
        data: { CachedAt: '', RequestData: {} },
        headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
        failOnStatusCode: false,
        maxRedirects: 0,
      });
      if (!r.ok()) return null;
      const body = await r.json().catch(() => null);
      return body?.Data?.Workplaces?.length ? body.Data : null;
    },
    async save(context) {
      const cookies = cookiesFor(await context.cookies(), MYSTUDENT_HOST);
      const expiresAt = cookieExpiry(cookies, 'CiAnywhere.Auth', 8 * 60 * 60 * 1000);
      saveSession({ cookies: plainCookies(cookies), savedAt: new Date().toISOString(), expiresAt }, sessionFile('mystudent'));
      return { expiresAt };
    },
  },

  // StudentFirst has its own username and password, not JCU's single sign-on.
  studentfirst: {
    label: 'StudentFirst',
    form: STUDENTFIRST_FORM,
    noMfa: true,
    startUrl: `${STUDENTFIRST_BASE}/`,
    async check(context) {
      for (const page of context.pages()) {
        const u = new URL(page.url());
        if (u.host !== STUDENTFIRST_HOST || !/\/faces\/main\.xhtml$/.test(u.pathname) || !u.searchParams.get('jakarta.faces.Token')) continue;
        const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
        const name = text.match(/Welcome\s+([^\n]+)/)?.[1]?.trim();
        if (name) return { token: u.searchParams.get('jakarta.faces.Token'), name };
      }
      return null;
    },
    async save(context, found) {
      // An account's folder only ever holds that person's sign-in.
      const learn = loadSession();
      if (learn?.displayName && !sameName(learn.displayName, found.name)) {
        throw new Error(
          `Signed in to StudentFirst as ${found.name}, but account ${currentAccount()} belongs to ${learn.displayName}. Nothing was saved.`,
        );
      }
      const cookies = cookiesFor(await context.cookies(), STUDENTFIRST_HOST);
      saveSession(
        { cookies: plainCookies(cookies), token: found.token, displayName: found.name, savedAt: new Date().toISOString() },
        sessionFile('studentfirst'),
      );
      return { displayName: found.name };
    },
  },
};

async function attempt(svc, { headless, timeoutMs, onOpen, credentials }) {
  const { context, browser } = await launch({ headless });
  const stop = new AbortController();
  let failed;
  try {
    const page = context.pages()[0] ?? (await context.newPage());
    await page.goto(svc.startUrl, { waitUntil: 'domcontentloaded' }).catch(() => {});
    svc.prepare?.(page).catch(() => {});
    if (!headless) onOpen?.(browser);
    if (credentials) {
      autofill(page, svc.form, { ...credentials, signal: stop.signal }).catch((e) => {
        if (e instanceof CredentialsRejected) failed = e;
      });
    }
    const result = await waitFor(context, () => svc.check(context), timeoutMs, () => failed);
    if (failed) throw failed;
    if (!result) return { ok: false, browser };
    return { ok: true, browser, saved: await svc.save(context, result) };
  } finally {
    stop.abort();
    await context.close().catch(() => {});
  }
}

/**
 * Signs in to "learnjcu", "mystudent" or "studentfirst".
 * - silent: try a hidden window first (default true)
 * - interactive: sign in with the username and password if silent fails (default true)
 * - credentials: { username, password } the user just typed; otherwise the
 *   account's saved ones are used
 * Resolves to { signedIn, mode, browser, ... }, with needsCredentials when the
 * user has to type their username and password (none saved, or refused); never
 * throws for a login that simply wasn't completed.
 */
export async function login(service, { silent = true, interactive = true, timeoutMs = LOGIN_TIMEOUT_MS, onOpen, credentials } = {}) {
  const svc = services[service];
  if (!svc) throw new Error(`Unknown service "${service}"`);
  const chosen = chooseBrowser();
  const browserInfo = { name: chosen.name, source: chosen.source, note: chosen.note };

  const key = credentialKey(service, currentAccount());
  const refused = async (e, mode) => {
    if (!credentials) await forgetCredentials(key).catch(() => {});
    return { signedIn: false, service, mode, needsCredentials: true, passwordRejected: !credentials, browser: browserInfo, reason: e.message };
  };

  if (silent) {
    // Saved credentials are only used here where there is no MFA: elsewhere
    // they could ask for a second factor nobody is expecting.
    const saved = svc.noMfa ? await savedCredentials(key) : null;
    try {
      const r = await attempt(svc, { headless: true, timeoutMs: SILENT_TIMEOUT_MS, credentials: saved });
      if (r.ok) return { signedIn: true, service, mode: 'silent', browser: browserInfo, ...r.saved };
    } catch (e) {
      if (e instanceof CredentialsRejected) return refused(e, 'silent');
    }
  }
  if (!interactive) {
    return { signedIn: false, service, needsUser: true, browser: browserInfo };
  }
  const creds = credentials ?? (await savedCredentials(key));
  if (!creds) {
    return { signedIn: false, service, needsCredentials: true, browser: browserInfo, reason: `No ${passwordLabel(service)} username and password are saved for this account.` };
  }
  if (!hasDisplay()) {
    return {
      signedIn: false,
      service,
      needsUser: true,
      browser: browserInfo,
      reason: 'There is no display to open a sign-in window on. Sign in on a computer with a screen, then copy the account folder (~/.learnjcu-mcp/accounts/<name>) here.',
    };
  }
  try {
    const r = await attempt(svc, { headless: false, timeoutMs, onOpen, credentials: creds });
    if (r.ok) return { signedIn: true, service, mode: 'interactive', browser: browserInfo, ...r.saved };
  } catch (e) {
    if (!(e instanceof CredentialsRejected)) throw e;
    return refused(e, 'interactive');
  }
  return { signedIn: false, service, mode: 'interactive', browser: browserInfo, reason: 'Sign-in was not completed (timed out or the window was closed).' };
}

/**
 * Signs in for one account. Without `account`, the current account is used
 * (AccountChoiceError when several are saved and none was chosen). With
 * `newAccount`, or when no account is saved yet, a new person signs in to
 * LearnJCU with a fresh browser profile and the account is named after their
 * LearnJCU username. Credentials that worked are saved for the account.
 * Resolves like login(), plus `account`.
 */
export async function loginAccount(service, { account, newAccount = false, ...opts } = {}) {
  if (account && !accountExists(account)) {
    throw new Error(`No saved account "${account}". Saved: ${listAccounts().join(', ') || 'none'}. To add one, sign in as a new account.`);
  }
  if (service !== 'learnjcu' && (newAccount || (!account && listAccounts().length === 0))) {
    // Accounts are named after the LearnJCU user, so they start there.
    throw new Error(`Sign in to LearnJCU first (learnjcu_login, or \`npm run login\`); that saves the account, then sign in to ${LABELS[service]} for it.`);
  }
  if (newAccount || (!account && listAccounts().length === 0)) {
    if (!opts.credentials) return { signedIn: false, service, needsCredentials: true, reason: 'A new account needs its JCU username and password.' };
    const pending = startNewAccount();
    try {
      // A fresh profile has nothing to refresh silently.
      const r = await withAccount(pending, () => login('learnjcu', { ...opts, silent: false }));
      if (!r.signedIn) {
        discardNewAccount(pending);
        return r;
      }
      const name = finishNewAccount(pending, r.userName);
      return { ...r, ...(await keepCredentials(service, name, opts.credentials)), account: name, newAccount: true };
    } catch (e) {
      discardNewAccount(pending);
      throw e;
    }
  }
  const name = account ?? currentAccount();
  const r = await withAccount(name, () => login(service, opts));
  return { ...r, ...(r.signedIn && opts.credentials ? await keepCredentials(service, name, opts.credentials) : {}), account: name };
}

// The sign-in worked, so a store that can't save is reported, not thrown.
async function keepCredentials(service, account, credentials) {
  try {
    await saveCredentials(credentialKey(service, account), credentials);
    return { credentialsSaved: true };
  } catch (e) {
    return { credentialsSaved: false, saveError: e.message };
  }
}

export const LABELS = Object.fromEntries(Object.entries(services).map(([k, v]) => [k, v.label]));
