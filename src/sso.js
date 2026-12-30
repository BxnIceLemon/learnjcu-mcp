// Fills a saved password into JCU's single sign-on page, which LearnJCU and
// MyStudent share. The second factor is always left to the user.
const SSO_HOST = 'sso.jcu.edu.au';

// What is on screen, gathered inside the page.
function snapshot() {
  const shown = (sel) => {
    const el = document.querySelector(sel);
    return el && el.offsetParent !== null ? el : null;
  };
  const password = shown('input#idToken2[type=password]');
  return {
    host: location.hostname,
    login: Boolean(password && shown('input#idToken1')),
    empty: password?.value === '',
    otherStep: Boolean(!password && shown('form')),
  };
}

/**
 * Fills the user name and password in a visible sign-in window, once. If the
 * same form comes back empty, JCU refused them: `onRejected` is called and the
 * user takes over, so a wrong password can't lock the account. When a second
 * factor was shown in between, it was that which failed, and the password is
 * kept.
 */
export async function autofill(page, { username, password, onRejected, signal, pollMs = 700 }) {
  let submitted = false;
  let back = 0;
  while (!signal?.aborted) {
    const s = await page.evaluate(snapshot).catch(() => null);
    if (s?.host === SSO_HOST) {
      if (submitted && s.otherStep) return;
      if (submitted) {
        // Twice in a row, so a page caught while it redraws doesn't count.
        back = s.login && s.empty ? back + 1 : 0;
        if (back === 2) {
          await onRejected?.();
          return;
        }
      } else if (s.login) {
        try {
          await page.fill('#idToken1', username, { timeout: 5000 });
          await page.fill('#idToken2', password, { timeout: 5000 });
          submitted = true;
          await page.click('#loginButton_0', { timeout: 5000 });
        } catch {
          // The page changed under us; not submitted means it is tried again.
          if (submitted) return;
        }
      }
    }
    await page.waitForTimeout(pollMs).catch(() => {});
  }
}
