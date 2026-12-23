import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

// Registering patients the way staff do: Admission and Emergency, never as an administrator.
// Every person is invented here and the environment is destroyed afterwards.
const fixture = JSON.parse(fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'fixture.json'), 'utf8'));
if (fixture.baseURL !== 'http://127.0.0.1' || fixture.mode !== 'local') {
  throw new Error('The registration pass accepts only the isolated local loopback fixture');
}
const output = process.env.REGISTRATION_OUTPUT!;
const statePath = path.join(process.env.SMOKE_STATE!, 'registration.json');
const passwords = [process.env.SMOKE_REPLACEMENT_PASSWORD!, process.env.SMOKE_INITIAL_PASSWORD!];
const rest = '/openmrs/ws/rest/v1';
const spa = '/openmrs/spa';
const viewports = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 820, height: 1180 },
  phone: { width: 390, height: 844 },
  narrow: { width: 320, height: 700 },
};
const attributes = {
  documentType: '6f5c0b8a-9e91-4d41-9a8c-8b0f3c2e7a11',
  documentNumber: 'c0d1a2b3-4e5f-4a6b-9c7d-8e9f0a1b2c3d',
  verification: 'a7e3f8c1-2d4b-4f9a-8c6e-1b2d3f4a5c6e',
  identification: '787f1ea9-1792-45e5-9076-699b1a0638cb',
  communication: 'ee0fb3c8-0432-4035-97c1-e2315d347310',
  responsibleType: '0f2f2f40-c978-491f-8931-8febaafeec84',
};
const medicalRecordType = '05a29f94-c0ed-11e2-94be-8c13b969e334';

interface State {
  location: string;
  users: Record<string, { username: string; password: string }>;
}
type Entry = Record<string, unknown>;

async function json(api: APIRequestContext, url: string, data?: unknown) {
  const response = data ? await api.post(`${rest}/${url}`, { data }) : await api.get(`${rest}/${url}`);
  const body = await response.text();
  expect(response.ok(), `${url.split('?')[0]} -> ${response.status()} ${body.slice(0, 600)}`).toBeTruthy();
  return JSON.parse(body);
}

async function openAdminSession(api: APIRequestContext) {
  for (const password of passwords) {
    const basic = Buffer.from(`admin:${password}`).toString('base64');
    const response = await api.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    if (response.ok() && (await response.json()).authenticated) return;
  }
  throw new Error('The synthetic administrator could not open a session');
}

const readState = (): State => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const save = (name: string, value: unknown) =>
  fs.writeFileSync(path.join(output, `${name}.json`), JSON.stringify(value, null, 2));
const clean = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Runs a flow as one profile and always leaves its evidence, whatever happens. */
async function asStaff(
  browser: Browser,
  profile: string,
  name: string,
  flow: (session: { page: Page; admin: APIRequestContext; api: APIRequestContext; report: Entry }) => Promise<void>,
) {
  const state = readState();
  const context = await browser.newContext({ baseURL: fixture.baseURL, viewport: viewports.desktop });
  const adminContext = await browser.newContext({ baseURL: fixture.baseURL });
  await openAdminSession(adminContext.request);
  const { username, password } = state.users[profile];
  const basic = Buffer.from(`${username}:${password}`).toString('base64');
  const session = await context.request.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
  expect((await session.json()).authenticated, `${profile} must be able to open a session`).toBeTruthy();
  await json(context.request, 'session', { sessionLocation: state.location, locale: 'es' });
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const problems = new Set<string>();
  page.on('pageerror', error => problems.add(error.message.slice(0, 300)));
  page.on('response', async response => {
    if (response.status() >= 400 && response.url().includes('/openmrs/')) {
      const url = new URL(response.url());
      const body = response.request().method() === 'POST' ? (await response.text().catch(() => '')).slice(0, 300) : '';
      problems.add(`${response.request().method()} ${response.status()} ${url.pathname} ${body}`.trim());
    }
  });
  const report: Entry = {};
  try {
    await flow({ page, admin: adminContext.request, api: context.request, report });
  } catch (error) {
    report.failed = String(error).slice(0, 900);
    report.messagesWhenFailed = await messages(page).catch(() => []);
    await shot(page, `${name}-failed`, true).catch(() => undefined);
    throw error;
  } finally {
    report.problems = [...problems];
    save(name, report);
    await context.close();
    await adminContext.close();
  }
}

const shot = (page: Page, name: string, fullPage = false) =>
  page.screenshot({ path: path.join(output, `${name}.png`), fullPage });
const notifications = '.cds--inline-notification, .cds--toast-notification, .cds--actionable-notification';
const messages = async (page: Page) =>
  (await page.locator(notifications).filter({ visible: true }).allInnerTexts()).map(clean).filter(Boolean);

/** Nothing may leave the screen at any width, every control needs a name and nothing may be cut. */
async function checkLayout(page: Page, name: string, rootSelector = 'main') {
  const layout: Entry[] = [];
  for (const [device, viewport] of Object.entries(viewports)) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(900);
    const entry = await page.evaluate(selector => {
      const isInsideScroller = (element: Element) => {
        for (let node = element.parentElement; node; node = node.parentElement) {
          if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(node).overflowX)) return true;
        }
        return false;
      };
      const visible = (element: Element) => (element as HTMLElement).checkVisibility({ visibilityProperty: true });
      const root = document.querySelector(selector) ?? document.body;
      const nameOf = (node: Element) => {
        const field = node as HTMLInputElement;
        return (field.innerText?.trim() || node.getAttribute('aria-label') || node.getAttribute('aria-labelledby') ||
          node.getAttribute('title') || [...(field.labels ?? [])].map(label => label.innerText.trim()).join(' '));
      };
      const controls = [...root.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea')]
        .filter(node => visible(node) && !node.closest('[aria-hidden=true]'));
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        outside: [...root.querySelectorAll('*')]
          .filter(node => visible(node) && node.getBoundingClientRect().right > innerWidth + 1 && !isInsideScroller(node))
          .map(node => `${node.tagName} ${node.className} ${node.textContent?.trim().slice(0, 40)}`).slice(0, 10),
        unnamed: controls.filter(node => !nameOf(node)).map(node => `${node.tagName} ${node.id} ${node.className}`).slice(0, 10),
        smallTargets: controls
          .map(node => ({ box: (node.closest('label') ?? node).getBoundingClientRect(), text: nameOf(node) }))
          .filter(({ box }) => box.width > 1 && (box.width < 24 || box.height < 24))
          .map(({ box, text }) => `${text} ${Math.round(box.width)}x${Math.round(box.height)}`).slice(0, 10),
        cutText: [...root.querySelectorAll('h1, h2, h3, h4, label, legend, p, button, select, span')]
          .filter(node => visible(node) && node.scrollWidth > node.clientWidth + 2 && node.clientWidth > 0 &&
            getComputedStyle(node).overflowX !== 'visible' && !node.closest('.cds--visually-hidden'))
          .map(node => `${node.tagName} ${node.textContent?.trim().slice(0, 60)}`).slice(0, 10),
        height: document.documentElement.scrollHeight,
      };
    }, rootSelector);
    layout.push({ device, ...entry });
    await shot(page, `${name}-${device}`, true);
    expect.soft(entry.overflow, `${name} ${device}: page overflow`).toBeLessThanOrEqual(1);
    expect.soft(entry.outside, `${name} ${device}: content outside the page`).toEqual([]);
    expect.soft(entry.unnamed, `${name} ${device}: controls without a name`).toEqual([]);
  }
  await page.setViewportSize(viewports.desktop);
  save(`layout-${name}`, layout);
}

// ---------- Admission form ----------
const openRegistration = async (page: Page) => {
  await page.goto(`${spa}/patient-registration`);
  await page.locator('#givenName').waitFor({ timeout: 90_000 });
  await page.locator('#insuranceType').waitFor();
  await page.waitForTimeout(1500);
};
const registerButton = (page: Page) => page.getByRole('button', { name: 'Registrar paciente', exact: true }).first();
const sectionTab = (page: Page, section: string, name: string, index = 0) =>
  page.locator(`#${section}`).getByRole('tab', { name, exact: true }).nth(index);
const progress = async (page: Page) =>
  clean((await page.getByText(/^(Faltan? \d+ datos?|Listo para registrar)$/).allInnerTexts()).join(' | '));

async function typeDate(page: Page, id: string, [day, month, year]: [string, string, string]) {
  const field = page.locator(`[id="${id}"]`);
  for (const [type, value] of [['day', day], ['month', month], ['year', year]] as const) {
    await field.locator(`[role=spinbutton][data-type=${type}]`).click();
    await page.keyboard.type(value, { delay: 40 });
  }
  await page.keyboard.press('Tab');
}

async function typeNames(page: Page, names: { givenName: string; middleName?: string; familyName: string; familyName2: string }) {
  for (const [id, value] of Object.entries(names)) await page.locator(`#${id}`).fill(value);
}

async function typeAddress(page: Page) {
  const values = { country: 'Perú', address1: 'LORETO', stateProvince: 'MAYNAS', countyDistrict: 'NAPO' };
  for (const [level, value] of Object.entries(values)) {
    const input = page.locator(`[id="address.${level}"]`);
    if (await input.count()) {
      await input.fill(value);
      await input.press('Tab');
    }
  }
}

const chooseInsurance = async (page: Page) => {
  const select = page.locator('#insuranceType');
  const options = await select.locator('option').allInnerTexts();
  const label = options.find(option => /autofinanc|particular/i.test(option)) ?? options.filter(Boolean)[1];
  await select.selectOption({ label });
  return options.map(clean).filter(Boolean);
};

const responsibleField = (page: Page, field: string) => page.locator(`[id="relationships[0].newPerson.${field}"]`);
const responsibleSearch = (page: Page) => page.locator('[id="relationships[0].relatedPersonUuid"]');
const primaryResponsible = (page: Page) => page.locator('[id="relationships[0].isCompanion"]');

/** The first family link opens by itself when somebody has to answer for the patient. */
async function chooseRelationship(page: Page, wanted: string[]) {
  const select = page.locator('[id="relationships[0].relationshipType"]');
  await select.waitFor();
  const options = (await select.locator('option').allInnerTexts()).map(clean);
  const relationship = wanted.find(name => options.includes(name));
  expect(relationship, `one of ${wanted} among ${options}`).toBeTruthy();
  await select.selectOption({ label: relationship });
  return options;
}

interface Responsible {
  /** Empty for someone without a document. Undefined leaves the field as it is. */
  document?: string;
  givenName: string;
  familyName: string;
  familyName2: string;
  age: string;
}

async function typeResponsible(page: Page, { document, age, ...names }: Responsible) {
  const section = page.locator('#responsiblePerson');
  await section.getByRole('tab', { name: 'Registrar nueva persona' }).click();
  if (document) await responsibleField(page, 'documentNumber').fill(document);
  if (document === '') await responsibleField(page, 'documentType').selectOption({ label: 'Sin documento' });
  for (const [field, value] of Object.entries(names)) await responsibleField(page, field).fill(value);
  await section.getByRole('tab', { name: 'No', exact: true }).click();
  await responsibleField(page, 'estimatedAge').fill(age);
  await page.locator('label[for="relationships-0-gender-female"]').click();
}

/** What has the focus, to know where the form takes the person. */
const focused = (page: Page) => page.evaluate(() => {
  const field = document.activeElement as HTMLInputElement | null;
  return { id: field?.id, name: field?.name, text: (field?.labels?.[0]?.innerText ?? field?.innerText ?? '').slice(0, 80) };
});
const responsibleMessages = async (page: Page) =>
  (await page.locator('#responsiblePerson').locator('[role=alert], .cds--form-requirement, [id$="-invalid-text"], [class*=radioFieldError]')
    .filter({ visible: true }).allInnerTexts()).map(clean).filter(Boolean);

/** Saves and tells where the person ends up, which is what they remember of the whole flow. */
async function submit(page: Page, name: string, report: Entry) {
  report.progressBeforeSaving = await progress(page);
  await registerButton(page).click();
  const success = page.locator(notifications).filter({ hasText: 'Nuevo Paciente Creado' });
  await success.waitFor({ timeout: 60_000 });
  report.successMessage = clean(await success.innerText());
  await page.waitForURL(url => !url.pathname.endsWith('/patient-registration'), { timeout: 60_000 });
  await page.waitForTimeout(6000);
  report.landing = page.url().replace(fixture.baseURL, '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':uuid');
  report.messagesAfterSaving = await messages(page);
  await shot(page, `${name}-landing`);
  return /HC (\S+)/.exec(report.successMessage as string)?.[1] ?? '';
}

async function readPatient(admin: APIRequestContext, search: string) {
  const found = (await json(admin, `patient?q=${encodeURIComponent(search)}&v=custom:(uuid)`)).results;
  expect(found, `patients found by ${search}`).toHaveLength(1);
  const uuid = found[0].uuid as string;
  const fields = 'uuid,identifiers:(identifier,identifierType:(uuid,display)),person:(gender,birthdate,birthdateEstimated,' +
    'names:(givenName,middleName,familyName,familyName2),addresses:(country,address1,stateProvince,countyDistrict,cityVillage,address4),' +
    'attributes:(attributeType:(uuid,display),value))';
  const patient = await json(admin, `patient/${uuid}?v=custom:(${fields})`);
  const relationships = (await json(admin, `relationship?person=${uuid}&v=custom:(personA:(uuid,display,gender,birthdateEstimated),` +
    'personB:(uuid),relationshipType:(uuid,displayAIsToB))')).results;
  const flags = await admin.get(`${rest}/patientflags/patientflag?patient=${uuid}&v=default`);
  return {
    uuid,
    patient,
    relationships,
    flags: flags.ok() ? (await flags.json()).results?.map((flag: any) => flag.display ?? flag.name ?? flag.message) : flags.status(),
    attribute: (type: string) => {
      const value = patient.person.attributes.find((item: any) => item.attributeType.uuid === type)?.value;
      return value?.display ?? value;
    },
  };
}

async function readPerson(admin: APIRequestContext, uuid: string) {
  const person = await json(admin, `person/${uuid}?v=custom:(uuid,display,age,birthdateEstimated,gender,attributes:(attributeType:(uuid),value))`);
  const value = (type: string) => {
    const found = person.attributes.find((item: any) => item.attributeType.uuid === type)?.value;
    return found?.display ?? found;
  };
  return { ...person, document: value(attributes.documentNumber), documentType: value(attributes.documentType) };
}

test('prepare the staff', async ({ context }) => {
  test.setTimeout(300_000);
  fs.mkdirSync(output, { recursive: true });
  const api = context.request;
  await openAdminSession(api);
  const location = (await json(api, 'location?tag=Login%20Location&v=default')).results[0]?.uuid ??
    (await json(api, 'location?v=default&limit=1')).results[0].uuid;
  await json(api, 'session', { sessionLocation: location, locale: 'es' });

  const roles = new Map<string, string>();
  for (let start = 0; ; start += 50) {
    const page = (await json(api, `role?v=custom:(uuid,name,display)&limit=50&startIndex=${start}`)).results;
    page.forEach((item: any) => roles.set(item.name ?? item.display, item.uuid));
    if (page.length < 50) break;
  }
  const profiles: Record<string, string[]> = {
    admision: ['SIHSALUS Login', 'Provider', 'Admision'],
    emergencia: ['SIHSALUS Login', 'Provider', 'Personal de Emergencia'],
    enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera', 'Admision'],
  };
  const users: State['users'] = {};
  for (const [profile, names] of Object.entries(profiles)) {
    expect(names.filter(name => !roles.has(name)), `roles of ${profile}`).toEqual([]);
    const username = `registro.${profile}`;
    const password = `Sintetica-${Date.now()}aA1`;
    const user = await json(api, 'user', {
      username, password, person: { gender: 'F', names: [{ givenName: 'Registro', familyName: 'Perfil' }] },
      roles: names.map(name => ({ uuid: roles.get(name) })),
    });
    await json(api, 'provider', { person: user.person.uuid, identifier: username });
    users[profile] = { username, password };
  }
  fs.writeFileSync(statePath, JSON.stringify({ location, users } satisfies State));
});

test('the server refuses the attribute types that content removed', async ({ context }) => {
  const api = context.request;
  await openAdminSession(api);
  const report: Entry = {};
  const removed = ['8b56eac7-5c76-4b9c-8c6f-1deab8d3fc47', '4697d0e6-5b24-416b-aee6-708cd9a3a1db', '70ce4571-2e2e-44da-a39f-9dae2a658606', 'a180fa5f-c44e-4490-a981-d7196b70c6ac'];
  for (const uuid of removed) {
    const type = await api.get(`${rest}/personattributetype/${uuid}`);
    const { identifier } = await json(api, 'idgen/identifiersource/8549f706-7e85-4c1d-9424-217d50a2988b/identifier', {});
    const response = await api.post(`${rest}/patient`, {
      data: {
        identifiers: [{ identifier, identifierType: medicalRecordType, location: readState().location, preferred: true }],
        person: { gender: 'M', names: [{ givenName: 'Atributo', familyName: 'Retirado' }], attributes: [{ attributeType: uuid, value: 'true' }] },
      },
    });
    report[uuid] = { type: type.status(), patient: response.status(), answer: (await response.text()).slice(0, 300) };
    expect.soft(response.ok(), `${uuid} is no longer accepted`).toBeFalsy();
  }
  save('removed-attributes', report);
});

test('admission sees what is missing and where @layout', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-empty', async ({ page, report }) => {
    await openRegistration(page);
    report.sections = (await page.locator('[class*=sectionNav]').allInnerTexts()).map(clean);
    report.progress = await progress(page);
    report.documentTypes = (await page.locator('#patient-document-type option').allInnerTexts()).map(clean);
    report.messages = await messages(page);
    await checkLayout(page, 'admission-empty');
    await registerButton(page).click();
    await page.waitForTimeout(1500);
    report.focused = await page.evaluate(() => {
      const field = document.activeElement as HTMLInputElement;
      return { id: field?.id, name: field?.name, label: field?.labels?.[0]?.innerText };
    });
    report.messagesAfterTrying = await messages(page);
    await shot(page, 'admission-errors', true);
    await checkLayout(page, 'admission-errors');
    expect.soft((report.focused as any).name ?? '', 'the focus goes to the document').toMatch(/^identifiers/);
  });
});

test('admission registers an adult with DNI and goes on with the patient', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-dni', async ({ page, admin, report }) => {
    await openRegistration(page);
    const lookup = page.locator('#identityLookup');
    await page.locator('#identityLookup input[name^="identifiers"]').first().fill('45678912');
    await lookup.getByText(/Sin coincidencias locales/).waitFor();
    report.lookup = clean(await lookup.innerText()).slice(0, 700);
    await typeNames(page, { givenName: 'Alonso', middleName: 'Mateo', familyName: 'Prueba', familyName2: 'Documentada' });
    await typeDate(page, 'birthdate', ['14', '05', '1990']);
    await page.locator('label[for="gender-option-male"]').click();
    await typeAddress(page);
    report.insuranceOptions = await chooseInsurance(page);
    await page.waitForTimeout(1200);
    await shot(page, 'admission-dni-filled', true);
    const number = await submit(page, 'admission-dni', report);
    expect.soft(number, 'the message shows the medical record number').not.toBe('');
    expect.soft(report.landing).toBe(`${spa}/search?query=${number}`);
    expect.soft((report.messagesAfterSaving as string[]).join(' ')).not.toMatch(/restringido/i);
    const banner = page.locator('[role=banner]').filter({ hasText: number });
    await banner.waitFor();
    report.nextSteps = (await banner.getByRole('button').allInnerTexts()).map(clean).filter(Boolean);
    const saved = await readPatient(admin, '45678912');
    report.saved = saved;
    expect.soft(saved.patient.identifiers.map((item: any) => item.identifier).sort()).toEqual([number, '45678912'].sort());
    expect.soft(saved.patient.person.names[0]).toMatchObject({ givenName: 'Alonso', familyName: 'Prueba', familyName2: 'Documentada' });
    expect.soft(saved.patient.person.birthdate).toMatch(/^1990-05-14/);
    expect.soft(saved.patient.person.addresses[0]).toMatchObject({ countyDistrict: 'NAPO' });
    await checkLayout(page, 'admission-landing', 'body');
  });
});

test('admission is warned before registering someone twice', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-duplicates', async ({ page, report }) => {
    await openRegistration(page);
    const lookup = page.locator('#identityLookup');
    await page.locator('#identityLookup input[name^="identifiers"]').first().fill('45678912');
    await lookup.getByText(/Ya existe un paciente con este documento/).waitFor();
    await shot(page, 'duplicate-document', true);
    await lookup.getByRole('button', { name: 'Abrir paciente existente' }).click();
    // Nothing was typed besides the document, but the form was touched.
    await page.waitForTimeout(4000);
    report.afterOpening = { url: page.url().replace(fixture.baseURL, ''), messages: await messages(page) };
    await shot(page, 'duplicate-open');

    await openRegistration(page);
    await page.locator('#patient-document-type').selectOption({ label: 'Sin documento' });
    await typeNames(page, { givenName: 'Alonso', familyName: 'Prueba', familyName2: 'Documentada' });
    const notice = page.getByText(/Ya hay pacientes parecidos/);
    await notice.waitFor();
    const link = page.getByRole('link', { name: /Ver a .* en otra pestaña/ }).first();
    report.similar = { text: clean(await link.locator('xpath=ancestor::li').innerText()), href: await link.getAttribute('href') };
    await notice.scrollIntoViewIfNeeded();
    await checkLayout(page, 'similar-patients');
    await typeDate(page, 'birthdate', ['02', '11', '2015']);
    await expect.soft(notice, 'another age is another person').toHaveCount(0);
  });
});

test('admission registers an adult without documents and with an estimated age', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-undocumented', async ({ page, admin, report }) => {
    await openRegistration(page);
    await page.locator('#patient-document-type').selectOption({ label: 'Sin documento' });
    report.note = clean(await page.locator('#identityLookup').innerText()).slice(0, 700);
    await typeNames(page, { givenName: 'Wilder', familyName: 'Sinpapeles', familyName2: 'Sintetico' });
    await sectionTab(page, 'demographics', 'No', 1).click();
    await page.locator('#yearsEstimated').fill('40');
    await page.locator('#yearsEstimated').press('Tab');
    await page.locator('label[for="gender-option-male"]').click();
    await typeAddress(page);
    await chooseInsurance(page);
    await page.waitForTimeout(1200);
    await shot(page, 'admission-undocumented-filled', true);
    const number = await submit(page, 'admission-undocumented', report);
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.patient.identifiers).toHaveLength(1);
    expect.soft(saved.patient.person.birthdateEstimated).toBe(true);
    expect.soft(saved.attribute(attributes.identification), 'identification status').toMatch(/parcial/i);
    expect.soft(saved.attribute(attributes.documentType), 'document type').toMatch(/sin documento|indocumentad/i);
  });
});

test('admission registers a child with the mother', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-child', async ({ page, admin, report }) => {
    await openRegistration(page);
    await page.locator('#identityLookup input[name^="identifiers"]').first().fill('91234567');
    await typeNames(page, { givenName: 'Killa', familyName: 'Infante', familyName2: 'Sintetica' });
    await typeDate(page, 'birthdate', ['10', '02', '2024']);
    await page.locator('label[for="gender-option-female"]').click();
    await page.getByRole('link', { name: 'Menor de edad: registrar responsable' }).waitFor();
    report.childNote = clean(await page.locator('#demographics').innerText()).slice(-260);
    report.foldedFields = clean(await page.locator('#filiation details').innerText());
    await page.locator('#filiation').scrollIntoViewIfNeeded();
    await checkLayout(page, 'admission-child');
    await typeAddress(page);
    await chooseInsurance(page);
    await registerButton(page).click();
    await page.waitForTimeout(1500);
    report.withoutResponsible = { messages: await responsibleMessages(page), focused: await focused(page) };
    expect.soft((report.withoutResponsible as any).focused.id, 'the focus goes to what is missing').toMatch(/^relationships\[0\]/);
    await shot(page, 'admission-child-without-responsible', true);
    report.relationshipOptions = await chooseRelationship(page, ['Madre']);
    await page.locator('#responsiblePerson').getByRole('tab', { name: 'Registrar nueva persona' }).click();
    await registerButton(page).click();
    await page.waitForTimeout(1500);
    report.withoutHerData = { messages: await responsibleMessages(page), focused: await focused(page) };
    expect.soft((report.withoutHerData as any).focused.id).toBe('relationships[0].newPerson.documentNumber');
    await checkLayout(page, 'admission-child-mother-errors');
    await typeResponsible(page, { document: '41234567', givenName: 'Yolanda', familyName: 'Sintetica', familyName2: 'Ficticia', age: '35' });
    // Nobody presses "Guardar acompañante o responsable": complete data is enough.
    await expect.soft(primaryResponsible(page), 'the only candidate is already chosen').toBeChecked();
    report.messagesWhenComplete = await responsibleMessages(page);
    await page.waitForTimeout(1200);
    await checkLayout(page, 'admission-child-responsible');
    const number = await submit(page, 'admission-child', report);
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.relationships.map((item: any) => item.relationshipType.displayAIsToB).join(' '), 'the mother is linked').toMatch(/madre/i);
    expect.soft(saved.relationships[0]?.personA.display).toMatch(/Yolanda/i);
    report.mother = await readPerson(admin, saved.relationships[0]?.personA.uuid);
    expect.soft((report.mother as any).document, 'the document of the mother').toBe('41234567');
    expect.soft((report.mother as any).documentType).toMatch(/dni/i);
  });
});

/** A child with everything except the person who answers for them. */
async function typeChild(page: Page, givenName: string, ageInDays: number) {
  await openRegistration(page);
  await page.locator('#patient-document-type').selectOption({ label: 'Sin documento' });
  await typeNames(page, { givenName, familyName: 'Infante', familyName2: 'Sintetica' });
  const [year, month, day] = new Date(Date.now() - ageInDays * 86_400_000).toISOString().slice(0, 10).split('-');
  await typeDate(page, 'birthdate', [day, month, year]);
  await page.locator('label[for="gender-option-female"]').click();
  await typeAddress(page);
  await chooseInsurance(page);
}

test('admission registers a newborn with her adolescent mother', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-newborn', async ({ page, admin, report }) => {
    await typeChild(page, 'Illari', 3);
    await chooseRelationship(page, ['Apoderado']);
    await typeResponsible(page, { document: '61234567', givenName: 'Nayra', familyName: 'Joven', familyName2: 'Sintetica', age: '15' });
    await responsibleField(page, 'estimatedAge').press('Tab');
    report.asGuardian = await responsibleMessages(page);
    expect.soft((report.asGuardian as string[]).join(' '), 'a guardian must be an adult').toMatch(/mayor de edad/i);
    await expect.soft(primaryResponsible(page)).toHaveCount(0);
    await shot(page, 'admission-newborn-young-guardian', true);
    await chooseRelationship(page, ['Madre']);
    await expect.soft(primaryResponsible(page), 'a mother can be younger').toBeChecked();
    report.asMother = await responsibleMessages(page);
    expect.soft(report.asMother).toEqual([]);
    // The optional button folds the data and it can be corrected.
    await page.getByRole('button', { name: 'Guardar acompañante o responsable' }).click();
    await page.waitForTimeout(800);
    report.focusedAfterSavingHer = await focused(page);
    await checkLayout(page, 'admission-newborn-folded');
    await page.getByRole('button', { name: 'Editar acompañante o responsable' }).click();
    report.focusedWhenEditing = await focused(page);
    const number = await submit(page, 'admission-newborn', report);
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.relationships).toHaveLength(1);
    report.mother = await readPerson(admin, saved.relationships[0]?.personA.uuid);
    expect.soft((report.mother as any).document).toBe('61234567');
    expect.soft((report.mother as any).age).toBe(15);
  });
});

test('admission finds a mother who is already registered', async ({ browser }) => {
  test.setTimeout(500_000);
  await asStaff(browser, 'admision', 'admission-known-mother', async ({ page, admin, report }) => {
    const mothers = async () => (await json(admin, 'person?q=61234567&v=custom:(uuid,display)')).results;
    const before = await mothers();
    expect(before).toHaveLength(1);
    await typeChild(page, 'Killari', 3);
    await chooseRelationship(page, ['Madre']);

    await responsibleSearch(page).fill('Zzyx Inexistente');
    const section = page.locator('#responsiblePerson');
    await section.getByText('No hay nadie registrado con esos datos.').waitFor();
    await checkLayout(page, 'responsible-not-found');
    await section.getByRole('button', { name: 'Registrar nueva persona' }).click();
    report.focusedToRegister = await focused(page);
    await responsibleField(page, 'documentNumber').fill('61234567');
    await section.getByText(/^Este documento ya es de Nayra/).waitFor();
    await checkLayout(page, 'responsible-known-document');
    await section.getByRole('button', { name: 'Usar esta persona' }).click();
    await section.getByRole('button', { name: 'Elegir otra persona' }).waitFor();
    report.focusedAfterUsingHer = await focused(page);
    await shot(page, 'responsible-chosen', true);

    await section.getByRole('button', { name: 'Elegir otra persona' }).click();
    report.focusedToChooseAgain = await focused(page);
    await responsibleSearch(page).fill('61234567');
    const suggestion = section.locator('ul li button').first();
    await suggestion.waitFor();
    report.suggestions = (await section.locator('ul li').allInnerTexts()).map(clean);
    await checkLayout(page, 'responsible-suggestions');
    await suggestion.click();
    await expect.soft(primaryResponsible(page)).toBeChecked();
    const number = await submit(page, 'admission-known-mother', report);
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.relationships.map((item: any) => item.personA.uuid)).toEqual([before[0].uuid]);
    expect.soft(await mothers(), 'she is not created again').toHaveLength(1);
  });
});

test('admission registers a patient brought by the police', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-police', async ({ page, admin, report }) => {
    await openRegistration(page);
    await sectionTab(page, 'demographics', 'No', 0).click();
    await sectionTab(page, 'demographics', 'No', 1).click();
    await page.locator('#yearsEstimated').fill('45');
    await page.locator('#yearsEstimated').press('Tab');
    await page.locator('label[for="gender-option-male"]').click();
    await chooseInsurance(page);
    const informant = page.locator('#patient-informant');
    report.informants = (await informant.locator('option').allInnerTexts()).map(clean);
    await page.locator('[id="relationships[0].relationshipType"]').waitFor();
    report.progressWithoutInformant = await progress(page);
    await informant.selectOption({ label: 'Policía Nacional (PNP)' });
    await expect.soft(page.locator('[id="relationships[0].relationshipType"]'), 'no relative is asked for').toHaveCount(0);
    await page.waitForTimeout(1200);
    await checkLayout(page, 'admission-police');
    const number = await submit(page, 'admission-police', report);
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.relationships).toEqual([]);
    expect.soft(saved.attribute(attributes.identification), 'identification status').toMatch(/pendiente/i);
    expect.soft(saved.attribute(attributes.responsibleType), 'who brought the patient').toMatch(/polic/i);
  });
});

test('admission registers a patient nobody can identify', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'admision', 'admission-unidentified', async ({ page, admin, report }) => {
    await openRegistration(page);
    await page.locator('#givenName').fill('Escrito');
    await sectionTab(page, 'demographics', 'No', 0).click();
    await expect.soft(page.locator('#givenName')).toHaveCount(0);
    await sectionTab(page, 'demographics', 'Sí', 0).click();
    await expect.soft(page.locator('#givenName'), 'the name comes back').toHaveValue('Escrito');
    await sectionTab(page, 'demographics', 'No', 0).click();
    await sectionTab(page, 'demographics', 'No', 1).click();
    await page.locator('#yearsEstimated').fill('30');
    await page.locator('#yearsEstimated').press('Tab');
    await page.locator('label[for="gender-option-male"]').click();
    await chooseInsurance(page);
    report.documentType = await page.locator('#patient-document-type').evaluate((select: HTMLSelectElement) => select.selectedOptions[0]?.text);
    report.relationshipOptions = await chooseRelationship(page, ['Otro', 'Apoderado', 'Hermano']);
    await typeResponsible(page, { givenName: 'Vecina', familyName: 'Sintetica', familyName2: 'Ficticia', age: '35' });
    await expect.soft(primaryResponsible(page)).toBeChecked();
    await page.waitForTimeout(1200);
    await checkLayout(page, 'admission-unidentified');
    const number = await submit(page, 'admission-unidentified', report);
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.patient.identifiers).toHaveLength(1);
    expect.soft(saved.attribute(attributes.identification), 'identification status').toMatch(/pendiente/i);
    expect.soft(JSON.stringify(saved.patient.person.names)).not.toContain('Escrito');
  });
});

test('leaving the form asks first only when something was typed', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'admision', 'admission-cancel', async ({ page, report }) => {
    await page.goto(`${spa}/home`);
    await page.waitForTimeout(4000);
    await openRegistration(page);
    await page.getByRole('button', { name: 'Cancelar' }).first().click();
    await page.waitForTimeout(4000);
    report.untouched = { url: page.url().replace(fixture.baseURL, ''), text: clean(await page.locator('body').innerText()).slice(0, 200) };
    await openRegistration(page);
    await page.locator('#givenName').fill('Algo');
    await page.locator('#givenName').press('Tab');
    await page.getByRole('button', { name: 'Cancelar' }).first().click();
    await page.waitForTimeout(2500);
    report.question = clean((await page.locator('.cds--modal-container').filter({ visible: true }).allInnerTexts()).join(' '));
    await shot(page, 'admission-cancel-question');
    expect.soft(report.question, 'typed data is not lost without asking').not.toBe('');
  });
});

test('clinical staff end in the chart and can correct the details', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'enfermera', 'clinical-registration', async ({ page, admin, report }) => {
    await openRegistration(page);
    await page.locator('#identityLookup input[name^="identifiers"]').first().fill('45678913');
    await typeNames(page, { givenName: 'Berta', familyName: 'Clinica', familyName2: 'Sintetica' });
    await typeDate(page, 'birthdate', ['01', '01', '1985']);
    await page.locator('label[for="gender-option-female"]').click();
    await typeAddress(page);
    await chooseInsurance(page);
    await page.waitForTimeout(1200);
    await submit(page, 'clinical-registration', report);
    expect.soft(report.landing).toMatch(/\/patient\/:uuid\/chart/);
    const saved = await readPatient(admin, '45678913');
    await page.goto(`${spa}/patient/${saved.uuid}/edit`);
    await page.locator('#mobilePhone').waitFor({ timeout: 90_000 });
    report.editedNames = await page.locator('#givenName').inputValue();
    await page.locator('#mobilePhone').fill('987654321');
    await page.waitForTimeout(800);
    await checkLayout(page, 'clinical-edit');
    await page.getByRole('button', { name: 'Actualizar Paciente' }).first().click();
    await page.waitForURL(/\/chart/, { timeout: 60_000 });
    await page.waitForTimeout(3000);
    report.afterEditing = await messages(page);
    const phone = (await readPatient(admin, '45678913')).patient.person.attributes.find((item: any) => item.value === '987654321');
    expect.soft(phone, 'the new phone is stored').toBeTruthy();
  });
});

// ---------- Emergency ----------
const openEmergency = async (page: Page) => {
  await page.goto(`${spa}/emergency`);
  await page.getByRole('button', { name: 'Agregar paciente' }).first().click({ timeout: 90_000 });
  await page.getByText('Registro rápido de emergencias').waitFor();
};

async function sendToQueue(page: Page, name: string, report: Entry) {
  const send = page.getByRole('button', { name: /^Enviar a (atención inmediata|cola de triaje)$/ });
  await send.waitFor({ timeout: 60_000 });
  report.messagesAfterSaving = await messages(page);
  await shot(page, `${name}-registered`);
  if (!(await send.isEnabled())) await page.getByText('Urgencia', { exact: true }).click();
  await send.click();
  await page.getByText('Confirmado', { exact: true }).first().waitFor();
  await page.waitForTimeout(2500);
  report.confirmation = clean(await page.locator('body').innerText()).slice(-900);
  report.messagesAfterQueueing = await messages(page);
  await shot(page, `${name}-confirmation`);
}

async function readQueueRow(page: Page, text: string) {
  await page.goto(`${spa}/emergency`);
  const row = page.getByRole('row').filter({ hasText: text }).first();
  await row.waitFor({ timeout: 90_000 });
  const headers = (await page.getByRole('columnheader').allInnerTexts()).map(clean);
  const cells = (await row.getByRole('cell').allInnerTexts()).map(clean);
  return Object.fromEntries(headers.map((header, index) => [header || index, cells[index]]));
}

test('emergency registers a patient nobody can identify with the mother', async ({ browser }) => {
  test.setTimeout(500_000);
  await asStaff(browser, 'emergencia', 'emergency-unidentified', async ({ page, admin, report }) => {
    await openEmergency(page);
    await checkLayout(page, 'emergency-search', 'body');
    await page.getByRole('button', { name: 'Sin identificar o sin poder comunicarse' }).click();
    await page.locator('#gender-unknown').selectOption({ label: 'Masculino' });
    await page.locator('#yearsEstimated').fill('30');
    report.communicationOptions = (await page.locator('#communicationCondition option').allInnerTexts()).map(clean);
    report.responsibleOptions = (await page.locator('#responsibleType option').allInnerTexts()).map(clean);
    await page.locator('#communicationCondition').selectOption({ label: 'Inconsciente' });
    await page.locator('#responsibleType').selectOption({ label: 'Madre' });
    await page.locator('#companionName').fill('Delia Sintetica Ficticia');
    await page.locator('#companionAge').fill('55');
    await checkLayout(page, 'emergency-unidentified', 'body');
    await page.getByRole('button', { name: 'Registrar paciente', exact: true }).click();
    await sendToQueue(page, 'emergency-unidentified', report);
    const number = /\((\w+)\)/.exec(report.confirmation as string)?.[1] ?? '';
    report.number = number;
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.attribute(attributes.identification), 'identification status').toMatch(/pendiente/i);
    expect.soft(saved.attribute(attributes.communication), 'communication').toMatch(/inconsciente/i);
    expect.soft(saved.attribute(attributes.responsibleType), 'type of responsible person').toMatch(/madre/i);
    expect.soft(saved.patient.identifiers).toHaveLength(1);
    expect.soft(saved.patient.person.addresses ?? []).toEqual([]);
    report.visits = (await json(admin, `visit?patient=${saved.uuid}&v=custom:(uuid,visitType:(display),attributes:(attributeType:(display),value))`)).results;
    expect.soft(JSON.stringify(report.visits), 'without permission to link her, the visit keeps the mother').toContain('Delia Sintetica Ficticia');
    report.queueRow = await readQueueRow(page, number);
    await checkLayout(page, 'emergency-queue');
  });
});

test('emergency registers someone who arrived alone', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'emergencia', 'emergency-alone', async ({ page, admin, report }) => {
    await openEmergency(page);
    await page.getByRole('button', { name: 'Registrar nuevo paciente' }).click();
    await page.locator('#identifier').fill('45678914');
    await page.locator('#familyName').fill('Solitario');
    await page.locator('#givenName').fill('Efrain');
    await page.locator('#gender').selectOption({ label: 'Masculino' });
    await page.getByRole('tab', { name: 'No', exact: true }).first().click();
    await page.locator('#gender-unknown').selectOption({ label: 'Masculino' });
    await page.locator('#yearsEstimated').fill('60');
    await page.locator('#communicationCondition').selectOption({ label: 'Desorientado' }).catch(async () => {
      await page.locator('#communicationCondition').selectOption({ index: 2 });
    });
    await page.locator('#responsibleType').selectOption({ label: 'Llegó sin acompañante' });
    await expect.soft(page.locator('#companionName')).toHaveCount(0);
    await page.getByRole('button', { name: 'Registrar paciente', exact: true }).click();
    await sendToQueue(page, 'emergency-alone', report);
    const number = /\((\w+)\)/.exec(report.confirmation as string)?.[1] ?? '';
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.patient.identifiers, 'the document typed before is not of this patient').toHaveLength(1);
    expect.soft(saved.attribute(attributes.responsibleType)).toBeTruthy();
    expect.soft(JSON.stringify(saved.patient)).not.toMatch(/Solitario|45678914/);
  });
});

test('emergency finds a patient with the keyboard', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'emergencia', 'emergency-keyboard', async ({ page, report }) => {
    await openEmergency(page);
    await page.locator('#patient-search').fill('45678912');
    const result = page.locator('ul li button').filter({ hasText: /Alonso/i }).first();
    await result.waitFor({ timeout: 60_000 });
    report.result = clean(await result.innerText());
    await checkLayout(page, 'emergency-results', 'body');
    await page.locator('#patient-search').focus();
    let reached = false;
    for (let step = 0; step < 12 && !reached; step += 1) {
      await page.keyboard.press('Tab');
      reached = await result.evaluate(button => document.activeElement === button);
    }
    expect.soft(reached, 'the result is reached with Tab').toBe(true);
    await shot(page, 'emergency-keyboard-focus');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Cambiar' }).waitFor();
    await checkLayout(page, 'emergency-selected', 'body');
  });
});

test('the list of places helps to write the address @address', async ({ browser }) => {
  test.setTimeout(300_000);
  const moment = process.env.REGISTRATION_PASS ?? 'first-start';
  await asStaff(browser, 'admision', `address-${moment}`, async ({ page, api, report }) => {
    const levels = await api.get('/openmrs/module/addresshierarchy/ajax/getOrderedAddressHierarchyLevels.form');
    report.levels = { status: levels.status(), body: (await levels.text()).slice(0, 400) };
    await openRegistration(page);
    report.warning = await messages(page);
    const contact = page.locator('#contact');
    await contact.scrollIntoViewIfNeeded();
    report.labels = (await contact.locator('label').allInnerTexts()).map(clean);
    await shot(page, `address-${moment}`);
    if (levels.ok()) {
      const department = page.locator('[id="address.address1"]');
      await department.fill('lor');
      await page.waitForTimeout(3000);
      report.suggestions = (await page.getByRole('option').filter({ visible: true }).allInnerTexts()).map(clean).slice(0, 10);
      await shot(page, `address-${moment}-suggestions`);
    }
  });
});
