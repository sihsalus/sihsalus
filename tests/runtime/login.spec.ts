import { expect, test, type Browser } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

// Temporary diagnosis: enters many times, right after the backend becomes
// ready and later, and writes down which request was refused and by whom.
const fixture = JSON.parse(fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'fixture.json'), 'utf8'));
const initial = process.env.SMOKE_INITIAL_PASSWORD!;
const replacement = process.env.SMOKE_REPLACEMENT_PASSWORD!;
const pass = Number(process.env.LOGIN_PASS ?? '1');
const homeUrl = /\/openmrs\/spa\/home(?:[/?#]|$)/;

if (fixture.baseURL !== 'http://127.0.0.1' || fixture.mode !== 'keycloak') {
  throw new Error('This check only accepts its isolated loopback fixture');
}

async function enter(browser: Browser, name: string, isFirst: boolean) {
  const context = await browser.newContext({ baseURL: 'http://127.0.0.1' });
  const page = await context.newPage();
  const started = Date.now();
  const at = () => Date.now() - started;
  const calls: string[] = [];
  const refused: unknown[] = [];
  const errors: string[] = [];
  const isStatic = (url: string) => /\.(js|css|woff2?|json|svg|png|ico|webmanifest)$/.test(new URL(url).pathname);

  page.on('pageerror', (error) => errors.push(`${at()} ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(`${at()} console ${message.text().slice(0, 200)}`);
  });
  page.on('response', async (response) => {
    const { pathname } = new URL(response.url());
    if (!isStatic(response.url())) calls.push(`${at()} ${response.request().method()} ${pathname} ${response.status()}`);
    if (response.status() >= 500) {
      refused.push({
        at: at(),
        pathname,
        status: response.status(),
        server: response.headers()['server'],
        retryAfter: response.headers()['retry-after'],
        body: (await response.text().catch(() => '')).slice(0, 160),
      });
    }
  });
  page.on('requestfailed', (request) => {
    const { pathname } = new URL(request.url());
    if (!isStatic(request.url())) calls.push(`${at()} ${request.method()} ${pathname} ${request.failure()?.errorText}`);
  });

  let entered = false;
  let banner = false;
  let chosePlace = false;
  try {
    if (isFirst) calls.push(`${at()} anonymous session ${(await context.request.get('/openmrs/ws/rest/v1/session')).status()}`);
    await page.goto('/openmrs/spa/login');
    await expect(page).toHaveURL(/\/keycloak\/realms\/openmrs\//);
    await page.locator('#username').fill('admin');
    await page.locator('#password').fill(isFirst && pass === 1 ? initial : replacement);
    await page.locator('#kc-login').click();
    if (isFirst && pass === 1) {
      await page.locator('#password-new').fill(replacement);
      await page.locator('#password-confirm').fill(replacement);
      await page.locator('form [type="submit"]').click();
    }
    await page.waitForURL((url) => url.pathname.startsWith('/openmrs/'), { timeout: 60_000 });
    await page.waitForURL(homeUrl, { timeout: 30_000 }).catch(async () => {
      const place = page.getByRole('radio').first();
      const id = await place.getAttribute('id', { timeout: 5_000 });
      await page.locator(`label[for=${JSON.stringify(id)}]`).click();
      await page.locator('form [type="submit"]').click();
      chosePlace = true;
      await page.waitForURL(homeUrl, { timeout: 30_000 });
    });
    entered = true;
    banner = await page
      .getByRole('banner')
      .first()
      .waitFor({ state: 'visible', timeout: 20_000 })
      .then(() => true)
      .catch(() => false);
  } catch (error) {
    errors.push(`${at()} test ${String(error).slice(0, 300)}`);
  }
  await page.waitForTimeout(1_000);
  // The daily check only ever failed in the login that has to choose a place, so the next one has to as well.
  const current = await context.request
    .get('/openmrs/ws/rest/v1/session')
    .then((response) => response.json())
    .catch(() => undefined);
  const forgotten = current?.user?.uuid
    ? (
        await context.request.post(`/openmrs/ws/rest/v1/user/${current.user.uuid}`, { data: { userProperties: {} } })
      ).status()
    : 'no user';
  const isGood = entered && banner && !refused.length && !errors.some((text) => !text.includes(' console '));
  console.log(
    `LOGIN ${JSON.stringify({ name, startedAt: new Date(started).toISOString(), isGood: isGood ? 'yes' : 'no', entered: entered ? 'yes' : 'no', banner: banner ? 'yes' : 'no', chosePlace: chosePlace ? 'yes' : 'no', forgotten, took: at(), refused, errors: isGood ? errors.length : errors, calls: isGood && !isFirst ? calls.length : calls })}`,
  );
  await context.close();
  return isGood;
}

test('entering through Keycloak', async ({ browser }) => {
  test.setTimeout(1_500_000);
  const results: Record<string, string> = {};
  for (let turn = 1; turn <= 25; turn++) {
    const name = `${pass}.${turn}`;
    results[name] = (await enter(browser, name, turn === 1)) ? 'good' : 'bad';
  }
  console.log(`SUMMARY ${JSON.stringify(results)}`);
});
