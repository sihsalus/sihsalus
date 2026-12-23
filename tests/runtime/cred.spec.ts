import { expect, test, type APIRequestContext } from '@playwright/test';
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

  const birthdate = new Date(Date.now() - 183 * 24 * 3600 * 1000).toISOString().slice(0, 10);
  const { identifier } = await json(api, 'idgen/identifiersource/8549f706-7e85-4c1d-9424-217d50a2988b/identifier', {});
  const patient = await json(api, 'patient', {
    identifiers: [{ identifier, identifierType: '05a29f94-c0ed-11e2-94be-8c13b969e334', location, preferred: true }],
    person: {
      gender: 'F',
      birthdate,
      names: [{ givenName: 'Sintetica', familyName: 'Prueba', preferred: true }],
    },
  });

  // Without the program most CRED panels only say that it is not active.
  const programs = (await json(api, 'program?v=custom:(uuid,name)')).results as Array<{ uuid: string; name: string }>;
  fs.writeFileSync(path.join(output, 'programs.json'), JSON.stringify(programs, null, 2));
  const program = programs.find(({ name }) => /niñ[oa] sano|cred/i.test(name));
  expect(program, 'the content package must define the CRED program').toBeTruthy();
  await json(api, 'programenrollment', {
    patient: patient.uuid,
    program: program!.uuid,
    dateEnrolled: birthdate,
    location,
  });

  fs.writeFileSync(path.join(process.env.SMOKE_STATE!, 'cred-patient'), patient.uuid);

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
  await json(api, 'visit', { patient: patientUuid, visitType: visitTypes[0].uuid, location });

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
      await page.getByRole('button', { name: action }).or(page.getByRole('link', { name: action })).first().click({ timeout: 30_000 });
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
  await open('birth', /Antecedentes y nacimiento/, /Registrar datos del nacimiento|Agregar|Añadir|Registrar/);
  await open('nutrition', /Crecimiento y nutrición/, /Agregar|Añadir/);
  await open('anemia', /Crecimiento y nutrición/, /Registrar datos de crecimiento|Registrar entregas/);
  await open('vaccine', /Vacunación/, /Registrar inmunizaciones|Actualizar/);
});
