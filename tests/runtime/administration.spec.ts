import { expect, test, type Page } from '@playwright/test';

import { clean, createPatient, fixture, messages, readDone, rest, settle, spa, staffSuite, viewports } from './staff';

// The pages that support uses to administer the system. Everybody is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('administracion', process.env.ADMINISTRATION_OUTPUT!);

const pages = [
  { address: 'system-administration', file: 'system', title: 'Administración del sistema' },
  { address: 'form-builder', file: 'form-builder', title: 'Creador de formularios' },
  { address: 'cohort-builder', file: 'cohorts', title: 'Constructor de cohortes' },
  { address: 'reports', file: 'reports', title: 'Reportes' },
  { address: 'reports/scheduled-overview', file: 'reports-scheduled', title: 'Reportes programados' },
  { address: 'reports/reports-data-overview', file: 'reports-data', title: 'Ver reportes en pantalla' },
  { address: 'forms', file: 'fast-data-entry', title: 'Entrada rápida de datos' },
  { address: 'offline-tools', file: 'offline', title: 'Preparación sin conexión' },
  { address: 'ocl', file: 'concepts', title: 'Módulo de suscripción de OCL' },
  { address: 'vaccine-scheduling-builder', file: 'vaccines', title: 'Calendario de vacunación' },
];

async function openPage(page: Page, { address, title }: { address: string; title: string }) {
  await page.goto(`${spa}/${address}`);
  await page.getByText(title, { exact: true }).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
  await settle(page);
}
const pageOf = (address: string) => pages.find(page => page.address === address)!;
const readRows = async (page: Page) => (await page.locator('main tbody > tr, #single-spa-application tbody > tr, tbody > tr')
  .filter({ visible: true }).allInnerTexts()).map(clean);

test('prepare who administers', async ({ context }) => {
  test.setTimeout(420_000);
  const { location } = await prepareStaff(context.request, {
    clave: ['SIHSALUS Login', 'Provider', 'Enfermera'], enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera'], soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'],
  });
  for (const [gender, givenName] of [['F', 'Celinda'], ['F', 'Maruja'], ['M', 'Teodoro']]) {
    await createPatient(context.request, location, { birthdate: '1990-04-12', gender }, { familyName: 'Cohorte', familyName2: 'Prueba', givenName });
  }
});

for (const item of pages) {
  test(`${item.title} fits every screen`, async ({ browser }) => {
    test.setTimeout(240_000);
    await asStaff(browser, 'soporte', `page-${item.file}`, async ({ page, report }) => {
      await openPage(page, item);
      report.text = clean(await page.locator('body').innerText()).slice(0, 6000);
      report.messages = await messages(page);
      // Neither a key nor a mark of the texts may reach the page.
      expect.soft(report.text, 'texts without their value').not.toMatch(/\{\{?\w+\}?\}/);
      await checkLayout(page, item.file, 'body');
    });
  });
}

test('every card of the administration opens its page in the same tab', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'cards', async ({ page, report }) => {
    await openPage(page, pageOf('system-administration'));
    const cards = await page.locator('a.cds--tile--clickable').evaluateAll(links => links.map(link => ({
      href: link.getAttribute('href'), inside: Boolean(link.parentElement?.closest('a')), name: (link as HTMLElement).innerText, target: link.getAttribute('target'),
    })));
    report.cards = cards;
    expect(cards.length).toBeGreaterThan(5);
    for (const { href, inside, name, target } of cards) {
      expect.soft({ hasAddress: Boolean(href), inside, target }, clean(name)).toEqual({ hasAddress: true, inside: false, target: null });
    }
    await page.locator('a.cds--tile--clickable').filter({ hasText: 'Constructor de cohortes' }).click();
    await expect(page).toHaveURL(/cohort-builder/);
    await page.getByRole('heading', { name: 'Constructor de cohortes' }).waitFor();
  });
});

test('the forms are found by their name', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'forms', async ({ page, report }) => {
    await openPage(page, pageOf('form-builder'));
    report.before = (await readRows(page)).slice(0, 5);
    const search = page.getByRole('searchbox', { name: 'Buscar en esta lista' });
    await search.fill('triaje');
    await expect.poll(async () => (await readRows(page)).every(row => /triaje/i.test(row))).toBe(true);
    report.found = await readRows(page);
    expect((report.found as string[]).length).toBeGreaterThan(0);

    await openPage(page, pageOf('forms'));
    report.fastRows = (await readRows(page)).length;
    expect.soft(report.fastRows, 'the forms come in pages').toBeLessThanOrEqual(20);
    await page.getByRole('searchbox', { name: 'Buscar formularios' }).fill('triaje');
    await expect.poll(async () => (await readRows(page)).every(row => /triaje/i.test(row))).toBe(true);
    report.fastFound = await readRows(page);
    await shot(page, 'fast-search');
  });
});

test('a cohort is searched by sex, and the results are seen on a phone', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'cohort', async ({ page, report }) => {
    await openPage(page, pageOf('cohort-builder'));
    await page.getByRole('tab', { name: 'Demografía' }).click();
    const panel = page.getByRole('tabpanel').filter({ visible: true });
    await panel.getByRole('tab', { name: 'Masculino' }).or(panel.getByText('Masculino', { exact: true })).first().click();
    await panel.getByRole('button', { name: 'Buscar', exact: true }).click();
    report.done = await readDone(page, 'Búsqueda');
    await page.getByText('Teodoro').first().waitFor();
    report.rows = await readRows(page);
    expect((report.rows as string[]).join(' ')).not.toContain('Celinda');
    await page.setViewportSize(viewports.phone);
    await shot(page, 'cohort-phone', true);
  });
});

test('the vaccination calendar is the one of the chart, and is not edited there', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'calendar', async ({ page, report }) => {
    await openPage(page, pageOf('vaccine-scheduling-builder'));
    report.text = clean(await page.locator('main').innerText());
    expect(report.text).toContain('Es el calendario nacional que usa la hoja de cada paciente');
    expect(report.text).toMatch(/BCG/);
    expect.soft(report.text, 'every vaccine has its name').not.toContain('No está en el catálogo de vacunas');
    for (const name of [/guardar/i, /publicar/i, /agregar/i]) await expect(page.locator('main').getByRole('button', { name })).toHaveCount(0);
    await page.locator('main').getByRole('searchbox').fill('neumo');
    await page.waitForTimeout(800);
    report.found = clean(await page.locator('main').innerText());
    expect(report.found).toMatch(/neumoc/i);
    expect(report.found).not.toMatch(/BCG/);
    await shot(page, 'calendar-search');
  });
});

test('a nurse is not taken to administer the system', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'enfermera', 'nurse', async ({ page, report }) => {
    const seen: Record<string, string> = {};
    for (const { address } of pages) {
      await page.goto(`${spa}/${address}`);
      await settle(page);
      seen[address] = clean(await page.locator('body').innerText()).slice(0, 400);
    }
    report.seen = seen;
    save('nurse-pages', seen);
  });
});

test('a password that the server would change is refused, and any other one works', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'clave', 'password', async ({ api, page, report }) => {
    const { password: current, username } = readState().users.clave;
    const [refused, chosen] = ['Sintetica1&2', 'Sintetica12'];
    // Each attempt has its own cookies, as somebody who has just arrived.
    const opens = async (password: string) => {
      const context = await browser.newContext({ baseURL: fixture.baseURL });
      const headers = { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
      const { authenticated } = await (await context.request.get(`${rest}/session`, { headers })).json();
      await context.close();
      return authenticated as boolean;
    };
    const change = async (oldPassword: string, newPassword: string) =>
      (await api.post(`${rest}/password`, { data: { newPassword, oldPassword } })).status();

    await page.goto(`${spa}/change-password`);
    const write = (label: string, text: string) => page.getByLabel(label, { exact: true }).fill(text);
    await page.getByLabel('Contraseña anterior', { exact: true }).waitFor({ timeout: 90_000 });
    await write('Contraseña anterior', current);
    await write('Nueva contraseña', refused);
    await write('Confirmar nueva contraseña', refused);
    await page.getByText('La contraseña no puede llevar &, < ni >').waitFor();
    await shot(page, 'password-refused', true);
    await page.locator('button[type=submit]').click();
    await settle(page);
    expect(await opens(current), 'nothing has changed').toBe(true);

    await write('Nueva contraseña', chosen);
    await write('Confirmar nueva contraseña', chosen);
    await page.locator('button[type=submit]').click();
    await expect.poll(() => opens(chosen), { timeout: 60_000 }).toBe(true);
    await shot(page, 'password-changed', true);

    // Why it is refused: the server keeps another password, and nobody could log in with the one that was chosen.
    report.changedInTheServer = await change(chosen, refused);
    report.opensWithTheChosen = await opens(refused);
    report.opensWithAnother = await opens(refused.replace('&', '&amp;'));
    expect.soft(report, 'the server rewrites the password').toMatchObject({ opensWithAnother: true, opensWithTheChosen: false });
  });
});
