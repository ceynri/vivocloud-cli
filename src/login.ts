import { Cookie, CookieJar } from 'tough-cookie';
import type { Browser, BrowserContext } from 'playwright-core';
import { Fault } from './core.js';
import { ACCOUNT, HOME, ORIGIN, Vivo } from './http.js';
import { SessionStore } from './session.js';

export async function loginJar(context: Pick<BrowserContext, 'cookies'>): Promise<CookieJar> {
  const jar = new CookieJar();
  const url = ORIGIN + ACCOUNT;
  // Only an ephemeral, CLI-created context. Never inspect the user's browser profile.
  for (const item of await context.cookies([url])) {
    const domain = item.domain.replace(/^\./, '');
    if (domain !== 'pc.vivo.com.cn' && domain !== 'vivo.com.cn') continue;
    jar.setCookieSync(
      new Cookie({
        key: item.name,
        value: item.value,
        path: item.path,
        domain,
        hostOnly: !item.domain.startsWith('.'),
        secure: true,
        httpOnly: item.httpOnly,
        expires: item.expires > 0 ? new Date(item.expires * 1000) : 'Infinity',
      }),
      url,
      { ignoreError: true },
    );
  }
  return jar;
}

export async function login(timeoutSeconds: number, store = new SessionStore()) {
  const { chromium } = await import('playwright-core');
  let browser: Browser;
  try {
    browser = await chromium.launch({
      headless: false,
      ...(process.env.VIVOCLOUD_BROWSER
        ? { executablePath: process.env.VIVOCLOUD_BROWSER }
        : { channel: 'chrome' }),
    });
  } catch {
    throw new Fault(
      'LOGIN_FAILED',
      '启动 Chrome 失败。可用 VIVOCLOUD_BROWSER 指定 Chromium 可执行文件路径。',
    );
  }
  try {
    const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 1220, height: 820 } });
    const page = await context.newPage();
    await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 75_000 });
    const landing = page.getByText('使用网页版', { exact: true }).first();
    await landing.click({ timeout: 25000 }).catch(() => {});
    const qr = page.locator('.login-switch').first();
    try {
      await qr.waitFor({ timeout: 20000, state: 'visible' });
      if (
        new URL(page.url()).hostname === 'passport.vivo.com.cn' &&
        (await page.getByText('扫码登录更安全', { exact: true }).first().isVisible())
      ) {
        await qr.click({ timeout: 3000 });
      }
    } catch {
      /* If the page changes, the user can still start QR login manually. */
    }
    process.stderr.write('请在 Chrome 的 vivo 官方窗口完成扫码登录。二维码过期可在窗口中刷新。\n');
    await page.waitForURL(
      (url) =>
        url.origin === ORIGIN &&
        url.pathname.startsWith('/suite') &&
        /^#\/(home|note|record)(?:[/?]|$)/.test(url.hash),
      { waitUntil: 'domcontentloaded', timeout: timeoutSeconds * 1000 },
    );
    const jar = await loginJar(context);
    const account = await new Vivo(jar).connect();
    await store.save(account, jar);
    return { account, loggedIn: true };
  } catch (error) {
    if (error instanceof Fault) throw error;
    if ((error as NodeJS.ErrnoException)?.code) throw error;
    throw new Fault('LOGIN_FAILED', '登录未完成，可能已关闭窗口或等待超时。请再运行 vivocloud login。');
  } finally {
    await browser.close().catch(() => {});
  }
}
