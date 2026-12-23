import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

// First CRED pass over a disposable fresh installation: one synthetic child,
// every CRED dashboard, screenshots and findings. No clinical data is involved.
const fixture = JSON.parse(fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'fixture.json'), 'utf8'));
if (fixture.baseURL !== 'http://127.0.0.1' || fixture.mode !== 'local') {
  throw new Error('The CRED pass accepts only the isolated local loopback fixture');
}
const output = process.env.CRED_OUTPUT!;
// The login smoke changes the password only when the installation forces it.
const passwords = [process.env.SMOKE_REPLACEMENT_PASSWORD!, process.env.SMOKE_INITIAL_PASSWORD!];
const rest = '/openmrs/ws/rest/v1';
const dashboards = [
  'cred-dashboard',
  'well-child-care-dashboard',
  'neonatal-care-dashboard',
  'child-immunization-schedule-dashboard',
  'early-stimulation-dashboard',
  'child-nutrition-dashboard',
];
const viewports = { desktop: { width: 1440, height: 900 }, tablet: { width: 820, height: 1180 } };
const smallViewports = { phone: { width: 390, height: 844 }, narrow: { width: 320, height: 700 } };

async function json(api: APIRequestContext, url: string, data?: unknown) {
  const response = data ? await api.post(`${rest}/${url}`, { data }) : await api.get(`${rest}/${url}`);
  const body = await response.text();
  expect(response.ok(), `${url.split('?')[0]} -> ${response.status()} ${body.slice(0, 600)}`).toBeTruthy();
  return JSON.parse(body);
}

test('CRED dashboards render for a synthetic child', async ({ page, context }) => {
  test.setTimeout(900_000);
  fs.mkdirSync(output, { recursive: true });
  const api = context.request;
  let authenticated = false;
  for (const password of passwords) {
    const basic = Buffer.from(`admin:${password}`).toString('base64');
    const response = await api.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    authenticated = response.ok() && (await response.json()).authenticated === true;
    if (authenticated) break;
  }
  expect(authenticated, 'the synthetic administrator must be able to open a REST session').toBeTruthy();
  // Record what a fresh installation offers before depending on any of it.
  const catalog = {
    session: (await json(api, 'session')).sessionLocation?.display ?? null,
    loginLocations: (await json(api, 'location?tag=Login%20Location&v=default')).results,
    locations: (await json(api, 'location?v=custom:(uuid,display,tags:(display))&limit=50')).results,
    identifierTypes: (await json(api, 'patientidentifiertype?v=custom:(uuid,display,required)')).results,
    identifierSources: await json(api, 'idgen/identifiersource?v=default'),
  };
  fs.writeFileSync(path.join(output, 'catalog.json'), JSON.stringify(catalog, null, 2));
  const location = ((await json(api, 'session')).sessionLocation ?? catalog.loginLocations[0] ?? catalog.locations[0])?.uuid;
  expect(location, 'a fresh installation must offer at least one location').toBeTruthy();
  await json(api, 'session', { sessionLocation: location, locale: 'es' });

  // Without the program most CRED panels only say that it is not active.
  const programs = (await json(api, 'program?v=custom:(uuid,name)')).results as Array<{ uuid: string; name: string }>;
  fs.writeFileSync(path.join(output, 'programs.json'), JSON.stringify(programs, null, 2));
  const program = programs.find(({ name }) => /niñ[oa] sano|cred/i.test(name));
  expect(program, 'the content package must define the CRED program').toBeTruthy();
  const createChild = async (givenName: string, ageInDays: number) => {
    const birthdate = new Date(Date.now() - ageInDays * 24 * 3600 * 1000).toISOString().slice(0, 10);
    const { identifier } = await json(api, 'idgen/identifiersource/8549f706-7e85-4c1d-9424-217d50a2988b/identifier', {});
    const child = await json(api, 'patient', {
      identifiers: [{ identifier, identifierType: '05a29f94-c0ed-11e2-94be-8c13b969e334', location, preferred: true }],
      person: { gender: 'F', birthdate, names: [{ givenName, familyName: 'Prueba', preferred: true }] },
    });
    await json(api, 'programenrollment', { patient: child.uuid, program: program!.uuid, dateEnrolled: birthdate, location });
    return child;
  };
  const patient = await createChild('Sintetica', 183);
  // Ages whose development tests and controls differ from those of the main child.
  const others = { newborn: await createChild('Neonata', 5), toddler: await createChild('Andante', 745) };

  fs.writeFileSync(path.join(process.env.SMOKE_STATE!, 'cred-patient'), patient.uuid);
  fs.writeFileSync(path.join(process.env.SMOKE_STATE!, 'cred-others.json'),
    JSON.stringify({ newborn: others.newborn.uuid, toddler: others.toddler.uuid }));

  const findings: Array<Record<string, unknown>> = [];
  let current: Record<string, unknown> & { errors: string[]; requests: string[] };
  page.on('pageerror', error => current?.errors.push(error.message.slice(0, 300)));
  page.on('response', response => {
    if (response.status() >= 400 && response.url().includes('/openmrs/')) {
      current?.requests.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });

  for (const dashboard of dashboards) {
    for (const [device, viewport] of Object.entries(viewports)) {
      current = { dashboard, device, errors: [], requests: [] };
      findings.push(current);
      await page.setViewportSize(viewport);
      await page.goto(`/openmrs/spa/patient/${patient.uuid}/chart/${dashboard}`);
      await page.waitForLoadState('networkidle', { timeout: 90_000 }).catch(() => (current.idle = false));
      await page.waitForTimeout(3000);
      current.url = new URL(page.url()).pathname.replace(patient.uuid, ':patient');
      const capture = async (name: string) => {
        const state = await page.evaluate(() => ({
          headings: [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map(h => h.textContent?.trim()).filter(Boolean).slice(0, 40),
          // Panels wider than the screen that no scroll container gives access to.
          clipped: [...document.querySelectorAll<HTMLElement>('main h1,main h2,main h3,main h4,main h5,main table,main button')]
            .filter(element => element.getBoundingClientRect().right > window.innerWidth + 1)
            .filter(element => {
              for (let node = element.parentElement; node; node = node.parentElement) {
                if (['auto', 'scroll'].includes(getComputedStyle(node).overflowX) && node.getBoundingClientRect().right <= window.innerWidth + 1) return false;
              }
              return true;
            })
            .map(element => `${element.tagName} ${element.textContent?.trim().slice(0, 40)}`)
            .slice(0, 15),
          untranslated: [...new Set(document.body.innerText.match(/\b[a-z]+[A-Z][A-Za-z]{3,}\b/g) ?? [])].slice(0, 30),
          errorTexts: [...document.body.innerText.matchAll(/^.*\b(Error|error)\b.*$/gm)].map(m => m[0]).slice(0, 10),
        }));
        ((current.views ??= []) as unknown[]).push({ name, ...state });
        await page.screenshot({ path: path.join(output, `${name}-${device}.png`), fullPage: true });
      };
      await capture(dashboard);
      const tabs = page.getByRole('tab');
      for (let index = 1; index < (await tabs.count()); index += 1) {
        await tabs.nth(index).click();
        await page.waitForTimeout(3000);
        await capture(`${dashboard}-tab${index}`);
      }
      if (dashboard === 'well-child-care-dashboard') {
        // Checks the layout fix proposed for the shared tabbed dashboard on the real page.
        await tabs.first().click();
        await page.addStyleTag({
          content: '[data-extension-slot-name="cred-following-slot"]{grid-template-columns:minmax(0,1fr)!important}' +
            '[data-extension-slot-name="cred-following-slot"]>*{min-width:0!important}',
        });
        await page.waitForTimeout(2000);
        await capture(`${dashboard}-with-fix`);
      }
      fs.writeFileSync(path.join(output, 'findings.json'), JSON.stringify(findings, null, 2));
    }
  }
});

test('CRED forms open for the enrolled child', async ({ page, context }) => {
  test.setTimeout(600_000);
  const patientUuid = fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'cred-patient'), 'utf8');
  const api = context.request;
  for (const password of passwords) {
    const basic = Buffer.from(`admin:${password}`).toString('base64');
    const response = await api.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    if (response.ok() && (await response.json()).authenticated) break;
  }
  const location = (await json(api, 'location?tag=Login%20Location&v=default')).results[0]?.uuid ??
    (await json(api, 'location?v=default&limit=1')).results[0].uuid;
  await json(api, 'session', { sessionLocation: location, locale: 'es' });
  const visitTypes = (await json(api, 'visittype?v=default')).results;
  // An earlier start leaves room for the control time, which only has minutes.
  const startDatetime = new Date(Date.now() - 2 * 3600 * 1000).toISOString().replace('Z', '+0000');
  await json(api, 'visit', { patient: patientUuid, visitType: visitTypes[0].uuid, location, startDatetime });

  const report: Array<Record<string, unknown>> = [];
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(error.message.slice(0, 300)));
  page.on('response', response => {
    if (response.status() >= 400 && response.url().includes('/openmrs/')) {
      problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  await page.setViewportSize(viewports.desktop);
  const open = async (name: string, tab: RegExp | null, action: RegExp) => {
    problems.length = 0;
    const entry: Record<string, unknown> = { name };
    report.push(entry);
    try {
      await page.goto(`/openmrs/spa/patient/${patientUuid}/chart/cred-dashboard`);
      if (tab) await page.getByRole('tab', { name: tab }).click({ timeout: 60_000 });
      await page.getByRole('tabpanel').or(page.locator('main')).getByRole('button', { name: action }).first().click({ timeout: 30_000 });
      await page.waitForTimeout(8000);
      entry.buttons = (await page.getByRole('button').allInnerTexts()).map(text => text.trim()).filter(Boolean).slice(-40);
      entry.labels = (await page.locator('label, legend').allInnerTexts()).map(text => text.trim()).filter(Boolean).slice(0, 80);
    } catch (error) {
      entry.failed = String(error).slice(0, 400);
    }
    entry.problems = [...new Set(problems)];
    await page.screenshot({ path: path.join(output, `form-${name}.png`) });
    fs.writeFileSync(path.join(output, 'forms.json'), JSON.stringify(report, null, 2));
  };

  await open('control-selector', null, /Abrir formularios del control/);
  await open('birth', /^Antecedentes/, /^(Agregar|Añadir|Editar|Registrar (?!paciente|signos).*)/);
  await open('nutrition', /Crecimiento y nutrición/, /^Agregar: Estado nutricional$/);
  await open('anemia', /Crecimiento y nutrición/, /^Agregar: Tamizaje de Anemia$/);
  await open('development', /Desarrollo/, /^Registrar EDI$/);
  await open('vaccine', /Vacunación/, /Registrar inmunizaciones|Actualizar/);
});

// Plausible values for a healthy six-month-old; text fields get a synthetic note.
const numbers: Array<[RegExp, string]> = [
  [/meses/i, '6'], [/d[ií]as/i, '183'], [/semanas/i, '0'], [/hemoglobina/i, '11.5'], [/altitud/i, '120'],
  [/sobres/i, '30'], [/peso/i, '7.4'], [/talla|longitud/i, '66'], [/cef[aá]lico/i, '42.3'], [/temperatura/i, '36.8'],
  [/respiratoria/i, '40'], [/dosis/i, '100000'],
];

// Fills every empty visible control of the open form, as a user would, and records what it did.
async function fillForm(page: Page) {
  const done: string[] = [];
  const label = (control: ReturnType<Page['locator']>) => control.evaluate(node => {
    const input = node as HTMLInputElement;
    const text = input.labels?.[0]?.textContent || document.getElementById(input.getAttribute('aria-labelledby')?.split(' ')[0] ?? '')?.textContent;
    return (text || input.closest('.cds--form-item, .cds--list-box__wrapper')?.textContent || input.id).trim().slice(0, 120);
  });
  const step = async (control: ReturnType<Page['locator']>, action: (name: string) => Promise<string | undefined>) => {
    const name = await label(control).catch(() => '?');
    try {
      const value = await action(name);
      if (value) done.push(`${name}: ${value}`);
    } catch (error) {
      done.push(`${name}: NO SE PUDO ${String(error).slice(0, 160)}`);
      await page.keyboard.press('Escape');
    }
  };
  const form = page.locator('form').filter({ has: page.locator('.cds--accordion, [class*=section]') }).last();
  // Choices first: they can reveal further fields.
  for (const control of await form.locator('button[role=combobox]:visible, .cds--dropdown button:visible').all()) {
    await step(control, async () => {
      if (!/elija|seleccione|choose/i.test(await control.innerText())) return undefined;
      await control.click({ timeout: 5000 });
      const options = page.getByRole('option').filter({ visible: true });
      const texts = (await options.allInnerTexts()).map(text => text.trim());
      const choice = texts.findIndex(text => text && !/elija|seleccione|choose/i.test(text));
      await options.nth(choice).click({ timeout: 5000 });
      return texts[choice];
    });
  }
  for (const control of await form.locator('input[role=combobox]:visible').all()) {
    await step(control, async () => {
      if (await control.inputValue()) return undefined;
      await control.click({ timeout: 5000 });
      await page.waitForTimeout(1500);
      const option = page.getByRole('option').filter({ visible: true }).first();
      const text = await option.innerText({ timeout: 5000 });
      await option.click({ timeout: 5000 });
      return text;
    });
  }
  for (const group of await form.locator('fieldset:has(input[type=radio]):visible').all()) {
    if (await group.locator('input[type=radio]:checked').count()) continue;
    await step(group, async () => {
      const option = group.locator('label.cds--radio-button__label').last();
      await option.click({ timeout: 5000 });
      return option.innerText();
    });
  }
  for (const control of await form.locator('input[type=number]:visible').all()) {
    await step(control, async name => {
      if (await control.inputValue() || !(await control.isEditable())) return undefined;
      const value = numbers.find(([pattern]) => pattern.test(name))?.[1] ?? '1';
      await control.fill(value, { timeout: 5000 });
      return value;
    });
  }
  for (const control of await form.locator('textarea:visible, input[type=text]:not([role=combobox]):visible').all()) {
    await step(control, async () => {
      if (await control.inputValue() || !(await control.isEditable())) return undefined;
      await control.fill('Prueba sintética', { timeout: 5000 });
      return 'texto';
    });
  }
  return done;
}

// Fills and saves as the given user, then confirms on the server and after reopening the chart.
async function saveAndReopen(page: Page, api: APIRequestContext, patientUuid: string, problems: string[], prefix: string) {
  page.setDefaultTimeout(45_000);
  const writes: string[] = [];
  // The offline worker answers 503 when its own fetch fails; keep the browser's reason.
  const networkFailures: string[] = [];
  page.context().on('requestfailed', request => {
    networkFailures.push(`${request.failure()?.errorText} ${request.serviceWorker() ? 'worker ' : ''}${new URL(request.url()).pathname}`);
  });
  page.on('response', response => {
    if (['POST', 'PUT'].includes(response.request().method()) && response.url().includes('/ws/')) {
      writes.push(`${response.request().method()} ${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  const observe = async (entry: Record<string, unknown>, name: string) => {
    await page.waitForTimeout(2500);
    entry.messages = (await page.locator('.cds--inline-notification,.cds--actionable-notification,.cds--toast-notification,.cds--form-requirement').allInnerTexts())
      .map(text => text.trim()).filter(Boolean);
    await page.screenshot({ path: path.join(output, `${prefix}-save-${name}-pressed.png`) });
    await page.waitForTimeout(6000);
    entry.writes = writes.splice(0);
  };
  // Fill, save, then confirm on the server and after reloading the chart.
  const saves: Array<Record<string, unknown>> = [];
  const save = async (name: string, run: (entry: Record<string, unknown>) => Promise<void>) => {
    problems.length = 0;
    const entry: Record<string, unknown> = { name };
    saves.push(entry);
    try {
      await run(entry);
    } catch (error) {
      entry.failed = String(error).slice(0, 600);
    }
    entry.problems = [...new Set(problems)];
    entry.networkFailures = [...new Set(networkFailures.splice(0))];
    entry.notices = await page.locator('[role=alert],[role=status],.cds--form-requirement').allInnerTexts().catch(() => []);
    await page.screenshot({ path: path.join(output, `${prefix}-save-${name}.png`) });
    fs.writeFileSync(path.join(output, `${prefix}-saves.json`), JSON.stringify(saves, null, 2));
  };
  const chart = `/openmrs/spa/patient/${patientUuid}/chart/cred-dashboard`;

  await save('growth', async entry => {
    await page.goto(chart);
    await page.getByRole('tab', { name: /Crecimiento y nutrición/ }).click({ timeout: 60_000 });
    // The empty state names the action; once there are measurements the card only says "Agregar".
    await page.getByRole('tabpanel').getByRole('button', { name: /Registrar datos de crecimiento|^Agregar$/ }).first().click();
    for (const [field, value] of Object.entries({ temperature: '36.8', weight: '7.4', height: '66', headCircumference: '42.3' })) {
      await page.locator(`input[id$="-${field}"]`).fill(value);
    }
    await page.screenshot({ path: path.join(output, `${prefix}-save-growth-filled.png`) });
    await page.getByRole('button', { name: /Guardar y cerrar/ }).click();
    await observe(entry, 'growth');
    entry.stored = (await json(api, `obs?patient=${patientUuid}&v=custom:(display,value,interpretation)&limit=50`)).results;
    await page.reload();
    await page.getByRole('tab', { name: /Crecimiento y nutrición/ }).click({ timeout: 60_000 });
    await page.waitForTimeout(8000);
    entry.shownAfterReload = /7[.,]4/.test(await page.locator('body').innerText());
    await page.screenshot({ path: path.join(output, `${prefix}-save-growth-reopened.png`), fullPage: true });
  });

  await save('vaccine', async entry => {
    await page.goto(chart);
    await page.getByRole('tab', { name: /Vacunación/ }).click({ timeout: 60_000 });
    await page.getByRole('button', { name: /Registrar inmunizaciones/ }).click();
    await page.locator('#immunization').getByRole('combobox').click();
    entry.vaccines = await page.getByRole('option').allInnerTexts();
    await page.getByRole('option', { name: /pentavalente/i }).first().click();
    await page.waitForTimeout(1500);
    if (await page.locator('#sequence').count()) {
      await page.locator('#sequence').getByRole('combobox').click();
      entry.doses = await page.getByRole('option').allInnerTexts();
      await page.getByRole('option').nth(prefix === 'cred' ? 0 : 1).click();
    }
    await page.screenshot({ path: path.join(output, `${prefix}-save-vaccine-filled.png`) });
    await page.getByRole('button', { name: 'Guardar', exact: true }).click();
    await observe(entry, 'vaccine');
    const bundle = await (await api.get(`/openmrs/ws/fhir2/R4/Immunization?patient=${patientUuid}`)).json();
    entry.stored = (bundle.entry ?? []).map(({ resource }: any) => ({
      vaccine: resource.vaccineCode?.coding?.[0]?.display ?? resource.vaccineCode?.text,
      dose: resource.protocolApplied?.[0]?.doseNumberPositiveInt,
      date: resource.occurrenceDateTime,
    }));
    await page.goto(chart);
    await page.getByRole('tab', { name: /Vacunación/ }).click({ timeout: 60_000 });
    await page.waitForTimeout(8000);
    entry.shownAfterReload = /pentavalente/i.test(await page.locator('main').innerText());
    await page.screenshot({ path: path.join(output, `${prefix}-save-vaccine-reopened.png`), fullPage: true });
  });

  await save('control', async entry => {
    await page.goto(chart);
    await page.getByRole('button', { name: /Abrir formularios del control/ }).first().click({ timeout: 60_000 });
    await page.getByRole('button', { name: /Empezar Control/ }).click();
    await page.waitForTimeout(8000);
    entry.forms = (await page.locator('label, h1, h2, h3, h4, h5').allInnerTexts()).map(text => text.trim()).filter(Boolean).slice(-80);
    entry.buttons = (await page.getByRole('button').allInnerTexts()).map(text => text.trim()).filter(Boolean);
  });
  if (prefix !== 'cred') return;

  // Every form offered for this control must open with its fields.
  const startControl = async () => {
    await page.goto(chart);
    await page.getByRole('button', { name: /Abrir formularios del control/ }).first().click();
    await page.getByRole('button', { name: /Empezar Control/ }).click();
    await page.getByRole('row').filter({ hasText: 'Nunca' }).first().waitFor();
  };
  await startControl();
  const names = (await page.getByRole('row').filter({ hasText: 'Nunca' }).allInnerTexts())
    .map(text => text.split(/[\t\n]/)[0].trim()).filter(Boolean);
  const forms: Array<Record<string, unknown>> = [];
  for (const [index, name] of names.entries()) {
    problems.length = 0;
    const form: Record<string, unknown> = { name };
    forms.push(form);
    try {
      await startControl();
      await page.getByRole('row').filter({ hasText: name }).first().getByText(name, { exact: true }).click();
      await page.waitForTimeout(9000);
      form.labels = (await page.locator('form label, form legend').allInnerTexts()).map(text => text.trim()).filter(Boolean);
      form.notices = (await page.locator('.cds--inline-notification,.cds--toast-notification').allInnerTexts()).map(text => text.trim());
      form.save = await page.getByRole('button', { name: /^Guardar/ }).count();
      form.filled = await fillForm(page);
      await page.screenshot({ path: path.join(output, `control-form-${String(index + 1).padStart(2, '0')}-filled.png`) });
      const saved = page.waitForResponse(
        response => response.request().method() === 'POST' && /\/ws\/rest\/v1\/encounter(\/[\w-]+)?$/.test(new URL(response.url()).pathname),
        { timeout: 30_000 },
      ).catch(() => undefined);
      await page.getByRole('button', { name: /^Guardar/ }).last().click();
      await page.waitForTimeout(2500);
      form.messages = (await page.locator('.cds--inline-notification,.cds--actionable-notification,.cds--toast-notification,.cds--form-requirement').allInnerTexts())
        .map(text => text.trim()).filter(Boolean);
      const response = await saved;
      form.status = response?.status();
      if (response?.ok()) {
        const { uuid } = await response.json();
        const encounter = await json(api, `encounter/${uuid}?v=custom:(uuid,form:(name),visit:(uuid),obs:(display,groupMembers:(display)))`);
        form.stored = { form: encounter.form?.name, inVisit: Boolean(encounter.visit), obs: encounter.obs.map((obs: any) => obs.groupMembers?.length ? obs.groupMembers.map((member: any) => member.display) : obs.display).flat() };
      } else if (response) {
        form.error = (await response.text()).slice(0, 600);
      }
      // The list of the same control must stop saying "Nunca" for this form.
      await startControl();
      form.listed = (await page.getByRole('row').filter({ hasText: name }).first().innerText()).replace(/\s+/g, ' ');
    } catch (error) {
      form.failed = String(error).slice(0, 400);
    }
    form.problems = [...new Set(problems)];
    form.networkFailures = [...new Set(networkFailures.splice(0))];
    await page.screenshot({ path: path.join(output, `control-form-${String(index + 1).padStart(2, '0')}.png`) });
    fs.writeFileSync(path.join(output, 'control-forms.json'), JSON.stringify(forms, null, 2));
  }
}

// Every CRED tab at each width: nothing may leave the page, and the keyboard focus must be visible.
async function captureLayout(page: Page, patientUuid: string, prefix: string) {
  const layout: Array<Record<string, unknown>> = [];
  for (const [device, viewport] of Object.entries({ ...viewports, ...smallViewports })) {
    await page.setViewportSize(viewport);
    await page.goto(`/openmrs/spa/patient/${patientUuid}/chart/cred-dashboard`);
    const tabs = page.getByRole('tablist').first().getByRole('tab');
    await tabs.first().waitFor({ timeout: 60_000 });
    for (let index = 0; index < (await tabs.count()); index += 1) {
      const name = (await tabs.nth(index).innerText()).trim();
      await tabs.nth(index).click();
      await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
      await page.waitForTimeout(2000);
      const entry = await page.evaluate(() => {
        const clippedByScroller = (element: Element) => {
          for (let node = element.parentElement; node; node = node.parentElement) {
            if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(node).overflowX)) return true;
          }
          return false;
        };
        const panel = document.querySelector('[role=tabpanel]:not([hidden])');
        return {
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          outside: [...(panel?.querySelectorAll('*') ?? [])]
            .filter(node => node.getBoundingClientRect().right > innerWidth + 1 && !clippedByScroller(node))
            .map(node => `${node.tagName} ${node.className} ${node.textContent?.trim().slice(0, 40)}`).slice(0, 10),
          rows: [...(panel?.querySelectorAll('dl > div') ?? [])]
            .map(row => [...row.children].map(cell => (cell as HTMLElement).innerText.replace(/\s+/g, ' ').trim()).join(' | ')),
          // Carbon adds a hidden dismiss button to every tab; it is not exposed to anyone.
          unnamedButtons: [...(panel?.querySelectorAll('button') ?? [])]
            .filter(button => !button.closest('[aria-hidden=true]')
              && !(button.innerText.trim() || button.getAttribute('aria-label') || button.getAttribute('aria-labelledby'))).length,
          cutText: [...(panel?.querySelectorAll('*') ?? [])].filter(node => {
            if (![...node.childNodes].some(child => child.nodeType === Node.TEXT_NODE && child.textContent?.trim())) return false;
            if (node.closest('[aria-hidden=true], .cds--visually-hidden, svg')) return false;
            if (['hidden', 'clip'].includes(getComputedStyle(node).overflowX) && node.scrollWidth > node.clientWidth + 1) return true;
            for (let parent = node.parentElement; parent; parent = parent.parentElement) {
              const { overflowX } = getComputedStyle(parent);
              if (['auto', 'scroll'].includes(overflowX)) return false;
              if (['hidden', 'clip'].includes(overflowX)) {
                return node.getBoundingClientRect().right > parent.getBoundingClientRect().right + 1;
              }
            }
            return false;
          }).map(node => `${node.tagName} ${node.className} ${node.textContent?.trim().slice(0, 60)}`).slice(0, 10),
        };
      });
      layout.push({ device, tab: name, ...entry });
      await page.screenshot({ path: path.join(output, `${prefix}-layout-${index}-${device}.png`), fullPage: true });
      fs.writeFileSync(path.join(output, `${prefix}-layout.json`), JSON.stringify(layout, null, 2));
      expect.soft(entry.overflow, `${prefix} ${device} ${name}: page overflow`).toBeLessThanOrEqual(1);
      expect.soft(entry.outside, `${prefix} ${device} ${name}: content outside the page`).toEqual([]);
      expect.soft(entry.unnamedButtons, `${prefix} ${device} ${name}: buttons without a name`).toBe(0);
      expect.soft(entry.cutText, `${prefix} ${device} ${name}: text cut by its container`).toEqual([]);
    }
    await tabs.first().click();
    await page.keyboard.press('ArrowRight');
    const focus = await page.evaluate(() => {
      const node = document.activeElement!;
      const { outlineStyle, outlineWidth } = getComputedStyle(node);
      return { role: node.getAttribute('role'), selected: node.getAttribute('aria-selected'), outlineStyle, outlineWidth };
    });
    layout.push({ device, focus });
    expect.soft(focus, `${prefix} ${device}: visible keyboard focus on tabs`)
      .toMatchObject({ role: 'tab', selected: 'true', outlineStyle: 'solid' });
  }
  fs.writeFileSync(path.join(output, `${prefix}-layout.json`), JSON.stringify(layout, null, 2));
  await page.setViewportSize(viewports.desktop);
}

// An administrator bypasses every privilege, so these users show what staff see.
const contract: string[] = JSON.parse(fs.readFileSync(new URL('./cred-profile.json', import.meta.url), 'utf8'));
// Mirrors the grants proposed for the shared clinical role in sihsalus-content.
const clinicalCred = ['antecedentes', 'cursoVida', 'estimulacionTemprana', 'inmunizaciones', 'ninoSano', 'nutricion']
  .flatMap(name => [`app:hoja.clinica.cred.${name}`, `app:hoja.clinica.cred.${name}.editar`]);
const profiles = [
  { name: 'cred', privileges: contract, roles: ['SIHSALUS Login', 'Provider'] },
  { name: 'enfermera', privileges: clinicalCred, roles: ['SIHSALUS Login', 'Provider', 'Enfermera'] },
];

for (const profile of profiles) {
  test(`CRED as ${profile.name}`, async ({ browser, context, baseURL }) => {
    test.setTimeout(2_700_000);
    const patientUuid = fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'cred-patient'), 'utf8');
    const admin = context.request;
    for (const password of passwords) {
      const basic = Buffer.from(`admin:${password}`).toString('base64');
      const response = await admin.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
      if (response.ok() && (await response.json()).authenticated) break;
    }
    const all = async (resource: string) => {
      const found = new Map<string, string>();
      for (let start = 0; ; start += 50) {
        const page = (await json(admin, `${resource}?v=custom:(uuid,name,display)&limit=50&startIndex=${start}`)).results;
        page.forEach((item: any) => found.set(item.name ?? item.display, item.uuid));
        if (page.length < 50) return found;
      }
    };
    const report: Record<string, unknown> = { profile: profile.name };
    const roles = await all('role');
    const roleUuids = profile.roles.filter(name => roles.has(name)).map(name => roles.get(name)!);
    report.missingRoles = profile.roles.filter(name => !roles.has(name));
    if (profile.privileges) {
      const known = await all('privilege');
      report.undefinedPrivileges = profile.privileges.filter(name => !known.has(name));
      for (const name of profile.privileges.filter(name => !known.has(name))) {
        known.set(name, (await json(admin, 'privilege', { name, description: 'Synthetic CRED runtime check' })).uuid);
      }
      const role = await json(admin, 'role', {
        name: `Prueba ${profile.name}`,
        description: 'Synthetic CRED runtime check',
        privileges: profile.privileges.map(name => ({ uuid: known.get(name) })),
      });
      roleUuids.push(role.uuid);
    }
    const password = `Sintetica-${Date.now()}aA1`;
    const username = `prueba.${profile.name}`;
    const user = await json(admin, 'user', {
      username,
      password,
      person: { gender: 'F', names: [{ givenName: 'Prueba', familyName: 'Perfil' }] },
      roles: roleUuids.map(uuid => ({ uuid })),
    });
    await json(admin, 'provider', { person: user.person.uuid, identifier: username });
    const location = (await json(admin, 'location?tag=Login%20Location&v=default')).results[0]?.uuid ??
      (await json(admin, 'location?v=default&limit=1')).results[0].uuid;

    const own = await browser.newContext({ baseURL, viewport: viewports.desktop });
    const page = await own.newPage();
    const problems: string[] = [];
    page.on('pageerror', error => problems.push(error.message.slice(0, 300)));
    page.on('response', response => {
      if (response.status() >= 400 && response.url().includes('/openmrs/')) {
        problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
      }
    });
    const write = () => {
      report.problems = [...new Set(problems)];
      fs.writeFileSync(path.join(output, `profile-${profile.name}.json`), JSON.stringify(report, null, 2));
    };
    try {
      const basic = Buffer.from(`${username}:${password}`).toString('base64');
      const session = await own.request.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
      report.authenticated = (await session.json()).authenticated;
      await json(own.request, 'session', { sessionLocation: location, locale: 'es' });
      const views: Array<Record<string, unknown>> = [];
      report.views = views;
      for (const dashboard of ['Patient%20Summary', 'cred-dashboard', 'neonatal-care-dashboard']) {
        await page.goto(`/openmrs/spa/patient/${patientUuid}/chart/${dashboard}`);
        await page.waitForLoadState('networkidle', { timeout: 60_000 }).catch(() => undefined);
        await page.waitForTimeout(4000);
        const text = async (role: 'link' | 'tab' | 'button') =>
          (await page.getByRole(role).allInnerTexts()).map(value => value.trim()).filter(Boolean);
        const view: Record<string, unknown> = {
          dashboard,
          url: new URL(page.url()).pathname.replace(patientUuid, ':patient'),
          links: await text('link'),
          tabs: await text('tab'),
          buttons: await text('button'),
        };
        views.push(view);
        await page.screenshot({ path: path.join(output, `profile-${profile.name}-${dashboard.replace('%20', '-')}.png`), fullPage: true });
        write();
        for (let index = 1; dashboard === 'cred-dashboard' && index < (await page.getByRole('tab').count()); index += 1) {
          await page.getByRole('tab').nth(index).click();
          await page.waitForTimeout(3000);
          await page.screenshot({ path: path.join(output, `profile-${profile.name}-tab${index}.png`), fullPage: true });
        }
      }
      await saveAndReopen(page, admin, patientUuid, problems, profile.name);
      await captureLayout(page, patientUuid, profile.name);
      if (profile.name === 'cred') {
        const others = JSON.parse(fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'cred-others.json'), 'utf8'));
        for (const [age, uuid] of Object.entries<string>(others)) await captureLayout(page, uuid, age);
      }
    } catch (error) {
      report.failed = String(error).slice(0, 600);
    }
    write();
    await own.close();
  });
}

// Every other module and every patient dashboard: render, screenshot, and record what looks wrong.
test('System tour', async ({ page, context }) => {
  test.skip(process.env.SMOKE_TOUR !== 'true', 'only when the whole system has to be reviewed');
  test.setTimeout(1_800_000);
  const patientUuid = fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'cred-patient'), 'utf8');
  const api = context.request;
  for (const password of passwords) {
    const basic = Buffer.from(`admin:${password}`).toString('base64');
    const response = await api.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    if (response.ok() && (await response.json()).authenticated) break;
  }
  const location = (await json(api, 'location?tag=Login%20Location&v=default')).results[0]?.uuid ??
    (await json(api, 'location?v=default&limit=1')).results[0].uuid;
  await json(api, 'session', { sessionLocation: location, locale: 'es' });
  const folder = path.join(output, 'tour');
  fs.mkdirSync(folder, { recursive: true });
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(error.message.slice(0, 300)));
  page.on('response', response => {
    if (response.status() >= 400 && response.url().includes('/openmrs/')) {
      problems.push(`${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  const report: Array<Record<string, unknown>> = [];
  const visit = async (route: string, name: string) => {
    for (const [device, size] of Object.entries(viewports)) {
      problems.length = 0;
      const entry: Record<string, unknown> = { name, device };
      report.push(entry);
      try {
        await page.setViewportSize(size);
        await page.goto(`/openmrs/spa/${route}`);
        await page.waitForLoadState('networkidle', { timeout: 20_000 }).catch(() => undefined);
        await page.waitForTimeout(2500);
        entry.url = new URL(page.url()).pathname.replace(patientUuid, ':patient');
        entry.horizontalOverflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        entry.text = (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 2500);
        await page.screenshot({ path: path.join(folder, `${name}-${device}.png`), fullPage: true });
      } catch (error) {
        entry.failed = String(error).slice(0, 300);
      }
      entry.problems = [...new Set(problems)];
      fs.writeFileSync(path.join(output, 'tour.json'), JSON.stringify(report, null, 2));
    }
  };
  for (const route of [
    'home', 'home/appointments', 'home/service-queues', 'home/patient-lists', 'home/billing', 'home/care-logbook',
    'home/case-monitoring', 'home/tamizajes', 'home/ward', 'admission', 'bed-management', 'billable-services', 'blood-bank',
    'cohort-builder', 'cost-structure', 'dispensing', 'emergency', 'forms', 'form-builder', 'fua-request', 'indicators',
    'home/interconsultas', 'home/laboratory', 'odontologia', 'offline-tools', 'vaccine-scheduling-builder', 'patient-registration',
    'search', 'recent-patients', 'referrals', 'reports', 'staff-scheduling', 'stock-management', 'system-administration',
  ]) await visit(route, route.replaceAll('/', '-'));
  await page.setViewportSize(viewports.desktop);
  await page.goto(`/openmrs/spa/patient/${patientUuid}/chart/Patient%20Summary`);
  await page.waitForTimeout(8000);
  const dashboardsFound = await page.locator(`a[href*="${patientUuid}/chart/"]`).evaluateAll(links =>
    [...new Set(links.map(link => decodeURIComponent((link as HTMLAnchorElement).pathname.split('/chart/')[1] ?? '')))].filter(Boolean));
  for (const dashboard of dashboardsFound) {
    await visit(`patient/${patientUuid}/chart/${encodeURI(dashboard)}`, `chart-${dashboard.replace(/[^\w-]+/g, '-')}`);
  }
});
