// Fills a username and password, typed in the terminal or saved in the
// credential store, into a sign-in form of JCU. MFA is always left to the user.

/** The site doesn't accept the username or password. */
export class CredentialsRejected extends Error {}

/** JCU's single sign-on page, which LearnJCU and MyStudent share. */
export const JCU_SSO = { host: 'sso.jcu.edu.au', username: '#idToken1', password: 'input#idToken2[type=password]', submit: '#loginButton_0' };
/** StudentFirst's own form. */
export const STUDENTFIRST_FORM = {
  host: 'studentfirst.jcu.edu.sg',
  username: 'form:has(input[type=password]) input[type=text]',
  password: 'form input[type=password]',
  submit: 'form:has(input[type=password]) [type=submit]',
};

const FILLED = 'data-mcp-filled';

// What is on screen, gathered inside the page.
function snapshot([form, mark]) {
  const shown = (sel) => {
    const el = document.querySelector(sel);
    return el && el.offsetParent !== null ? el : null;
  };
  const password = shown(form.password);
  return {
    host: location.hostname,
    login: Boolean(password && shown(form.username)),
    // Not the form that was submitted: a new one, or the same one emptied.
    fresh: Boolean(password && (!password.hasAttribute(mark) || password.value === '')),
    otherStep: Boolean(!password && shown('form')),
  };
}

/**
 * Fills `form` and submits it, once, in whatever page of the sign-in it shows
 * up. Throws CredentialsRejected when the form comes back, so a wrong password
 * can't lock the account; when a second factor was shown in between, it was
 * that which failed, and the user carries on.
 */
export async function autofill(page, form, { username, password, signal, pollMs = 700 }) {
  let submitted = false;
  let back = 0;
  while (!signal?.aborted) {
    const s = await page.evaluate(snapshot, [form, FILLED]).catch(() => null);
    if (s?.host === form.host) {
      if (submitted && s.otherStep) return;
      if (submitted) {
        // Twice in a row, so a page caught while it redraws doesn't count.
        back = s.login && s.fresh ? back + 1 : 0;
        if (back === 2) throw new CredentialsRejected('The username or password was not accepted.');
      } else if (s.login) {
        try {
          const field = page.locator(form.password).first();
          await page.locator(form.username).first().fill(username, { timeout: 5000 });
          await field.fill(password, { timeout: 5000 });
          await field.evaluate((el, mark) => el.setAttribute(mark, ''), FILLED);
          submitted = true;
          await page.locator(form.submit).first().click({ timeout: 5000 });
        } catch {
          // The page changed under us; not submitted means it is tried again.
          if (submitted) return;
        }
      }
    }
    await page.waitForTimeout(pollMs).catch(() => {});
  }
}
