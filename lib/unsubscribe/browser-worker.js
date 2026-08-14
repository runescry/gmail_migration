// Playwright-based fallback for multi-step web unsubscribe flows.
const fs = require('fs');
const path = require('path');
const ulog = require('../unsubscribe-logger');

const SCREENSHOT_DIR = path.join(__dirname, '..', '..', 'unsubscribe-screenshots');
const MAX_CLICKS = 3;
const TIMEOUT_MS = 30000;

const CLICK_TEXT_RE =
  /unsubscribe|confirm|opt[\s-]?out|remove\s+me|yes,?\s*unsubscribe|save\s+preferences/i;
const CAPTCHA_RE = /captcha|verify you are human|robot|recaptcha|hcaptcha/i;
const LOGIN_RE = /sign in|log in|login required|authenticate/i;
const SUCCESS_RE = /unsubscribed|removed from|opted out|preferences updated|successfully/i;

let playwrightModule = null;

async function getPlaywright() {
  if (!playwrightModule) {
    try {
      playwrightModule = require('playwright');
    } catch {
      throw new Error('Playwright is not installed. Run: npm install && npx playwright install chromium');
    }
  }
  return playwrightModule;
}

function ensureScreenshotDir() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
}

async function runBrowserUnsubscribe(url) {
  ensureScreenshotDir();
  const slug = Buffer.from(url).toString('base64url').slice(0, 24);
  const screenshotPath = path.join(SCREENSHOT_DIR, `${Date.now()}-${slug}.png`);

  let browser;
  try {
    const { chromium } = await getPlaywright();
    browser = await chromium.launch({ headless: true });
    const context = await browser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    });
    const page = await context.newPage();
    page.setDefaultTimeout(TIMEOUT_MS);

    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: TIMEOUT_MS });
    const clicks = [];

    for (let step = 0; step < MAX_CLICKS; step++) {
      const bodyText = await page.innerText('body').catch(() => '');
      const pageUrl = page.url();

      if (CAPTCHA_RE.test(bodyText) || (await page.locator('iframe[src*="captcha"]').count()) > 0) {
        await page.screenshot({ path: screenshotPath, fullPage: true });
        return {
          status: 'manual_required',
          message: 'Captcha detected — complete manually',
          screenshot: screenshotPath,
          finalUrl: pageUrl,
          clicks,
        };
      }
      if (LOGIN_RE.test(bodyText)) {
        await page.screenshot({ path: screenshotPath, fullPage: true });
        return {
          status: 'manual_required',
          message: 'Login required — complete manually',
          screenshot: screenshotPath,
          finalUrl: pageUrl,
          clicks,
        };
      }
      if (SUCCESS_RE.test(bodyText)) {
        await page.screenshot({ path: screenshotPath, fullPage: true });
        return {
          status: 'success',
          message: 'Unsubscribe confirmed',
          screenshot: screenshotPath,
          finalUrl: pageUrl,
          clicks,
        };
      }

      const candidates = page.locator('a, button, input[type=submit], [role=button]');
      const count = await candidates.count();
      let clicked = false;

      for (let i = 0; i < count; i++) {
        const el = candidates.nth(i);
        const text = ((await el.innerText().catch(() => '')) + ' ' + (await el.getAttribute('value').catch(() => ''))).trim();
        const href = (await el.getAttribute('href').catch(() => '')) || '';
        if (!CLICK_TEXT_RE.test(text) && !CLICK_TEXT_RE.test(href)) continue;
        try {
          await el.click({ timeout: 5000 });
          clicks.push({ text: text.slice(0, 80), href: href.slice(0, 120) });
          clicked = true;
          await page.waitForLoadState('domcontentloaded').catch(() => {});
          await page.waitForTimeout(1500);
          break;
        } catch {
          // try next candidate
        }
      }

      if (!clicked) break;
    }

    const finalText = await page.innerText('body').catch(() => '');
    await page.screenshot({ path: screenshotPath, fullPage: true });
    const finalUrl = page.url();

    if (SUCCESS_RE.test(finalText)) {
      ulog.info('Browser unsubscribe success', { url, finalUrl, clicks });
      return {
        status: 'success',
        message: 'Unsubscribe flow completed',
        screenshot: screenshotPath,
        finalUrl,
        clicks,
        pageSnippet: finalText.slice(0, 300),
      };
    }

    ulog.warn('Browser unsubscribe inconclusive', { url, finalUrl, clicks });
    return {
      status: 'failed',
      message: 'Could not confirm unsubscribe — check screenshot',
      screenshot: screenshotPath,
      finalUrl,
      clicks,
      pageSnippet: finalText.slice(0, 300),
    };
  } catch (e) {
    ulog.error('Browser unsubscribe error', { url, error: e.message });
    return { status: 'failed', message: e.message, screenshot: fs.existsSync(screenshotPath) ? screenshotPath : null };
  } finally {
    if (browser) await browser.close().catch(() => {});
  }
}

module.exports = { runBrowserUnsubscribe, SCREENSHOT_DIR };
