import { expect, type APIRequestContext, type Browser, type BrowserContextOptions, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

// What every suite that works as staff needs. Everybody in them is invented and the
// environment is destroyed afterwards.
export const fixture = JSON.parse(fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'fixture.json'), 'utf8'));
if (fixture.baseURL !== 'http://127.0.0.1' || fixture.mode !== 'local') {
  throw new Error('Suites with staff accept only the isolated local loopback fixture');
}

export const rest = '/openmrs/ws/rest/v1';
export const spa = '/openmrs/spa';
export const medicalRecordType = '05a29f94-c0ed-11e2-94be-8c13b969e334';
export const dniType = '550e8400-e29b-41d4-a716-446655440001';
export const medicalRecordSource = '8549f706-7e85-4c1d-9424-217d50a2988b';
export const viewports = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 820, height: 1180 },
  phone: { width: 390, height: 844 },
  narrow: { width: 320, height: 700 },
};
export type Entry = Record<string, unknown>;
export interface State {
  location: string;
  users: Record<string, { username: string; password: string; provider: string }>;
}
export interface StaffSession {
  page: Page;
  admin: APIRequestContext;
  api: APIRequestContext;
  report: Entry;
}

export const clean = (text: string) => text.replace(/\s+/g, ' ').trim();
/** The server keeps `&`, `<` and `>` escaped in everything it saves. The application gives them back when it reads them. */
export const asWritten = (text: string) =>
  text.replace(/&(amp|gt|lt);/g, (_found, name: string) => ({ amp: '&', gt: '>', lt: '<' })[name]!);
export const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace('Z', '+0000');
/** What the server's modules ask for without ever creating it. */
const neverCreated = ['Delete Cashier Bills'];
const passwords = [process.env.SMOKE_REPLACEMENT_PASSWORD!, process.env.SMOKE_INITIAL_PASSWORD!];

export async function json(api: APIRequestContext, url: string, data?: unknown) {
  const response = data ? await api.post(`${rest}/${url}`, { data }) : await api.get(`${rest}/${url}`);
  const body = await response.text();
  expect(response.ok(), `${url.split('?')[0]} -> ${response.status()} ${body.slice(0, 600)}`).toBeTruthy();
  return JSON.parse(body);
}

export async function openAdminSession(api: APIRequestContext) {
  for (const password of passwords) {
    const basic = Buffer.from(`admin:${password}`).toString('base64');
    const response = await api.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    if (response.ok() && (await response.json()).authenticated) return;
  }
  throw new Error('The synthetic administrator could not open a session');
}

/** Everything of a resource, by name. */
export async function readAll(api: APIRequestContext, resource: string) {
  const found = new Map<string, string>();
  for (let start = 0; ; start += 50) {
    const page = (await json(api, `${resource}?v=custom:(uuid,name,display)&limit=50&startIndex=${start}`)).results;
    page.forEach((item: any) => found.set(item.name ?? item.display, item.uuid));
    if (page.length < 50) return found;
  }
}

/** Registers an invented patient. */
export async function createPatient(api: APIRequestContext, location: string, person: Entry, name: Entry, dni?: string) {
  const { identifier } = await json(api, `idgen/identifiersource/${medicalRecordSource}/identifier`, {});
  const { uuid } = await json(api, 'patient', {
    identifiers: [
      { identifier, identifierType: medicalRecordType, location, preferred: true },
      ...(dni ? [{ identifier: dni, identifierType: dniType, location, preferred: false }] : []),
    ],
    person: { ...person, names: [{ ...name, preferred: true }] },
  });
  return uuid as string;
}

export interface AttendedPatient { uuid: string; visit: string }
const clinicianRole = '240b26f9-dd88-4172-823d-4a8bfeb7841f';
/** An encounter as the pages of the hospital save it, in the visit of the patient and signed by somebody. */
export const recordEncounter = (
  api: APIRequestContext, provider: string, { uuid, visit }: AttendedPatient, encounterType: string, location: string, obs: Entry[] = [],
) => json(api, 'encounter', { encounterProviders: [{ encounterRole: clinicianRole, provider }], encounterType, location, obs, patient: uuid, visit });

export interface ServerBed {
  id: number; number: string; patients: string[]; position: string; status: string; tags: string[]; type: string; uuid: string; ward: string;
}
/** The beds as the server has them, by their number. */
export async function readBeds(admin: APIRequestContext) {
  const fields = 'custom:(ward:(uuid,display),bedLayouts:(rowNumber,columnNumber,bedNumber,bedId,bedUuid,status,bedType:(name),' +
    'bedTagMaps:(uuid,bedTag:(uuid,name)),patients:(uuid)))';
  const { results } = await json(admin, `admissionLocation?v=${fields}`);
  const beds: Record<string, ServerBed> = {};
  for (const { bedLayouts, ward } of results) {
    for (const bed of bedLayouts.filter((item: any) => item.bedUuid)) {
      beds[bed.bedNumber] = {
        id: bed.bedId, number: bed.bedNumber, patients: bed.patients.map(({ uuid }: any) => uuid),
        position: `${bed.rowNumber}/${bed.columnNumber}`, status: bed.status, tags: bed.bedTagMaps.map((map: any) => map.bedTag.name).sort(),
        type: bed.bedType?.name, uuid: bed.bedUuid, ward: ward.uuid,
      };
    }
  }
  return beds;
}
export const assignBed = (api: APIRequestContext, bed: ServerBed, patientUuid: string, encounterUuid: string) =>
  json(api, `beds/${bed.id}`, { encounterUuid, patientUuid });
export const freeBed = async (api: APIRequestContext, bed: ServerBed, patientUuid: string) =>
  expect((await api.delete(`${rest}/beds/${bed.id}?patientUuid=${patientUuid}`)).ok(), `${bed.number} is free`).toBeTruthy();

/** A patient as the server has it, with the people who answer for them and the flags of the chart. */
export async function readPatient(admin: APIRequestContext, search: string) {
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

export const notifications = '.cds--inline-notification, .cds--toast-notification, .cds--actionable-notification';
export const messages = async (page: Page) =>
  (await page.locator(notifications).filter({ visible: true }).allInnerTexts()).map(clean).filter(Boolean);

/** What the page has just sent to the printer. */
export async function readPrinted(page: Page) {
  await expect.poll(() => page.evaluate(() => (window as any).lastPrinted), 'something is printed').toBeTruthy();
  return clean(await page.evaluate(() => {
    const text = (window as any).lastPrinted;
    delete (window as any).lastPrinted;
    return text;
  }));
}

/** Types a date where the day, the month and the year have their own box. A range has two dates: the first is 0. */
export async function typeDate(page: Page, field: Locator, [day, month, year]: [string, string, string], index = 0) {
  for (const [type, value] of [['day', day], ['month', month], ['year', year]] as const) {
    await field.locator(`[role=spinbutton][data-type=${type}]`).nth(index).click();
    await page.keyboard.type(value, { delay: 40 });
  }
  await page.keyboard.press('Tab');
}

/** A date of these days, as `typeDate` needs it. */
export function daysAgo(days: number): [string, string, string] {
  const date = new Date(Date.now() - days * 86_400_000);
  return [String(date.getDate()).padStart(2, '0'), String(date.getMonth() + 1).padStart(2, '0'), String(date.getFullYear())];
}

/** The row of a list that has a text, for example a name or a number. ORD-1 is not ORD-10. */
export const rowWith = (page: Page, text: string) =>
  page.getByRole('row').filter({ hasText: new RegExp(`${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`) }).first();

/** The cells of a row, each one under the title of its column. */
export async function readRow(page: Page, text: string) {
  const row = rowWith(page, text);
  await row.waitFor({ timeout: 90_000 });
  const headers = (await page.getByRole('columnheader').allInnerTexts()).map(clean);
  const cells = (await row.getByRole('cell').allInnerTexts()).map(clean);
  return Object.fromEntries(headers.map((header, index) => [header || index, cells[index]]));
}

/** Waits until the page has asked for everything it needs. */
export async function settle(page: Page) {
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
}

/** The dialog that is open. */
export const dialog = (page: Page) => page.locator('.cds--modal-container').filter({ visible: true });

/** The form that is open beside its list. */
export const openForm = (page: Page) => page.locator('form').filter({ visible: true }).last();
export const field = (form: Locator, label: string) => form.getByRole('textbox', { name: label, exact: true });
export const list = (form: Locator, label: string) => form.getByRole('combobox', { name: label, exact: true });
/** Boxes and circles are pressed on their text. */
export const tick = (form: Locator, text: string) => form.locator('label').filter({ hasText: text }).last().click();
export const chosenIn = async (options: Locator) =>
  clean(await options.evaluate((element: HTMLSelectElement) => element.selectedOptions[0]?.text ?? ''));

/** Waits for the notice that says that something was done. */
export async function readDone(page: Page, title: string) {
  // A notice goes away by itself: every one that was seen is told when the expected one does not come.
  const seen = new Set<string>();
  await expect.poll(async () => {
    for (const message of await messages(page)) seen.add(message);
    return [...seen].join(' · ');
  }, { message: title, timeout: 60_000 }).toContain(title);
  return messages(page);
}

/**
 * Fills every empty visible control of the clinical form that is open, as a user would, and tells what it did. A number
 * takes the value of the first pattern that its label matches.
 */
export async function fillForm(page: Page, numbers: Array<[RegExp, string]> = []) {
  const done: string[] = [];
  const label = (control: Locator) => control.evaluate(node => {
    const input = node as HTMLInputElement;
    const text = input.labels?.[0]?.textContent || document.getElementById(input.getAttribute('aria-labelledby')?.split(' ')[0] ?? '')?.textContent;
    return (text || input.closest('.cds--form-item, .cds--list-box__wrapper')?.textContent || input.id).trim().slice(0, 120);
  });
  const step = async (control: Locator, action: (name: string) => Promise<string | undefined>) => {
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

export const table = (page: Page, name: string) => page.getByRole('table', { name, exact: true });
/** What the first column with a name says in every row in sight. */
export const namesOf = async (page: Page, name: string, column = 0) =>
  // All the rows at once: they may change while they are read.
  (await table(page, name).locator('tbody > tr').filter({ visible: true }).evaluateAll(
    (rows, position) => rows.map(row => (row.querySelectorAll('td')[position] as HTMLElement | undefined)?.innerText ?? ''), column,
  )).map(clean);

/** What leaves the screen, has no name, is cut or is hard to press at the current width. */
export async function inspectLayout(page: Page, rootSelector = 'main') {
  return page.evaluate(selector => {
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
        node.getAttribute('title') || [...(field.labels ?? [])].map(label => label.textContent?.trim()).join(' ') ||
        node.querySelector('img[alt]')?.getAttribute('alt') || node.querySelector('svg title')?.textContent?.trim());
    };
    const controls = [...root.querySelectorAll('button, a[href], input:not([type=hidden]), select, textarea')]
      .filter(node => visible(node) && !node.closest('[aria-hidden=true]'));
    return {
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      outside: [...root.querySelectorAll('*')]
        .filter(node => visible(node) && node.getBoundingClientRect().right > innerWidth + 1 && !isInsideScroller(node))
        .map(node => `${node.tagName} ${node.className} ${node.textContent?.trim().slice(0, 40)}`).slice(0, 10),
      // A panel that has to be moved sideways. Tables, tabs and code may do it; a form may not.
      sideways: [...root.querySelectorAll('*')]
        .filter(node => visible(node) && node.scrollWidth > node.clientWidth + 2 && node.clientWidth > 0 &&
          ['auto', 'scroll'].includes(getComputedStyle(node).overflowX) && !node.querySelector('table') &&
          !node.closest('table, pre, textarea, input, [role=tablist]') && !node.matches('textarea, input'))
        .map(node => `${node.tagName} ${String(node.className).slice(0, 80)} ${node.scrollWidth}/${node.clientWidth}`).slice(0, 10),
      // What can be pressed but stays behind the edge of a box that hides what does not fit and cannot be moved.
      cutControls: controls.filter(node => {
        const box = node.getBoundingClientRect();
        if (box.width <= 1 || box.height <= 1) return false;
        for (let parent = node.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
          const { overflowX } = getComputedStyle(parent);
          if (['auto', 'scroll'].includes(overflowX)) return false;
          const edge = parent.getBoundingClientRect();
          if (['hidden', 'clip'].includes(overflowX) && edge.width > 1 && (box.right > edge.right + 2 || box.left < edge.left - 2)) return true;
        }
        return false;
      }).map(node => `${node.tagName} ${nameOf(node)}`.slice(0, 100)).slice(0, 10),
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
}

/** The staff of one suite: it creates them, opens their sessions and keeps the evidence. */
export function staffSuite(name: string, output: string) {
  const statePath = path.join(process.env.SMOKE_STATE!, `${name}.json`);
  const readState = (): State => JSON.parse(fs.readFileSync(statePath, 'utf8'));
  const save = (file: string, value: unknown) =>
    fs.writeFileSync(path.join(output, `${file}.json`), JSON.stringify(value, null, 2));
  const shot = (page: Page, file: string, fullPage = false) =>
    page.screenshot({ animations: 'disabled', path: path.join(output, `${file}.png`), fullPage });

  /** Leaves an administrator session open in `api` and one account for each profile, with the roles of the content package. */
  async function prepareStaff(api: APIRequestContext, profiles: Record<string, string[]>, proposed: Record<string, string[]> = {}) {
    fs.mkdirSync(output, { recursive: true });
    await openAdminSession(api);
    const location = (await json(api, 'location?tag=Login%20Location&v=default')).results[0]?.uuid ??
      (await json(api, 'location?v=default&limit=1')).results[0].uuid;
    await json(api, 'session', { sessionLocation: location, locale: 'es' });
    const roles = await readAll(api, 'role');
    const users: State['users'] = {};
    for (const [profile, names] of Object.entries(profiles)) {
      expect(names.filter(role => !roles.has(role)), `roles of ${profile}`).toEqual([]);
      const uuids = names.map(role => roles.get(role)!);
      if (proposed[profile]) {
        // A grant that is only proposed for the content package. It lives in this disposable database.
        const privileges = await readAll(api, 'privilege');
        // An app may also propose the privilege itself.
        for (const privilege of proposed[profile].filter(name => (name.startsWith('app:') || neverCreated.includes(name)) && !privileges.has(name))) {
          privileges.set(privilege, (await json(api, 'privilege', { name: privilege, description: 'Synthetic runtime check of a proposed privilege' })).uuid);
        }
        expect(proposed[profile].filter(privilege => !privileges.has(privilege)), `privileges of ${profile}`).toEqual([]);
        uuids.push((await json(api, 'role', {
          name: `Propuesta ${profile}`,
          description: 'Synthetic runtime check of a proposed grant',
          privileges: proposed[profile].map(privilege => ({ uuid: privileges.get(privilege) })),
        })).uuid);
      }
      const username = `${name}.${profile}`;
      const password = `Sintetica-${Date.now()}aA1`;
      const user = await json(api, 'user', {
        username, password, person: { gender: 'F', names: [{ givenName: 'Perfil', familyName: profile }] },
        roles: uuids.map(uuid => ({ uuid })),
      });
      const provider = await json(api, 'provider', { person: user.person.uuid, identifier: username });
      users[profile] = { username, password, provider: provider.uuid };
    }
    fs.writeFileSync(statePath, JSON.stringify({ location, users } satisfies State));
    return readState();
  }

  /** Runs a flow as one profile and always leaves its evidence, whatever happens. */
  async function asStaff(
    browser: Browser,
    profile: string,
    file: string,
    flow: (session: StaffSession) => Promise<void>,
    options: BrowserContextOptions = {},
  ) {
    const state = readState();
    const context = await browser.newContext({ baseURL: fixture.baseURL, viewport: viewports.desktop, ...options });
    const adminContext = await browser.newContext({ baseURL: fixture.baseURL });
    await openAdminSession(adminContext.request);
    const { username, password } = state.users[profile];
    const basic = Buffer.from(`${username}:${password}`).toString('base64');
    const session = await context.request.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    expect((await session.json()).authenticated, `${profile} must be able to open a session`).toBeTruthy();
    await json(context.request, 'session', { sessionLocation: state.location, locale: 'es' });
    // Nobody can see the window for printing: what goes to paper is kept instead.
    await context.addInitScript(() => {
      window.print = () => { (window.top as any).lastPrinted = document.body.innerText; };
    });
    const page = await context.newPage();
    page.setDefaultTimeout(45_000);
    // A suite that answers for another server blocks the service worker, and the app says so over the page.
    const offlineNotice = page.locator(notifications).filter({ hasText: 'Modo sin conexión no disponible' }).first();
    await page.addLocatorHandler(offlineNotice, () => offlineNotice.locator('button[class*="close-button"]').click());
    const problems = new Set<string>();
    page.on('pageerror', error => problems.add(error.message.slice(0, 300)));
    page.on('response', async response => {
      if (response.status() >= 400 && response.url().includes('/openmrs/')) {
        const url = new URL(response.url());
        const body = response.request().method() === 'POST' ? (await response.text().catch(() => '')).slice(0, 300) : '';
        problems.add(`${response.request().method()} ${response.status()} ${url.pathname} ${body}`.trim());
      } else if (/\/emrapi\/(inpatient|maternal)\//.test(response.url())) {
        // This module answers 200 with its error written where the list should be.
        const answer = await response.json().catch(() => ({ results: [] }));
        if (!Array.isArray(answer.results)) {
          const reason = answer.localizedMessage ?? answer.message ?? answer.cause?.message ?? Object.keys(answer).join(', ');
          problems.add(`GET 200 ${new URL(response.url()).pathname} without its list: ${String(reason).slice(0, 300)}`);
        }
      }
    });
    const report: Entry = {};
    try {
      await flow({ page, admin: adminContext.request, api: context.request, report });
    } catch (error) {
      report.failed = String(error).slice(0, 900);
      report.messagesWhenFailed = await messages(page).catch(() => []);
      await shot(page, `${file}-failed`, true).catch(() => undefined);
      throw error;
    } finally {
      report.problems = [...problems];
      save(file, report);
      await context.close();
      await adminContext.close();
    }
  }

  /** Nothing may leave the screen at any width, every control needs a name and nothing may be cut. */
  async function checkLayout(page: Page, file: string, rootSelector = 'main') {
    const layout: Entry[] = [];
    for (const [device, viewport] of Object.entries(viewports)) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(900);
      const entry = await inspectLayout(page, rootSelector);
      layout.push({ device, ...entry });
      await shot(page, `${file}-${device}`, true);
      expect.soft(entry.overflow, `${file} ${device}: page overflow`).toBeLessThanOrEqual(1);
      expect.soft(entry.outside, `${file} ${device}: content outside the page`).toEqual([]);
      expect.soft(entry.cutControls, `${file} ${device}: controls behind an edge`).toEqual([]);
      expect.soft(entry.unnamed, `${file} ${device}: controls without a name`).toEqual([]);
    }
    await page.setViewportSize(viewports.desktop);
    await page.waitForTimeout(500);
    save(`layout-${file}`, layout);
  }

  return { asStaff, checkLayout, prepareStaff, readState, save, shot };
}
