import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  clean, createPatient, daysAgo, dialog, fixture, json, messages, openAdminSession, readAll, readDone, rest, settle, spa, staffSuite, typeDate, viewports,
} from './staff';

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
const readSaved = (file: string) => JSON.parse(fs.readFileSync(path.join(process.env.ADMINISTRATION_OUTPUT!, `${file}.json`), 'utf8'));
const pageOf = (address: string) => pages.find(page => page.address === address)!;
const readRows = async (page: Page) => (await page.locator('main tbody > tr, #single-spa-application tbody > tr, tbody > tr')
  .filter({ visible: true }).allInnerTexts()).map(clean);

test('prepare who administers', async ({ context }) => {
  test.setTimeout(420_000);
  const { location } = await prepareStaff(context.request, {
    clave: ['SIHSALUS Login', 'Provider', 'Enfermera'], enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera'], soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'],
  });
  const born = new Date(Date.now() - 20 * 86_400_000).toISOString().slice(0, 10);
  const patients: Record<string, string> = {};
  for (const [gender, givenName, birthdate] of [
    ['F', 'Celinda', '1990-04-12'], ['F', 'Maruja', '1991-08-05'], ['M', 'Teodoro', '1990-04-12'], ['F', 'Nilda', born],
  ]) {
    patients[givenName] = await createPatient(context.request, location, { birthdate, gender }, { familyName: 'Cohorte', familyName2: 'Prueba', givenName });
  }
  // Two people in the same programme, each one in a place, and one of them attended today.
  const [programme] = (await json(context.request, 'program?v=custom:(uuid,display)')).results;
  const places = (await json(context.request, 'location?v=custom:(uuid,display)&limit=100')).results;
  const other = places.find((place: { uuid: string }) => place.uuid !== location);
  const dateEnrolled = new Date(Date.now() - 86_400_000).toISOString().replace('Z', '+0000');
  await json(context.request, 'programenrollment', { patient: patients.Celinda, program: programme.uuid, dateEnrolled, location });
  await json(context.request, 'programenrollment', { patient: patients.Maruja, program: programme.uuid, dateEnrolled, location: other.uuid });
  const types = await readAll(context.request, 'encountertype');
  const type = [...types.keys()].find(name => /consulta externa/i.test(name)) ?? [...types.keys()][0];
  await json(context.request, 'encounter', {
    patient: patients.Celinda, encounterType: types.get(type), location, encounterDatetime: new Date(Date.now() - 60_000).toISOString().replace('Z', '+0000'),
  });
  save('cohort-data', { other: other.display, place: places.find((place: { uuid: string }) => place.uuid === location)?.display, programme: programme.display, type });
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
    expect(cards.length).toBeGreaterThan(3);
    for (const { href, inside, name, target } of cards) {
      expect.soft({ hasAddress: Boolean(href), inside, target }, clean(name)).toEqual({ hasAddress: true, inside: false, target: null });
    }
    await page.locator('a.cds--tile--clickable').filter({ hasText: 'Creador de formularios' }).click();
    await expect(page).toHaveURL(/form-builder/);
    await page.getByText('Crear un nuevo formulario').first().waitFor();
  });
});

test('the forms are found by their name', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'forms', async ({ page, report }) => {
    await openPage(page, pageOf('form-builder'));
    report.before = (await readRows(page)).slice(0, 5);
    const search = page.getByRole('searchbox', { name: 'Buscar en esta lista' });
    await search.fill('epicrisis');
    await expect.poll(async () => (await readRows(page)).every(row => /epicrisis/i.test(row))).toBe(true);
    report.found = await readRows(page);
    expect((report.found as string[]).length).toBeGreaterThan(1);

    await openPage(page, pageOf('forms'));
    report.fastRows = (await readRows(page)).length;
    expect.soft(report.fastRows, 'the forms come in pages').toBeLessThanOrEqual(20);
    await page.getByRole('searchbox', { name: 'Buscar formularios' }).fill('epicrisis');
    await expect.poll(async () => (await readRows(page)).every(row => /epicrisis/i.test(row))).toBe(true);
    report.fastFound = await readRows(page);
    await shot(page, 'fast-search');
  });
});

/** The kind of search that is open, and what it finds and says when Buscar is pressed. */
const searchOf = (page: Page) => page.locator('main, #single-spa-application, body').getByRole('tabpanel').filter({ visible: true }).first();
async function openSearch(page: Page, name: string) {
  await page.getByRole('tab', { name, exact: true }).click();
  await page.waitForTimeout(500);
  return searchOf(page);
}
async function runSearch(page: Page) {
  const answer = page.waitForResponse(response => response.url().includes('reportingrest/adhocquery'), { timeout: 60_000 });
  await searchOf(page).getByRole('button', { name: 'Buscar', exact: true }).click();
  const response = await answer;
  await page.waitForTimeout(1000);
  const tables = page.locator('table').filter({ visible: true });
  const found: string[] = [];
  // The results come ten by ten.
  const next = page.locator('.cds--pagination').filter({ visible: true }).first().locator('button.cds--pagination__button--forward');
  for (let sheet = 0; sheet < 10; sheet++) {
    found.push(...(await tables.nth(0).locator('tbody > tr').allInnerTexts()).map(clean));
    if (!(await next.count()) || !(await next.isEnabled())) break;
    await next.click();
    await page.waitForTimeout(300);
  }
  return {
    asked: response.request().postDataJSON().rowFilters,
    found,
    said: clean(await tables.nth(1).locator('tbody > tr').last().innerText()),
    status: response.status(),
  };
}
const reset = (page: Page) => searchOf(page).getByRole('button', { name: 'Restablecer', exact: true }).click();
/** Opens a list that is searched by writing and chooses an option. */
async function choose(page: Page, label: RegExp, option: string) {
  const box = searchOf(page).getByRole('combobox', { name: label });
  await box.fill(option);
  await page.getByRole('option', { name: option, exact: true }).first().click();
  await page.keyboard.press('Tab');
}

test('a cohort is searched by sex, saved and seen again, also on a phone', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'cohort', async ({ admin, page, report }) => {
    await openPage(page, pageOf('cohort-builder'));
    const panel = await openSearch(page, 'Demografía');
    await panel.getByRole('tab', { name: 'Masculino' }).or(panel.getByText('Masculino', { exact: true })).first().click();
    const search = await runSearch(page);
    report.search = search;
    expect(search.found.join(' ')).toContain('Teodoro');
    expect(search.found.join(' ')).not.toContain('Celinda');
    expect.soft(search.said).toContain('Sexo: Masculino; Condición: Vivo');

    await page.getByRole('button', { name: 'Opciones del historial' }).last().click();
    await page.getByRole('menuitem', { name: 'Guardar cohorte' }).click();
    const form = dialog(page);
    await form.getByRole('textbox').nth(0).fill('Varones de la prueba');
    await form.getByRole('textbox').nth(1).fill('Guardada para verla otra vez');
    await form.getByRole('button', { name: 'Guardar', exact: true }).click();
    report.saved = await readDone(page, 'Cohorte creada');
    await openSearch(page, 'Cohortes guardadas');
    const row = page.getByRole('row').filter({ hasText: 'Varones de la prueba' });
    await row.waitFor();
    // The results are another list: they are emptied first.
    await openSearch(page, 'Demografía');
    await searchOf(page).getByText('Femenino', { exact: true }).click();
    expect((await runSearch(page)).found.join(' ')).not.toContain('Teodoro');
    await openSearch(page, 'Cohortes guardadas');
    await row.getByRole('button').click();
    await page.getByRole('menuitem', { name: 'Ver', exact: true }).click();
    await page.getByText('Teodoro').first().waitFor();
    report.viewed = await readRows(page);
    await shot(page, 'cohort-saved', true);
    await page.setViewportSize(viewports.phone);
    await shot(page, 'cohort-phone', true);

    // It is a patient list: another one cannot take its name, and it can be deleted from here.
    await page.setViewportSize(viewports.desktop);
    await page.getByRole('button', { name: 'Opciones del historial' }).last().click();
    await page.getByRole('menuitem', { name: 'Guardar cohorte' }).click();
    await form.getByRole('textbox').nth(0).fill('Varones de la prueba');
    await form.getByRole('textbox').nth(1).fill('Otra con el mismo nombre');
    await form.getByRole('button', { name: 'Guardar', exact: true }).click();
    await form.getByText('Ya existe una lista de pacientes con este nombre').waitFor();
    await shot(page, 'cohort-name-taken');
    await form.getByRole('button', { name: 'Cancelar' }).click();
    const { results } = await json(admin, 'cohortm/cohort?q=Varones&v=custom:(uuid,name,size,cohortType:(display))');
    report.list = results;
    expect(results).toHaveLength(1);
    await openSearch(page, 'Cohortes guardadas');
    await row.getByRole('button').click();
    await page.getByRole('menuitem', { name: 'Eliminar', exact: true }).click();
    await shot(page, 'cohort-removal');
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
    report.removed = await readDone(page, 'Cohorte eliminada');
    await expect(row).toHaveCount(0);
  });
});

test('a cohort respects one date alone, the first and the last day, and who is 0 years old', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'cohort-dates', async ({ page, report }) => {
    await openPage(page, pageOf('cohort-builder'));
    const panel = await openSearch(page, 'Demografía');
    await typeDate(page, panel, ['12', '04', '1990'], 1);
    report.shown = clean(await panel.innerText());
    const until = await runSearch(page);
    report.until = until;
    expect.soft(until.found.join(' ')).toMatch(/Celinda/);
    expect.soft(until.found.join(' ')).toMatch(/Teodoro/);
    expect.soft(until.found.join(' ')).not.toMatch(/Maruja|Nilda/);
    expect.soft(until.said).toContain('Sexo: Todos; Nacimiento: hasta 12/04/1990; Condición: Vivo');

    await reset(page);
    await typeDate(page, panel, ['12', '04', '1990'], 0);
    const since = await runSearch(page);
    report.since = since;
    for (const name of ['Celinda', 'Teodoro', 'Maruja', 'Nilda']) expect.soft(since.found.join(' '), name).toContain(name);
    expect.soft(since.said).toContain('Nacimiento: desde 12/04/1990');

    await reset(page);
    await panel.locator('#maxAge').fill('0');
    const newborns = await runSearch(page);
    report.newborns = newborns;
    expect.soft(newborns.found.join(' ')).toContain('Nilda');
    expect.soft(newborns.found.join(' ')).not.toMatch(/Celinda|Teodoro|Maruja/);
    expect.soft(newborns.said).toContain('Edad: hasta 0');
    await shot(page, 'cohort-dates', true);
  });
});

test('a cohort is searched by attention and by programme, in its place', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'cohort-attention', async ({ page, report }) => {
    const data = readSaved('cohort-data') as { other: string; place: string; programme: string; type: string };
    await openPage(page, pageOf('cohort-builder'));
    const panel = await openSearch(page, 'Atenciones');
    const sent: string[] = [];
    page.on('request', request => { if (request.url().includes('adhocquery')) sent.push(request.url()); });
    await panel.getByRole('button', { name: 'Buscar', exact: true }).click();
    report.nothing = await readDone(page, 'Elija al menos un criterio');
    expect(sent, 'nothing is asked without a criterion').toEqual([]);

    const forms = panel.getByRole('combobox', { name: /^Formularios/ });
    await forms.click();
    report.forms = await page.getByRole('option').count();
    expect.soft(report.forms, 'every form is in the list').toBeGreaterThan(50);
    await forms.fill('epicrisis');
    report.formsFound = (await page.getByRole('option').allInnerTexts()).map(clean);
    await shot(page, 'cohort-forms');
    await page.keyboard.press('Tab');

    await choose(page, /^Atenciones/, data.type);
    await typeDate(page, panel, daysAgo(0), 1);
    const today = await runSearch(page);
    report.today = today;
    expect.soft(today.found.join(' '), 'the last day counts').toContain('Celinda');
    await reset(page);
    await choose(page, /^Atenciones/, data.type);
    await typeDate(page, panel, daysAgo(1), 1);
    const yesterday = await runSearch(page);
    report.yesterday = yesterday;
    expect.soft(yesterday.found.join(' ')).not.toContain('Celinda');

    await openSearch(page, 'Inscripciones');
    await choose(page, /^Programas/, data.programme);
    const programme = await runSearch(page);
    report.programme = programme;
    for (const name of ['Celinda', 'Maruja']) expect.soft(programme.found.join(' '), name).toContain(name);
    await choose(page, /^Establecimiento/, data.other);
    const place = await runSearch(page);
    report.place = place;
    expect.soft(place.found.join(' ')).toContain('Maruja');
    expect.soft(place.found.join(' '), 'the place counts').not.toContain('Celinda');
    await shot(page, 'cohort-programme', true);

    await openSearch(page, 'Conceptos');
    await searchOf(page).getByRole('searchbox').fill('hemoglobina');
    const concepts = searchOf(page).locator('li button');
    await concepts.first().waitFor({ timeout: 60_000 });
    report.concepts = (await concepts.allInnerTexts()).map(clean);
    await concepts.first().click();
    await searchOf(page).locator('#last-months').fill('2');
    const concept = await runSearch(page);
    report.concept = concept;
    expect(concept.status, 'the server accepts the search').toBeLessThan(300);
    expect.soft(JSON.stringify(concept.asked)).toContain('onOrAfter');
    await shot(page, 'cohort-concept', true);
  });
});

test('the server has no search by medication, and refuses the cohorts of OpenMRS', async ({ context }) => {
  test.setTimeout(120_000);
  const api = context.request;
  await openAdminSession(api);
  const type = 'org.openmrs.module.reporting.dataset.definition.PatientDataSetDefinition';
  const medication = await api.post(`${rest}/reportingrest/adhocquery?v=full`, { data: {
    type, columns: [], customRowFilterCombination: '1',
    rowFilters: [{ type, key: 'reporting.library.cohortDefinition.builtIn.drugOrderSearch', parameterValues: {} }],
  } });
  const cohort = await api.post(`${rest}/cohort`, { data: { name: 'Sintetica', description: 'Sintetica', memberIds: [] } });
  save('cohort-server', {
    cohort: [cohort.status(), (await cohort.text()).slice(0, 300)], medication: [medication.status(), (await medication.text()).slice(0, 300)],
  });
  expect.soft(medication.status(), 'by medication').toBeGreaterThanOrEqual(400);
  expect(cohort.status(), 'a cohort of OpenMRS').toBe(400);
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
