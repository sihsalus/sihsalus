import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  clean, createPatient, dialog, hoursAgo, json, messages, readPrinted, rest, rowWith, settle, spa, staffSuite, typeDate, type Entry,
} from './staff';

// The inventory as the staff of a pharmacy: what they see, what they register and who approves it.
// Everybody and every batch is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('inventario', process.env.INVENTORY_OUTPUT!);
const stockPath = path.join(process.env.SMOKE_STATE!, 'inventario-stock.json');
const app = `${spa}/stock-management`;
/** The people of the hospital live in the days of Peru, while the server works in the ones of Greenwich. */
const asPharmacy: typeof asStaff = (browser, profile, file, flow) =>
  asStaff(browser, profile, file, flow, { timezoneId: 'America/Lima' });
const pages = {
  items: 'Artículos de inventario', operations: 'Operaciones de inventario', reports: 'Reportes',
  scopes: 'Ámbitos de rol de usuario', sources: 'Fuentes',
};

interface Reference { uuid: string; name: string }
interface Batch { batchNo: string; expiration: string; item: Reference; quantity: number; uuid: string }
interface Stock {
  batches: Record<'expired' | 'far' | 'later' | 'quiet' | 'soon', Batch>;
  items: Array<Reference & { unit: string }>;
  operationTypes: Record<string, string>;
  parties: Record<'pharmacy' | 'source' | 'store', string>;
  places: Record<'pharmacy' | 'store', Reference>;
  users: Record<string, string>;
}
const readStock = (): Stock => JSON.parse(fs.readFileSync(stockPath, 'utf8'));

const catalogs = {
  dispensingUnits: '162402AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  packagingUnits: 'bce2b1af-98b1-48a2-98a2-3e4ffb3c79c2',
  reasons: '3bbfaa44-d5b8-404d-b4c1-2bf49ad8ce25',
  sourceTypes: '2e1e8049-9cbe-4a2d-b1e5-8a91e5d7d97d',
};
/** Twelve drugs, so that the list has a second page. */
const drugs = [
  'ALBENDAZOL', 'AMOXICILINA', 'CEFTRIAXONA', 'DEXAMETASONA', 'DICLOFENACO', 'ENALAPRIL', 'IBUPROFENO', 'LORATADINA', 'METFORMINA',
  'METRONIDAZOL', 'OMEPRAZOL', 'PARACETAMOL',
];
const inDays = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().replace('Z', '+0000');
/** A day of the calendar of Peru, as `typeDate` needs it and as the server writes it. */
const dayInPeru = (days: number) => {
  const date = new Date(Date.now() + (days * 24 - 5) * 3_600_000).toISOString().slice(0, 10);
  return { date, typed: date.split('-').reverse() as [string, string, string] };
};
/** A day as the pages write it: "23 dic 2026". */
const dayOf = (date: string) =>
  new RegExp(`${new Date(date).getUTCDate()}[ -].{3,6}[ -]${new Date(date).getUTCFullYear()}`);

const membersOf = async (api: APIRequestContext, catalog: string) =>
  (await json(api, `concept/${catalog}?v=custom:(setMembers:(uuid,display))`)).setMembers as Array<{ uuid: string; display: string }>;
const oneOf = (options: Array<{ uuid: string; display: string }>, name: RegExp) => {
  const found = options.find(({ display }) => name.test(display)) ?? options[0];
  expect(found, `an option like ${name}`).toBeTruthy();
  return found.uuid;
};
const act = (api: APIRequestContext, uuid: string, name: string, reason = '') =>
  json(api, 'stockmanagement/stockoperationaction', { name, reason, uuid });
const readOperation = (api: APIRequestContext, uuid: string) => json(api, `stockmanagement/stockoperation/${uuid}?v=full`);

/** Registers an operation the way the form sends it. */
async function register(api: APIRequestContext, stock: Pick<Stock, 'operationTypes' | 'users'>, type: string, operation: Entry) {
  const { uuid } = await json(api, 'stockmanagement/stockoperation', {
    approvalRequired: false, operationDate: hoursAgo(1), operationTypeUuid: stock.operationTypes[type],
    responsiblePersonUuid: stock.users.jefe, ...operation,
  });
  return uuid as string;
}

/** The server lets nobody give a place to themselves, not even the administrators. */
const giveScope = (
  admin: APIRequestContext,
  { operationTypes, places, users }: Pick<Stock, 'operationTypes' | 'places' | 'users'>,
  profile: string,
  role: string,
  where: Reference[] = Object.values(places),
) =>
  json(admin, 'stockmanagement/userrolescope', {
    enabled: true, permanent: true, role, userUuid: users[profile],
    locations: where.map(({ uuid }) => ({ enableDescendants: true, locationUuid: uuid })),
    operationTypes: Object.values(operationTypes).map(uuid => ({ operationTypeUuid: uuid })),
  });
const scopesOf = async (admin: APIRequestContext, userUuid: string) =>
  (await json(admin, 'stockmanagement/userrolescope?v=default&limit=50')).results.filter((scope: any) => scope.userUuid === userUuid);

/** The form that is open beside its list. */
const openForm = (page: Page) => page.locator('form').filter({ visible: true }).last();
const field = (form: Locator, label: string) => form.getByRole('textbox', { name: label, exact: true });
const list = (form: Locator, label: string) => form.getByRole('combobox', { name: label, exact: true });
/** Boxes and circles are pressed on their text. */
const tick = (form: Locator, text: string) => form.locator('label').filter({ hasText: text }).last().click();
const chosenIn = async (options: Locator) =>
  clean(await options.evaluate((element: HTMLSelectElement) => element.selectedOptions[0]?.text ?? ''));

/** Chooses the first option like that of a list, and says how many options it offers. */
async function pick(options: Locator, wanted: RegExp) {
  const read = async () => (await options.locator('option').allInnerTexts()).map(clean);
  await expect.poll(async () => (await read()).some(text => wanted.test(text)), `an option like ${wanted}`).toBeTruthy();
  const offered = await read();
  const chosen = offered.find(text => wanted.test(text))!;
  await options.selectOption({ index: offered.indexOf(chosen) });
  return { chosen, offered: offered.length };
}

/** Chooses in a field that asks the server while somebody types, and says how many options it offered. */
async function find(page: Page, picker: Locator, typed: string) {
  await picker.click();
  await picker.pressSequentially(typed, { delay: 30 });
  const options = page.getByRole('option').filter({ visible: true });
  const wanted = options.filter({ hasText: new RegExp(typed, 'i') }).first();
  await wanted.waitFor({ timeout: 20_000 });
  const offered = await options.count();
  const chosen = clean(await wanted.innerText());
  await wanted.click();
  return { chosen, offered };
}

/** Waits for the notice that says that something was done. */
async function readDone(page: Page, title: string) {
  await expect.poll(async () => (await messages(page)).join(' · '), { message: title, timeout: 60_000 }).toContain(title);
  return messages(page);
}

const table = (page: Page, name: string) => page.getByRole('table', { name, exact: true });
/** The row of a batch. Its cells are glued to each other, so the number is looked for in one of them. */
const rowOfBatch = (page: Page, batchNo: string) =>
  page.getByRole('row').filter({ has: page.getByRole('cell', { name: batchNo, exact: true }) }).filter({ visible: true }).first();
/** What the first column with a name says in every row in sight. */
const namesOf = async (page: Page, name: string, column = 0) =>
  // All the rows at once: they may change while they are read.
  (await table(page, name).locator('tbody > tr').filter({ visible: true }).evaluateAll(
    (rows, position) => rows.map(row => (row.querySelectorAll('td')[position] as HTMLElement | undefined)?.innerText ?? ''), column,
  )).map(clean);
const openPage = async (page: Page, address: string, title: string) => {
  await page.goto(`${app}/${address}`);
  await page.getByRole('heading', { name: title, exact: true }).first().waitFor({ timeout: 90_000 });
  await settle(page);
};

const findInList = async (page: Page, title: string, search: string, text: string, column = 0) => {
  await page.getByRole('searchbox', { name: search }).fill(text);
  await expect.poll(async () => (await namesOf(page, title, column)).length, { timeout: 30_000 }).toBe(1);
};
/** Opens the panel of an item, where whoever cannot change it also sees its stock. */
async function openItem(page: Page, name: string) {
  await openPage(page, 'items', pages.items);
  await findInList(page, pages.items, 'Buscar artículos de inventario', name.split(' ')[2]);
  await table(page, pages.items).getByRole('button', { name }).click();
  await page.getByRole('tab', { name: 'Existencias' }).waitFor({ timeout: 60_000 });
  await settle(page);
}
const unitsOf = async (api: APIRequestContext, itemUuid: string): Promise<Array<{ factor: number; uuid: string }>> =>
  (await json(api, `stockmanagement/stockitempackaginguom?stockItemUuid=${itemUuid}&v=default`)).results
    .map(({ factor, uuid }: Entry) => ({ factor: Number(factor), uuid }));

/** A prescription of the first item, written where the report looks for it and not dispensed yet. */
async function prescribe(admin: APIRequestContext, { items, places }: Stock) {
  const { location, users } = readState();
  const patient = await createPatient(admin, location, { birthdate: '1984-03-02', gender: 'F' }, { familyName: 'Sintetica', givenName: 'Receta' });
  const { uuid: encounter } = await json(admin, 'encounter', {
    encounterDatetime: hoursAgo(1), encounterType: '39da3525-afe4-45ff-8977-c53b7b359158', location: places.store.uuid, patient,
    encounterProviders: [{ encounterRole: 'a0b03050-c99b-11e0-9572-0800200c9a66', provider: users.jefe.provider }],
  });
  const { drugUuid } = await json(admin, `stockmanagement/stockitem/${items[0].uuid}?v=default`);
  const drug = await json(admin, `drug/${drugUuid}?v=custom:(uuid,display,concept:(uuid))`);
  const units = await json(admin, 'orderentryconfig');
  const { orderNumber } = await json(admin, 'order', {
    action: 'NEW', asNeeded: false, careSetting: '6f0c9a92-6f24-11e3-af88-005056821db0', concept: drug.concept.uuid, dateActivated: hoursAgo(1),
    dose: 1, doseUnits: oneOf(units.drugDosingUnits, /tableta/i), dosingInstructions: 'Con agua',
    dosingType: 'org.openmrs.SimpleDosingInstructions', drug: drug.uuid, duration: 7, durationUnits: oneOf(units.durationUnits, /d[ií]a/i),
    encounter, frequency: '136ebdb7-e989-47cf-8ec6-4e8b2ffe0ab5', numRefills: 0, orderer: users.jefe.provider, patient, quantity: 21,
    quantityUnits: oneOf(units.drugDispensingUnits, /tableta/i), route: oneOf(units.drugRoutes, /oral/i), type: 'drugorder', urgency: 'STAT',
  });
  return { drug: drug.display as string, orderNumber: orderNumber as string };
}

test('prepare the pharmacy @prepare', async ({ browser, context }) => {
  test.setTimeout(600_000);
  const admin = context.request;
  await prepareStaff(admin, {
    tecnico: ['SIHSALUS Login', 'Provider', 'Inventory Clerk'],
    jefe: ['SIHSALUS Login', 'Provider', 'Inventory Manager'],
    administrador: ['SIHSALUS Login', 'Provider', 'Inventory Administrator'],
    reportes: ['SIHSALUS Login', 'Provider', 'Inventory Reporting'],
    // Two people who only work in one place each.
    almacen: ['SIHSALUS Login', 'Provider', 'Inventory Clerk'],
    farmacia: ['SIHSALUS Login', 'Provider', 'Inventory Clerk'],
  });

  const users: Record<string, string> = {};
  for (const profile of ['tecnico', 'jefe', 'administrador', 'reportes', 'almacen', 'farmacia']) {
    users[profile] = (await json(admin, `user?q=inventario.${profile}&v=custom:(uuid,username)`)).results[0].uuid;
  }
  const placeOf = async (tag: string): Promise<Reference> => {
    const [place] = (await json(admin, `location?tag=${encodeURIComponent(tag)}&v=custom:(uuid,name)`)).results;
    expect(place, `a place that keeps stock: ${tag}`).toBeTruthy();
    return place;
  };
  const places = { pharmacy: await placeOf('Main Pharmacy'), store: await placeOf('Main Store') };
  const operationTypes: Record<string, string> = Object.fromEntries(
    (await json(admin, 'stockmanagement/stockoperationtype?v=default')).results.map(({ operationType, uuid }: any) => [operationType, uuid]),
  );
  // The technician gets their place in the screens, later on.
  await giveScope(admin, { operationTypes, places, users }, 'jefe', 'Inventory Manager');
  await giveScope(admin, { operationTypes, places, users }, 'reportes', 'Inventory Reporting');
  await giveScope(admin, { operationTypes, places, users }, 'almacen', 'Inventory Clerk', [places.store]);
  await giveScope(admin, { operationTypes, places, users }, 'farmacia', 'Inventory Clerk', [places.pharmacy]);

  const dispensingUnits = await membersOf(admin, catalogs.dispensingUnits);
  const packagingUnits = await membersOf(admin, catalogs.packagingUnits);
  const reasons = await membersOf(admin, catalogs.reasons);
  const sourceTypes = await membersOf(admin, catalogs.sourceTypes);
  save('catalogs', { dispensingUnits, operationTypes, packagingUnits, places, reasons, sourceTypes });

  await asPharmacy(browser, 'jefe', 'stock', async ({ api, report }) => {
    const items: Stock['items'] = [];
    for (const search of drugs) {
      const [drug] = (await json(admin, `drug?q=${encodeURIComponent(search)}&v=custom:(uuid,display)&limit=1`)).results;
      if (!drug) continue;
      const { uuid } = await json(api, 'stockmanagement/stockitem', {
        dispensingUnitUuid: oneOf(dispensingUnits, /tableta|frasco/i), drugUuid: drug.uuid, expiryNotice: 120, hasExpiration: true,
      });
      const unit = await json(api, 'stockmanagement/stockitempackaginguom', {
        factor: 10, packagingUomUuid: oneOf(packagingUnits, /caja/i), stockItemUuid: uuid,
      });
      items.push({ name: drug.display, unit: unit.uuid, uuid });
    }
    report.items = items;
    expect(items.length, 'drugs for two pages').toBeGreaterThan(10);

    const source = await json(api, 'stockmanagement/stocksource', {
      acronym: 'ALM', name: 'Almacén Sintético', sourceType: oneOf(sourceTypes, /proveedor/i),
    });
    const everyParty = (await json(api, 'stockmanagement/party?v=default')).results as Array<Record<string, string>>;
    const partyOf = (property: string, uuid: string) => {
      const party = everyParty.find(candidate => candidate[property] === uuid);
      expect(party, `the party of ${property}`).toBeTruthy();
      return party!.uuid;
    };
    const parties = {
      pharmacy: partyOf('locationUuid', places.pharmacy.uuid),
      source: partyOf('stockSourceUuid', source.uuid),
      store: partyOf('locationUuid', places.store.uuid),
    };

    // A receipt that is already in the store. Nobody can receive a batch that has expired, so run.sh makes one of them
    // expire later. Another expires before six months, but not within the notice of its item.
    const line = (item: Stock['items'][number], batchNo: string, days: number, quantity: number) => ({
      batchNo, expiration: inDays(days), quantity, stockItemPackagingUOMUuid: item.unit, stockItemUuid: item.uuid,
    });
    const received = [
      line(items[0], 'SIN-020', 20, 12), line(items[1], 'SIN-100', 100, 5), line(items[1], 'SIN-900', 900, 30),
      line(items[0], 'SIN-150', 150, 4), line(items[0], 'SIN-VENCE', 30, 6),
    ];
    const stockUsers = { operationTypes, users };
    const receipt = await register(api, stockUsers, 'receipt', {
      destinationUuid: parties.store, remarks: 'Recepción sintética', sourceUuid: parties.source, stockOperationItems: received,
    });
    await act(api, receipt, 'COMPLETE');
    report.receipt = await readOperation(api, receipt);

    const batchOf = async (item: Reference, { batchNo, expiration, quantity }: (typeof received)[number]): Promise<Batch> => {
      const { results } = await json(api, `stockmanagement/stockbatch?stockItemUuid=${item.uuid}&v=default`);
      const batch = results.find((candidate: any) => candidate.batchNo === batchNo);
      expect(batch, `batch ${batchNo}`).toBeTruthy();
      return { batchNo, expiration, item, quantity, uuid: batch.uuid };
    };
    const batches = {
      expired: await batchOf(items[0], received[4]), far: await batchOf(items[1], received[2]),
      later: await batchOf(items[1], received[1]), quiet: await batchOf(items[0], received[3]), soon: await batchOf(items[0], received[0]),
    };

    // Three disposals, two of them for the same reason.
    for (const reason of [/vencimiento/i, /vencimiento/i, /da[ñn]o/i]) {
      const disposal = await register(api, stockUsers, 'disposed', {
        reasonUuid: oneOf(reasons, reason), sourceUuid: parties.store,
        stockOperationItems: [{
          quantity: 1, stockBatchUuid: batches.far.uuid, stockItemPackagingUOMUuid: items[1].unit, stockItemUuid: items[1].uuid,
        }],
      });
      await act(api, disposal, 'COMPLETE');
    }

    // Eleven receipts that nobody has sent, for the second page of the operations.
    for (const [index, item] of items.slice(0, 11).entries()) {
      await register(api, stockUsers, 'receipt', {
        destinationUuid: parties.store, sourceUuid: parties.source, stockOperationItems: [line(item, `NUEVO-${index}`, 500, 1)],
      });
    }
    fs.writeFileSync(stockPath, JSON.stringify({ batches, items, operationTypes, parties, places, users } satisfies Stock));
  });
});

test('whoever has no place assigned is told why everything is empty', async ({ browser }) => {
  test.setTimeout(240_000);
  await asPharmacy(browser, 'tecnico', 'without-places', async ({ page, report }) => {
    await page.goto(app);
    await expect(page.getByText('No tiene lugares de inventario asignados')).toBeVisible({ timeout: 90_000 });
    await settle(page);
    report.address = page.url();
    report.summary = clean(await page.locator('main').innerText()).slice(0, 900);
    await checkLayout(page, 'without-places');
    await openPage(page, 'operations', pages.operations);
    await expect(page.getByText('No tiene lugares de inventario asignados')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Nueva operación' })).toHaveCount(0);
  });
});

test('the administrator gives a place to the technician for a month, and it works from the first day', async ({ browser }) => {
  test.setTimeout(420_000);
  const { operationTypes, places, users } = readStock();
  await asPharmacy(browser, 'administrador', 'scope', async ({ admin, page, report }) => {
    await openPage(page, 'user-scopes', pages.scopes);
    await page.getByRole('button', { name: 'Agregar ámbito' }).click();
    const form = openForm(page);
    await form.getByRole('button', { name: 'Guardar' }).click();
    await expect(form.getByText('Elija al menos una operación')).toBeVisible();
    await expect(form.getByText('Elija al menos un lugar')).toBeVisible();
    report.person = await find(page, list(form, 'Usuario'), 'tecnico');
    // The person has a single role that can work with the stock, so there is nothing to choose.
    await expect.poll(() => chosenIn(list(form, 'Rol'))).toBe('Inventory Clerk');
    report.roles = (await list(form, 'Rol').locator('option').allInnerTexts()).map(clean);
    await tick(form, 'Todas las operaciones');
    await tick(form, 'Farmacia principal');
    await tick(form, 'Almacén principal');
    await tick(form, 'También los lugares dentro de Almacén principal');
    await tick(form, 'Entre dos fechas');
    await typeDate(page, form, dayInPeru(30).typed, 1);
    await checkLayout(page, 'form-scope', 'body');
    await form.getByRole('button', { name: 'Guardar' }).click();
    report.messages = await readDone(page, 'Ámbito guardado');
    await expect(rowWith(page, 'tecnico')).toBeVisible({ timeout: 30_000 });
    report.row = clean(await rowWith(page, 'tecnico').innerText());
    const saved = await scopesOf(admin, users.tecnico);
    report.saved = saved;
    expect(saved, 'the scope of the technician').toHaveLength(1);
    const [scope] = saved;
    expect([scope.permanent, String(scope.activeFrom).slice(0, 10), String(scope.activeTo).slice(0, 10)])
      .toEqual([false, dayInPeru(0).date, dayInPeru(30).date]);
    expect(scope.operationTypes).toHaveLength(Object.keys(operationTypes).length);
    const inside = Object.fromEntries(scope.locations.map(({ enableDescendants, locationUuid }: Entry) => [locationUuid, enableDescendants]));
    expect(inside).toEqual({ [places.pharmacy.uuid]: false, [places.store.uuid]: true });
    await checkLayout(page, 'scopes');
  });
  await asPharmacy(browser, 'tecnico', 'scope-first-day', async ({ api, page, report }) => {
    report.privileges = (await json(api, 'stockmanagement/session')).privileges.length;
    expect(report.privileges, 'what can be done on the first day').toBeGreaterThan(0);
    await openPage(page, 'operations', pages.operations);
    await expect(page.getByRole('button', { name: 'Nueva operación' })).toBeVisible();
    await expect(page.getByText('No tiene lugares de inventario asignados')).toHaveCount(0);
  });
});

test('the summary says what expires, what ran out, what waits and what was disposed of', async ({ browser }) => {
  test.setTimeout(300_000);
  const { batches, items } = readStock();
  await asPharmacy(browser, 'jefe', 'summary', async ({ page, report }) => {
    await page.goto(app);
    const card = (title: string | RegExp) => page.getByRole('region', { name: title });
    await expect(card(/^Por vencer/)).toContainText('SIN-020', { timeout: 90_000 });
    await settle(page);
    const cards = {
      disposals: clean(await card(/^Descartes/).innerText()),
      expiring: clean(await card(/^Por vencer/).innerText()),
      outOfStock: clean(await card('Agotados').innerText()),
      pending: clean(await card('Operaciones pendientes').innerText()),
    };
    report.cards = cards;
    expect(cards.expiring).toContain('SIN-100');
    expect(cards.expiring, 'a batch that lasts for years').not.toContain('SIN-900');
    expect(cards.expiring, 'a batch that its item does not warn about yet').not.toContain('SIN-150');
    expect(cards.expiring, 'what expired and is still in the store').toMatch(/SIN-VENCE.*Venció el|Venció el.*SIN-VENCE/);
    expect(cards.expiring).toMatch(dayOf(batches.soon.expiration));
    expect(cards.expiring, 'where it is').toContain('Almacén principal');
    expect(cards.expiring, 'how much there is').toMatch(/(?<!\d)(12|120)(?!\d)/);
    // Only two of the items have ever come in.
    expect(cards.outOfStock).toMatch(new RegExp(`^Agotados ${items.length - 2}\\b`));
    expect(cards.pending).toMatch(/^Operaciones pendientes 11\b/);
    expect(cards.disposals).toMatch(/Vencimiento 2\b/);
    await checkLayout(page, 'summary');
    await card('Agotados').getByRole('button', { name: /Ver todo/ }).click();
    await dialog(page).waitFor();
    report.everyItemOut = await dialog(page).getByRole('row').count();
    await checkLayout(page, 'summary-list', '.cds--modal-container');
    await page.keyboard.press('Escape');
    await card('Operaciones pendientes').getByRole('link').click();
    await page.getByRole('heading', { name: pages.operations }).waitFor();
    report.pendingAddress = page.url();
    expect(await page.getByLabel('Estado', { exact: true }).evaluate((field: HTMLSelectElement) => field.selectedOptions[0].text)).toBe('Operaciones pendientes');
  });
});

test('the items have a second page that stays, and are found by any part of their name', async ({ browser }) => {
  test.setTimeout(300_000);
  const { items } = readStock();
  await asPharmacy(browser, 'jefe', 'items', async ({ page, report }) => {
    const title = pages.items;
    await openPage(page, 'items', title);
    const first = await namesOf(page, title);
    await page.getByRole('button', { name: /página siguiente|next page/i }).click();
    await expect.poll(async () => (await namesOf(page, title))[0], { timeout: 30_000 }).not.toBe(first[0]);
    const second = await namesOf(page, title);
    await page.waitForTimeout(4000);
    const later = await namesOf(page, title);
    report.pages = { first, later, second };
    expect(first).toHaveLength(10);
    expect(later, 'the second page stays').toEqual(second);
    expect(new Set([...first, ...second]).size, 'no item is repeated or missing').toBe(items.length);
    await page.getByRole('searchbox', { name: 'Buscar artículos de inventario' }).fill('paracetamol');
    await expect.poll(async () => (await namesOf(page, title)).length, { timeout: 30_000 }).toBe(1);
    report.found = await namesOf(page, title);
    await checkLayout(page, 'items-search');
    await page.getByRole('searchbox', { name: 'Buscar artículos de inventario' }).fill('nada se llama asi');
    await expect(page.getByText('Nada coincide con la búsqueda o los filtros.')).toBeVisible();
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();
    await expect.poll(async () => (await namesOf(page, title)).length, { timeout: 30_000 }).toBe(10);
    await checkLayout(page, 'items');
  });
});

test('a new item is registered with its packages, its price, its minimum and the code of its supplier', async ({ browser }) => {
  test.setTimeout(420_000);
  await asPharmacy(browser, 'jefe', 'item-form', async ({ admin, api, page, report }) => {
    await openPage(page, 'items', pages.items);
    await page.getByRole('button', { name: 'Agregar artículo' }).click();
    const form = openForm(page);
    report.drug = await find(page, list(form, 'Producto'), 'CIPROFLOXACINO');
    await settle(page);
    const unitList = list(form, 'Unidad de dispensación');
    report.proposedUnit = await unitList.inputValue() ? await chosenIn(unitList) : 'none';
    if (report.proposedUnit === 'none') report.dispensingUnit = await pick(unitList, /tableta|unidad/i);
    const unit = await chosenIn(unitList);
    await field(form, 'Días de aviso antes de vencer (opcional)').fill('90');
    await form.getByRole('button', { name: 'Agregar empaque' }).click();
    report.packages = await pick(list(form, 'Empaque'), /^Caja$/);
    await field(form, `Cuánto trae (${unit})`).fill('100');
    await pick(list(form, 'Empaque habitual (opcional)'), /^Caja × 100$/);
    await field(form, 'Precio de compra (opcional)').fill('35,5');
    await pick(list(form, 'Unidad del precio'), /^Caja × 100$/);
    await field(form, 'Nivel de reabastecimiento (opcional)').fill('500');
    await list(form, 'Unidad del nivel').selectOption({ label: unit });
    await form.getByRole('button', { name: 'Agregar mínimo' }).click();
    report.places = await pick(list(form, 'Lugar'), /Almacén principal/);
    await field(form, 'Mínimo').fill('2');
    await pick(list(form, 'Unidad'), /^Caja × 100$/);
    await form.getByRole('button', { name: 'Agregar código' }).click();
    await pick(list(form, 'Proveedor'), /Almacén Sintético/);
    await field(form, 'Código').fill('04523');
    await checkLayout(page, 'form-item', 'body');
    await form.getByRole('button', { name: 'Guardar' }).click();
    report.messages = await readDone(page, 'Artículo guardado');

    const [item] = (await json(admin, 'stockmanagement/stockitem?q=ciprofloxacino&v=full')).results;
    expect(item, 'the item on the server').toBeTruthy();
    const units = await unitsOf(api, item.uuid);
    const sizeOf = (uuid: string) => units.find(candidate => candidate.uuid === uuid)?.factor;
    const [rules, codes] = await Promise.all(['stockrule', 'stockitemreference'].map(async resource =>
      (await json(api, `stockmanagement/${resource}?stockItemUuid=${item.uuid}&v=default`)).results as Entry[]));
    report.saved = { codes, item, rules, units };
    expect(units.map(({ factor }) => factor).sort((one, other) => one - other), 'the single unit and the box').toEqual([1, 100]);
    expect({
      handedOver: sizeOf(item.dispensingUnitPackagingUoMUuid), level: [item.reorderLevel, sizeOf(item.reorderLevelUoMUuid)],
      notice: item.expiryNotice, price: [item.purchasePrice, sizeOf(item.purchasePriceUoMUuid)], usual: sizeOf(item.defaultStockOperationsUoMUuid),
    }).toEqual({ handedOver: 1, level: [500, 1], notice: 90, price: [35.5, 100], usual: 100 });
    expect(rules.map(({ enabled, quantity, stockItemPackagingUOMUuid }) => [enabled, quantity, sizeOf(String(stockItemPackagingUOMUuid))]))
      .toEqual([[true, 2, 100]]);
    expect(codes.map(({ referenceCode }) => referenceCode)).toEqual(['04523']);

    // The same product cannot be registered twice.
    await page.getByRole('button', { name: 'Agregar artículo' }).click();
    await find(page, list(openForm(page), 'Producto'), 'CIPROFLOXACINO');
    await expect(page.getByText('Ya está en el inventario. Ábralo desde la lista para cambiarlo.')).toBeVisible();
    await shot(page, 'form-item-repeated');
  });
});

test('an item that only had boxes gets its single unit, and shows its stock, its movements and its card', async ({ browser }) => {
  test.setTimeout(480_000);
  const { items } = readStock();
  await asPharmacy(browser, 'jefe', 'item-saved', async ({ api, page, report }) => {
    await openItem(page, items[0].name);
    const form = openForm(page);
    await field(form, 'Nombre común (opcional)').fill('Antiparasitario sintético');
    await checkLayout(page, 'form-item-saved', 'body');
    await form.getByRole('button', { name: 'Guardar' }).click();
    await readDone(page, 'Artículo guardado');
    const units = await unitsOf(api, items[0].uuid);
    const item = await json(api, `stockmanagement/stockitem/${items[0].uuid}?v=full`);
    report.saved = { item, units };
    expect(units.map(({ factor }) => factor).sort((one, other) => one - other)).toEqual([1, 10]);
    expect([item.commonName, units.find(({ uuid }) => uuid === item.dispensingUnitPackagingUoMUuid)?.factor])
      .toEqual(['Antiparasitario sintético', 1]);

    await openItem(page, items[0].name);
    await page.getByRole('tab', { name: 'Existencias' }).click();
    await expect(table(page, 'Existencias')).toContainText('SIN-VENCE', { timeout: 60_000 });
    report.stock = clean(await page.getByRole('tabpanel').filter({ visible: true }).innerText());
    expect(report.stock).toMatch(/Disponible: 160 .*Vencido: 60 /);
    expect(clean(await rowOfBatch(page, 'SIN-VENCE').innerText())).toMatch(/6 Caja.*Vencido/);
    expect(clean(await rowOfBatch(page, 'SIN-020').innerText())).toMatch(/12 Caja.*120 /);
    await checkLayout(page, 'item-stock', 'body');
  });

  await asPharmacy(browser, 'jefe', 'item-movements', async ({ page, report }) => {
    await openItem(page, items[1].name);
    await page.getByRole('tab', { name: 'Movimientos' }).click();
    await expect(table(page, 'Movimientos')).toContainText('Descarte', { timeout: 60_000 });
    report.movements = clean(await table(page, 'Movimientos').innerText());
    expect(report.movements).toMatch(/Recepción/);
    expect(report.movements).toMatch(/-1 Caja/);
    expect(report.movements).toMatch(/\+30 Caja/);
    await checkLayout(page, 'item-movements', 'body');
    await page.getByRole('button', { name: 'Kárdex' }).click();
    await expect(dialog(page)).toContainText('Saldo final', { timeout: 60_000 });
    if (await list(dialog(page), 'Lugar').count()) await pick(list(dialog(page), 'Lugar'), /Almacén principal/);
    await expect(dialog(page).getByRole('button', { name: 'Imprimir' })).toBeEnabled({ timeout: 60_000 });
    const card = clean(await dialog(page).getByRole('table').innerText());
    report.card = card;
    // 5 and 30 boxes of 10 came in, and three boxes were disposed of.
    expect(card).toMatch(/Saldo inicial 0 .*Saldo final 320$/);
    await checkLayout(page, 'item-card', '.cds--modal-container');
    await dialog(page).getByRole('button', { name: 'Imprimir' }).click();
    const printed = await readPrinted(page);
    report.printed = printed;
    expect(printed).toContain(items[1].name);
    expect(printed).toMatch(/Saldo final 320/);
    expect(printed, 'only the card').not.toContain('Imprimir');
  });

  await asPharmacy(browser, 'tecnico', 'item-read-only', async ({ page, report }) => {
    await openItem(page, items[1].name);
    report.tabs = (await page.getByRole('tab').filter({ visible: true }).allInnerTexts()).map(clean);
    expect(report.tabs).toEqual(['Existencias', 'Movimientos']);
    await expect(table(page, 'Existencias')).toContainText('SIN-900', { timeout: 60_000 });
    await expect(page.getByRole('button', { name: 'Guardar' })).toHaveCount(0);
    await shot(page, 'item-read-only');
  });
});

test('a new source is registered', async ({ browser }) => {
  test.setTimeout(240_000);
  await asPharmacy(browser, 'jefe', 'source', async ({ admin, page, report }) => {
    await openPage(page, 'sources', pages.sources);
    await page.getByRole('button', { name: 'Agregar nueva fuente' }).click();
    const form = openForm(page);
    await field(form, 'Nombre completo').fill('Droguería Sintética');
    await field(form, 'Acrónimo o código (opcional)').fill('DRO');
    report.types = await pick(list(form, 'Tipo de fuente'), /Donación/);
    await checkLayout(page, 'form-source', 'body');
    await form.getByRole('button', { name: 'Guardar' }).click();
    report.messages = await readDone(page, 'Fuente guardada');
    await expect(rowWith(page, 'Droguería Sintética')).toContainText('Donación', { timeout: 30_000 });
    report.saved = (await json(admin, 'stockmanagement/stocksource?v=default')).results;
    await page.getByRole('searchbox', { name: 'Buscar fuentes' }).fill('drogueria');
    await expect(rowWith(page, 'Droguería Sintética')).toBeVisible();
    await expect(rowWith(page, 'Almacén Sintético')).toHaveCount(0);
    await checkLayout(page, 'sources');
  });
});

/** Opens the form of a new operation. */
async function startOperation(page: Page, type: string) {
  await page.getByRole('button', { name: 'Nueva operación' }).click();
  const types = (await page.getByRole('menuitem').allInnerTexts()).map(clean);
  await page.getByRole('menuitem', { name: type }).click();
  const form = openForm(page);
  await form.getByRole('searchbox').waitFor({ timeout: 60_000 });
  await settle(page);
  return { form, types };
}

/** Adds an item to the operation, and gives back the group with its fields. */
async function addItem(form: Locator, name: string) {
  await form.getByRole('searchbox').fill(name.split(' ')[2]);
  await form.getByRole('list', { name: 'Artículos encontrados' }).getByRole('button', { name }).click();
  const line = form.getByRole('group', { name });
  await line.waitFor();
  return line;
}

test('the technician sends a receipt, the manager returns it with a reason and then approves it', async ({ browser }) => {
  test.setTimeout(480_000);
  const stock = readStock();
  let operation = '';
  let operationNumber = '';
  const expiration = dayInPeru(200);
  await asPharmacy(browser, 'tecnico', 'receipt-sent', async ({ admin, api, page, report }) => {
    // What follows does not depend on the form of the scopes.
    if (!(await scopesOf(admin, stock.users.tecnico)).length) await giveScope(admin, stock, 'tecnico', 'Inventory Clerk');
    await openPage(page, 'operations', pages.operations);
    try {
      const { form, types } = await startOperation(page, 'Recepción');
      report.types = types;
      report.sources = await pick(list(form, 'Origen'), /Almacén Sintético/);
      report.destinations = await pick(list(form, 'Destino'), /Almacén principal/);
      report.responsible = await list(form, 'Persona responsable').inputValue();
      expect.soft(report.responsible, 'whoever registers it answers for it').toMatch(/tecnico/);
      await form.getByRole('button', { name: 'Enviar a revisión' }).click();
      await expect(form.getByText('Debe agregar al menos un artículo')).toBeVisible();
      const line = await addItem(form, stock.items[2].name);
      await field(line, 'N.° de lote').fill('FORM-1');
      await typeDate(page, line, expiration.typed);
      await field(line, 'Cantidad').fill('8');
      report.units = await pick(list(line, 'Unidad de empaque'), /^Caja × 10$/);
      await field(line, 'Precio de compra').fill('12,50');
      await checkLayout(page, 'form-receipt', 'body');
      await form.getByRole('button', { name: 'Enviar a revisión' }).click();
      report.messages = await readDone(page, 'Operación registrada');
      await expect(dialog(page), 'nobody is asked twice').toHaveCount(0);
    } catch (error) {
      // What follows does not depend on the form.
      report.formFailed = String(error).slice(0, 900);
      report.formMessages = await messages(page);
      await shot(page, 'form-receipt-failed', true);
    }
    const mine = (await json(api, 'stockmanagement/stockoperation?status=SUBMITTED&v=full&limit=5')).results;
    operation = mine[0]?.uuid ?? await register(api, stock, 'receipt', {
      approvalRequired: true, destinationUuid: stock.parties.store, sourceUuid: stock.parties.source, stockOperationItems: [{
        batchNo: 'FORM-1', expiration: expiration.date, quantity: 8, stockItemPackagingUOMUuid: stock.items[2].unit, stockItemUuid: stock.items[2].uuid,
      }],
    });
    if (!mine.length) await act(api, operation, 'SUBMIT');
    const sent = await readOperation(api, operation);
    report.operation = sent;
    operationNumber = sent.operationNumber;
    expect.soft(report.formFailed, 'the receipt can be registered in the form').toBeUndefined();
    expect.soft(sent.stockOperationItems[0]).toMatchObject({ batchNo: 'FORM-1', purchasePrice: 12.5, quantity: 8 });
    expect.soft(String(sent.stockOperationItems[0].expiration).slice(0, 10), 'the day that is printed on the box').toBe(expiration.date);
  });

  await asPharmacy(browser, 'jefe', 'receipt-returned', async ({ api, page, report }) => {
    const title = pages.operations;
    await openPage(page, 'operations', title);
    await findInList(page, title, 'Buscar por número o lugar', operationNumber);
    await page.getByRole('button', { name: `Detalles de ${operationNumber}` }).click();
    await page.getByRole('button', { name: 'Devolver' }).waitFor();
    report.details = clean(await table(page, title).innerText());
    expect(report.details).toContain('FORM-1');
    expect(report.details, 'the same day that was typed').toMatch(dayOf(`${expiration.date}T00:00:00.000Z`));
    await checkLayout(page, 'operation-details');
    await page.getByRole('button', { name: 'Devolver' }).click();
    await dialog(page).getByRole('button', { name: 'Devolver' }).click();
    await expect(dialog(page).getByText('Requerido').first()).toBeVisible();
    await checkLayout(page, 'window-return', '.cds--modal-container');
    await dialog(page).getByRole('textbox', { name: 'Motivo' }).fill('Falta la guía de remisión');
    await dialog(page).getByRole('button', { name: 'Devolver' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowWith(page, operationNumber)).toContainText('Devuelto', { timeout: 30_000 });
    report.messages = await messages(page);
    const returned = await readOperation(api, operation);
    expect([returned.status, returned.returnReason]).toEqual(['RETURNED', 'Falta la guía de remisión']);
  });

  await asPharmacy(browser, 'tecnico', 'receipt-again', async ({ api, page, report }) => {
    await openPage(page, 'operations?status=pending', pages.operations);
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill(operationNumber);
    await page.getByRole('button', { name: `Detalles de ${operationNumber}` }).click();
    await expect(page.getByText('Falta la guía de remisión')).toBeVisible();
    report.actions = (await page.locator('main').getByRole('button').allInnerTexts()).map(clean).filter(Boolean);
    await rowWith(page, operationNumber).getByRole('button', { name: operationNumber, exact: true }).click();
    const form = openForm(page);
    await expect(form.getByText('Esta operación fue devuelta para corregirla')).toBeVisible({ timeout: 60_000 });
    await expect(form.getByText('Falta la guía de remisión')).toBeVisible();
    const line = form.getByRole('group', { name: stock.items[2].name });
    await field(line, 'Cantidad').fill('9');
    await field(form, 'Observaciones').fill('Guía de remisión 001-1234');
    await checkLayout(page, 'form-returned', 'body');
    await form.getByRole('button', { name: 'Enviar a revisión' }).click();
    report.messages = await readDone(page, 'Operación registrada');
    const again = await readOperation(api, operation);
    report.operation = again;
    expect([again.status, again.remarks, again.stockOperationItems.length, again.stockOperationItems[0].quantity])
      .toEqual(['SUBMITTED', 'Guía de remisión 001-1234', 1, 9]);
    expect(String(again.stockOperationItems[0].expiration).slice(0, 10), 'it does not move when it is saved again').toBe(expiration.date);
  });

  await asPharmacy(browser, 'jefe', 'receipt-approved', async ({ api, page, report }) => {
    await openPage(page, 'operations', pages.operations);
    await findInList(page, pages.operations, 'Buscar por número o lugar', operationNumber);
    await page.getByRole('button', { name: `Detalles de ${operationNumber}` }).click();
    await page.getByRole('button', { name: 'Aprobar' }).click();
    report.question = clean(await dialog(page).innerText());
    await dialog(page).getByRole('button', { name: 'Aprobar' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowWith(page, operationNumber)).toContainText('Completado', { timeout: 30_000 });
    report.messages = await messages(page);
    expect((await readOperation(api, operation)).status).toBe('COMPLETED');
    await page.goto(app);
    await expect(page.getByRole('region', { name: 'Agotados' })).toContainText(/Agotados\s*\d/, { timeout: 90_000 });
    report.outOfStock = clean(await page.getByRole('region', { name: 'Agotados' }).innerText());
    expect(report.outOfStock, 'the item that has just come in').not.toContain(stock.items[2].name);
  });
});

test('a disposal of more than there is says which batch runs short', async ({ browser }) => {
  test.setTimeout(240_000);
  const stock = readStock();
  const { soon } = stock.batches;
  await asPharmacy(browser, 'jefe', 'shortage', async ({ admin, api, page, report }) => {
    const reasons = await membersOf(admin, catalogs.reasons);
    const uuid = await register(api, stock, 'disposed', {
      approvalRequired: true, reasonUuid: oneOf(reasons, /vencimiento/i), sourceUuid: stock.parties.store, stockOperationItems: [{
        quantity: 17, stockBatchUuid: soon.uuid, stockItemPackagingUOMUuid: stock.items[0].unit, stockItemUuid: soon.item.uuid,
      }],
    });
    const { operationNumber } = await readOperation(api, uuid);
    await openPage(page, 'operations', pages.operations);
    await findInList(page, pages.operations, 'Buscar por número o lugar', operationNumber);
    await rowWith(page, operationNumber).getByRole('button', { name: operationNumber, exact: true }).click();
    const form = openForm(page);
    await expect(form.getByText(/^En este lote hay 12 Caja/)).toBeVisible({ timeout: 60_000 });
    await form.getByRole('button', { name: 'Enviar a revisión' }).click();
    const refusal = form.getByRole('alert').filter({ hasText: 'SIN-020' });
    await expect(refusal).toBeVisible({ timeout: 30_000 });
    report.refusal = clean(await refusal.innerText());
    expect(report.refusal).toMatch(/Falta: 5 Caja/);
    await checkLayout(page, 'form-refused', 'body');
    // What was typed is still there, and with what there is it can go on.
    await field(form, 'Cantidad').fill('1');
    await form.getByRole('button', { name: 'Enviar a revisión' }).click();
    report.messages = await readDone(page, 'Operación registrada');
    expect((await readOperation(api, uuid)).status).toBe('SUBMITTED');
    await act(api, uuid, 'CANCEL', 'Prueba sintética');
  });
});

test('the pharmacy asks for stock, the store sends it and the pharmacy receives it', async ({ browser }) => {
  test.setTimeout(600_000);
  const stock = readStock();
  const { operationTypes, parties, places } = stock;
  const item = stock.items[1];
  const lastOf = async (api: APIRequestContext, type: string) =>
    (await json(api, `stockmanagement/stockoperation?operationTypeUuid=${operationTypes[type]}&v=full&limit=1`)).results[0];
  let requestNumber = '';
  let issueNumber = '';

  // Each of them works in one place only, so an operation that belongs to the wrong one stops here.
  await asPharmacy(browser, 'farmacia', 'request', async ({ api, page, report }) => {
    await openPage(page, 'operations', pages.operations);
    const { form } = await startOperation(page, 'Requisición');
    report.requestingPlace = await chosenIn(list(form, 'Lugar que hace el pedido'));
    expect(report.requestingPlace, 'the only place of the person').toBe('Farmacia principal');
    report.places = await pick(list(form, 'Lugar que atiende el pedido'), /Almacén principal/);
    const line = await addItem(form, item.name);
    await field(line, 'Cantidad').fill('2');
    await pick(list(line, 'Unidad de empaque'), /^Caja × 10$/);
    await tick(form, 'Completar ahora');
    await checkLayout(page, 'form-request', 'body');
    await form.getByRole('button', { name: 'Completar', exact: true }).click();
    report.messages = await readDone(page, 'Operación registrada');
    const request = await lastOf(api, 'requisition');
    report.request = request;
    expect([request.status, request.atLocationName], 'it belongs to whoever asks').toEqual(['COMPLETED', places.pharmacy.name]);
    requestNumber = request.operationNumber;

    // The server also says no to what no screen offers.
    const answers = report.refused = {} as Record<string, { body: string; status: number }>;
    const refuse = async (what: string, resource: string, data: unknown) => {
      const response = await api.post(`${rest}/stockmanagement/${resource}`, { data });
      answers[what] = { body: (await response.text()).slice(0, 700), status: response.status() };
      expect.soft(answers[what].status, what).toBe(400);
    };
    await refuse('a receipt in a place of somebody else', 'stockoperation', {
      approvalRequired: false, destinationUuid: parties.store, operationDate: hoursAgo(1), operationTypeUuid: operationTypes.receipt,
      responsiblePersonUuid: stock.users.farmacia, sourceUuid: parties.source, stockOperationItems: [{
        batchNo: 'AJENO-1', expiration: inDays(90), quantity: 1, stockItemPackagingUOMUuid: item.unit, stockItemUuid: item.uuid,
      }],
    });
    await refuse('an action that does not say on which operation', 'stockoperationaction', { name: 'CANCEL', reason: 'Prueba', uuid: '' });
    await refuse('a requisition for no item', 'stockoperation', {
      approvalRequired: false, destinationUuid: parties.store, operationDate: hoursAgo(1), operationTypeUuid: operationTypes.requisition,
      responsiblePersonUuid: stock.users.farmacia, sourceUuid: parties.pharmacy, stockOperationItems: [],
    });
  });

  await asPharmacy(browser, 'almacen', 'issue', async ({ api, page, report }) => {
    await openPage(page, 'operations', pages.operations);
    await findInList(page, pages.operations, 'Buscar por número o lugar', requestNumber);
    await page.getByRole('button', { name: `Detalles de ${requestNumber}` }).click();
    await page.getByRole('button', { name: 'Emitir inventario' }).click();
    const form = openForm(page);
    await expect(form.getByText(`Atiende la requisición ${requestNumber}`)).toBeVisible({ timeout: 60_000 });
    const line = form.getByRole('group', { name: item.name });
    // What was asked for leaves from the batch that expires first, and goes to whoever asked for it.
    await expect.poll(() => chosenIn(list(line, 'Lote')), { timeout: 60_000 }).toMatch(/^SIN-100 /);
    report.proposed = {
      batch: await chosenIn(list(line, 'Lote')), destination: await chosenIn(list(form, 'Destino')),
      line: clean(await line.innerText()), quantity: await field(line, 'Cantidad').inputValue(), source: await chosenIn(list(form, 'Origen')),
    };
    expect(report.proposed).toMatchObject({ destination: 'Farmacia principal', quantity: '2', source: 'Almacén principal' });
    await tick(form, 'Despachar ahora');
    await checkLayout(page, 'form-issue', 'body');
    await form.getByRole('button', { name: 'Despachar', exact: true }).click();
    report.messages = await readDone(page, 'Operación registrada');
    const issue = await lastOf(api, 'stockissue');
    report.issue = issue;
    expect([issue.status, issue.atLocationName], 'it belongs to whoever hands over the stock').toEqual(['DISPATCHED', places.store.name]);
    issueNumber = issue.operationNumber;
  });

  await asPharmacy(browser, 'farmacia', 'issue-received', async ({ api, page, report }) => {
    await openPage(page, 'operations', pages.operations);
    await findInList(page, pages.operations, 'Buscar por número o lugar', issueNumber);
    await page.getByRole('button', { name: `Detalles de ${issueNumber}` }).click();
    await page.getByRole('button', { name: 'Completar despacho' }).waitFor();
    report.details = clean(await table(page, pages.operations).innerText());
    await checkLayout(page, 'operation-sent');
    await page.getByRole('button', { name: 'Completar despacho' }).click();
    report.question = clean(await dialog(page).innerText());
    await dialog(page).getByRole('button', { name: 'Completar' }).click();
    await expect(dialog(page)).toHaveCount(0);
    await expect(rowWith(page, issueNumber)).toContainText('Completado', { timeout: 30_000 });
    report.messages = await messages(page);
    const kept = (await json(api, `stockmanagement/stockiteminventory?stockItemUuid=${item.uuid}&locationUuid=${places.pharmacy.uuid}` +
      '&groupBy=LocationStockItemBatchNo&includeBatchNo=true&v=default')).results;
    report.kept = kept;
    expect(kept.map(({ batchNumber, quantity }: Entry) => [batchNumber, quantity])).toEqual([['SIN-100', 2]]);
  });
});

test('a batch that has expired is disposed of in the screen', async ({ browser }) => {
  test.setTimeout(300_000);
  const { batches, items } = readStock();
  await asPharmacy(browser, 'jefe', 'expired', async ({ api, page, report }) => {
    await openPage(page, 'operations', pages.operations);
    const { form } = await startOperation(page, 'Descarte');
    report.places = await pick(list(form, 'Lugar'), /Almacén principal/);
    report.reasons = await pick(list(form, 'Motivo'), /Vencimiento/);
    const line = await addItem(form, items[0].name);
    report.batch = await pick(list(line, 'Lote'), /^SIN-VENCE/);
    report.batches = (await list(line, 'Lote').locator('option').allInnerTexts()).map(clean);
    // The one that expires first goes first, and all of them say what is left.
    expect(report.batches).toEqual([
      expect.stringMatching(/Elija el lote/), expect.stringMatching(/^SIN-VENCE · Venció el .* · 6 Caja$/),
      expect.stringMatching(/^SIN-020 · Vence el .* · 12 Caja$/), expect.stringMatching(/^SIN-150 · Vence el .* · 4 Caja$/),
    ]);
    await field(line, 'Cantidad').fill('6');
    await pick(list(line, 'Unidad de empaque'), /^Caja × 10$/);
    await tick(form, 'Completar ahora');
    await checkLayout(page, 'form-disposal', 'body');
    await form.getByRole('button', { name: 'Completar', exact: true }).click();
    report.messages = await readDone(page, 'Operación registrada');
    const left = (await json(api, `stockmanagement/stockiteminventory?stockItemUuid=${items[0].uuid}&excludeExpired=false` +
      '&groupBy=LocationStockItemBatchNo&includeBatchNo=true&v=default')).results
      .filter(({ stockBatchUuid }: Entry) => stockBatchUuid === batches.expired.uuid);
    report.left = left;
    expect(left.reduce((total: number, { quantity }: { quantity: number }) => total + quantity, 0), 'what is left of it').toBe(0);
    await page.goto(app);
    await expect(page.getByRole('region', { name: /^Por vencer/ })).toContainText('SIN-020', { timeout: 90_000 });
    await settle(page);
    await expect(page.getByRole('region', { name: /^Por vencer/ })).not.toContainText('SIN-VENCE');
  });
});

test('the operations are found by number, place, type and date on every page', async ({ browser }) => {
  test.setTimeout(300_000);
  await asPharmacy(browser, 'jefe', 'operations', async ({ api, page, report }) => {
    const title = pages.operations;
    const total = (await json(api, 'stockmanagement/stockoperation?v=default&limit=1&totalCount=true')).totalCount;
    await openPage(page, 'operations', title);
    const seen = new Set<string>();
    for (let index = 0; index < Math.ceil(total / 10); index += 1) {
      if (index) {
        const [before] = await namesOf(page, title, 1);
        await page.getByRole('button', { name: /página siguiente|next page/i }).click();
        await expect.poll(async () => (await namesOf(page, title, 1))[0], { timeout: 30_000 }).not.toBe(before);
      }
      (await namesOf(page, title, 1)).forEach(name => seen.add(name));
    }
    report.seen = { names: [...seen], total };
    expect(seen.size, 'every operation is in one page and only one').toBe(total);
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill('Almacén Sintético');
    await settle(page);
    report.byPlace = await namesOf(page, title, 1);
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill('');
    await page.getByLabel('Tipo de operación', { exact: true }).selectOption({ label: 'Descarte' });
    await expect.poll(async () => (await namesOf(page, title, 1)).every(name => /Descarte/.test(name)), { timeout: 30_000 }).toBeTruthy();
    report.disposals = await namesOf(page, title, 1);
    await typeDate(page, page.locator('main'), dayInPeru(-1).typed, 0);
    await typeDate(page, page.locator('main'), dayInPeru(0).typed, 1);
    await settle(page);
    report.recent = await namesOf(page, title, 1);
    expect((report.recent as string[]).length, 'the disposals since yesterday').toBeGreaterThan(0);
    await checkLayout(page, 'operations');
  });
});

test('the reports are requested and downloaded', async ({ browser }) => {
  test.setTimeout(900_000);
  await asPharmacy(browser, 'reportes', 'report', async ({ admin, page, report }) => {
    const prescription = report.prescription = await prescribe(admin, readStock());
    await openPage(page, 'reports', pages.reports);
    /** Asks for a report, waits until the server has made it and gives back what it says. */
    const ask = async (name: string, answer: (form: Locator) => Promise<unknown> = async () => undefined) => {
      await page.getByRole('button', { name: 'Nuevo reporte' }).click();
      const form = openForm(page);
      report.offered = await pick(list(form, 'Reporte'), new RegExp(`^${name}$`));
      await settle(page);
      // The server only shows a report to whoever may see the ones of its place, so all of them have one.
      report.places = await pick(list(form, 'Lugar'), /Almacén principal/);
      await answer(form);
      await checkLayout(page, `form-report-${name.split(' ')[0].toLowerCase()}`, 'body');
      await form.getByRole('button', { name: 'Generar reporte' }).click();
      await readDone(page, 'Reporte pedido');
      const row = rowWith(page, name);
      await expect(row).toContainText(/Completado|Fallido/, { timeout: 180_000 });
      const text = clean(await row.innerText());
      expect(text, name).toContain('Completado');
      const address = await row.getByRole('link', { name: /^Descargar/ }).getAttribute('href');
      const file = await page.request.get(address!);
      expect(file.status()).toBe(200);
      const content = await file.text();
      report[name] = { address, content: content.slice(0, 2500), row: text, type: file.headers()['content-type'] };
      return content;
    };

    const inStock = await ask('Existencias en una fecha', async form => {
      await pick(list(form, 'Una fila por'), /Artículo, lugar y lote/);
    });
    expect(inStock).toContain('SIN-020');
    // It looks at the days that come, which could not be asked for.
    const expiring = await ask('Vencimientos');
    expect(expiring).toContain('SIN-020');
    expect(expiring).not.toContain('SIN-900');
    // It always failed: one of its answers was missing, and the server looked for concepts that the content does not have.
    const prescriptions = await ask('Recetas atendidas y pendientes');
    const prescribed = prescriptions.split(/\r?\n/).find(line => line.includes(prescription.orderNumber));
    report.prescribed = prescribed;
    expect(prescribed, 'the prescription that waits').toBeTruthy();
    expect(prescribed).toContain(prescription.drug);
    expect(prescribed, 'whoever prescribed it, and not somebody else').toContain('jefe Perfil');
    await checkLayout(page, 'reports');
  });
});
