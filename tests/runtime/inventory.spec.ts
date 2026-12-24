import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import { clean, daysAgo, dialog, hoursAgo, json, messages, rowWith, settle, spa, staffSuite, typeDate, type Entry } from './staff';

// The inventory as the staff of a pharmacy: what they see, what they register and who approves it.
// Everybody and every batch is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, save, shot } = staffSuite('inventario', process.env.INVENTORY_OUTPUT!);
const stockPath = path.join(process.env.SMOKE_STATE!, 'inventario-stock.json');
const app = `${spa}/stock-management`;

interface Reference { uuid: string; name: string }
interface Batch { batchNo: string; expiration: string; item: Reference; quantity: number; uuid: string }
interface Stock {
  batches: Record<'soon' | 'later' | 'far', Batch>;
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
const giveScope = (admin: APIRequestContext, { operationTypes, places, users }: Pick<Stock, 'operationTypes' | 'places' | 'users'>, profile: string, role: string) =>
  json(admin, 'stockmanagement/userrolescope', {
    enabled: true, permanent: true, role, userUuid: users[profile],
    locations: Object.values(places).map(({ uuid }) => ({ enableDescendants: true, locationUuid: uuid })),
    operationTypes: Object.values(operationTypes).map(uuid => ({ operationTypeUuid: uuid })),
  });
const scopesOf = async (admin: APIRequestContext, userUuid: string) =>
  (await json(admin, 'stockmanagement/userrolescope?v=default&limit=50')).results.filter((scope: any) => scope.userUuid === userUuid);

/** Chooses an option of a field that is filtered while typing, and says how many options it offered. */
async function choose(page: Page, field: string, option: RegExp, typed = '') {
  await page.locator(field).click();
  if (typed) await page.locator(field).pressSequentially(typed, { delay: 30 });
  const options = page.getByRole('option').filter({ visible: true });
  const wanted = options.filter({ hasText: option }).first();
  await wanted.waitFor({ timeout: 20_000 });
  const offered = await options.count();
  const chosen = clean(await wanted.innerText());
  await wanted.click();
  return { chosen, offered };
}

const table = (page: Page, name: string) => page.getByRole('table', { name, exact: true });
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

test('prepare the pharmacy', async ({ browser, context }) => {
  test.setTimeout(600_000);
  const admin = context.request;
  await prepareStaff(admin, {
    tecnico: ['SIHSALUS Login', 'Provider', 'Inventory Clerk'],
    jefe: ['SIHSALUS Login', 'Provider', 'Inventory Manager'],
    administrador: ['SIHSALUS Login', 'Provider', 'Inventory Administrator'],
    reportes: ['SIHSALUS Login', 'Provider', 'Inventory Reporting'],
  });

  const users: Record<string, string> = {};
  for (const profile of ['tecnico', 'jefe', 'administrador', 'reportes']) {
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

  const dispensingUnits = await membersOf(admin, catalogs.dispensingUnits);
  const packagingUnits = await membersOf(admin, catalogs.packagingUnits);
  const reasons = await membersOf(admin, catalogs.reasons);
  const sourceTypes = await membersOf(admin, catalogs.sourceTypes);
  save('catalogs', { dispensingUnits, operationTypes, packagingUnits, places, reasons, sourceTypes });

  await asStaff(browser, 'jefe', 'stock', async ({ api, report }) => {
    const items: Stock['items'] = [];
    for (const search of drugs) {
      const [drug] = (await json(admin, `drug?q=${encodeURIComponent(search)}&v=custom:(uuid,display)&limit=1`)).results;
      if (!drug) continue;
      const { uuid } = await json(api, 'stockmanagement/stockitem', {
        dispensingUnitUuid: oneOf(dispensingUnits, /tableta|frasco/i), drugUuid: drug.uuid, expiryNotice: 90, hasExpiration: true,
      });
      const unit = await json(api, 'stockmanagement/stockitempackaginguom', {
        factor: 10, packagingUomUuid: oneOf(packagingUnits, /caja/i), stockItemUuid: uuid,
      });
      items.push({ name: drug.display, unit: unit.uuid, uuid });
    }
    report.items = items;
    expect(items.length, 'drugs for two pages').toBeGreaterThan(10);

    const source = await json(api, 'stockmanagement/stocksource', {
      acronym: 'ALM', name: 'Almacén Sintético', sourceType: oneOf(sourceTypes, /compra/i),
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

    // A receipt that is already in the store: a batch that expires soon, another within six months and one that does not.
    const line = (item: Stock['items'][number], batchNo: string, days: number, quantity: number) => ({
      batchNo, expiration: inDays(days), quantity, stockItemPackagingUOMUuid: item.unit, stockItemUuid: item.uuid,
    });
    const received = [line(items[0], 'SIN-020', 20, 12), line(items[1], 'SIN-100', 100, 5), line(items[1], 'SIN-900', 900, 30)];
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
      far: await batchOf(items[1], received[2]), later: await batchOf(items[1], received[1]), soon: await batchOf(items[0], received[0]),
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
  await asStaff(browser, 'tecnico', 'without-places', async ({ page, report }) => {
    await page.goto(app);
    await expect(page.getByText('No tiene lugares de inventario asignados')).toBeVisible({ timeout: 90_000 });
    await settle(page);
    report.address = page.url();
    report.summary = clean(await page.locator('main').innerText()).slice(0, 900);
    await checkLayout(page, 'without-places');
    await openPage(page, 'operations', 'Operaciones de inventario');
    await expect(page.getByText('No tiene lugares de inventario asignados')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Nueva operación' })).toHaveCount(0);
  });
});

test('the administrator gives a place to the technician', async ({ browser }) => {
  test.setTimeout(300_000);
  const { operationTypes, places, users } = readStock();
  await asStaff(browser, 'administrador', 'scope', async ({ admin, page, report }) => {
    await openPage(page, 'user-scopes', 'Ámbitos de rol de usuario');
    await page.getByRole('button', { name: 'Agregar ámbito' }).click();
    await page.locator('#userName').waitFor({ timeout: 60_000 });
    await settle(page);
    report.person = await choose(page, '#userName', /tecnico/i, 'tecnico');
    report.roles = (await page.locator('#select-role option').allInnerTexts()).map(clean);
    await page.locator('#select-role').selectOption('Inventory Clerk');
    for (const uuid of Object.values(operationTypes)) await page.locator(`label[for="${uuid}"]`).click();
    for (const { uuid } of Object.values(places)) await page.locator(`label[for="chk-loc-child-${uuid}"]`).click();
    // Whether the places inside the chosen one can be added too.
    const inside = page.locator(`#tg-loc-child-${places.store.uuid}`);
    const readToggle = async () => (await inside.count()) ? inside.getAttribute('aria-checked') : 'no toggle';
    const before = await readToggle();
    await page.locator(`label[for="tg-loc-child-${places.store.uuid}"]`).click({ timeout: 5000 }).catch(() => undefined);
    report.placesInside = { after: await readToggle(), before };
    await checkLayout(page, 'form-scope', 'body');
    await page.getByRole('button', { name: 'Guardar' }).click();
    await expect.poll(() => messages(page), { timeout: 30_000 }).not.toEqual([]);
    report.messages = await messages(page);
    await expect(rowWith(page, 'tecnico')).toBeVisible({ timeout: 30_000 });
    report.row = clean(await rowWith(page, 'tecnico').innerText());
    report.saved = await scopesOf(admin, users.tecnico);
    expect(report.saved, 'the scope of the technician').toHaveLength(1);
    await checkLayout(page, 'scopes');
  });
});

test('the summary says what expires, what ran out, what waits and what was disposed of', async ({ browser }) => {
  test.setTimeout(300_000);
  const { batches, items } = readStock();
  await asStaff(browser, 'jefe', 'summary', async ({ page, report }) => {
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
    await page.getByRole('heading', { name: 'Operaciones de inventario' }).waitFor();
    report.pendingAddress = page.url();
    expect(await page.getByLabel('Estado', { exact: true }).evaluate((field: HTMLSelectElement) => field.selectedOptions[0].text)).toBe('Operaciones pendientes');
  });
});

test('the items have a second page that stays, and are found by any part of their name', async ({ browser }) => {
  test.setTimeout(300_000);
  const { items } = readStock();
  await asStaff(browser, 'jefe', 'items', async ({ page, report }) => {
    const title = 'Artículos de inventario';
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

test('a new item is registered with its units', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'jefe', 'item-form', async ({ admin, page, report }) => {
    await openPage(page, 'items', 'Artículos de inventario');
    await page.getByRole('button', { name: 'Agregar artículo' }).click();
    await page.getByText('Farmacéuticos', { exact: true }).first().click();
    report.drug = await choose(page, '#drugUuid', /CIPROFLOXACINO/i, 'CIPROFLOXACINO');
    report.dispensingUnit = await choose(page, '#dispensingUnitUuid', /./);
    await page.getByText(/^(Sí|Yes)$/).first().click();
    await page.locator('#expiryNotice').fill('90');
    await checkLayout(page, 'form-item', 'body');
    await page.locator('button[name=save]').click();
    await expect.poll(() => messages(page), { timeout: 30_000 }).not.toEqual([]);
    report.messages = await messages(page);
    await settle(page);
    const [item] = (await json(admin, 'stockmanagement/stockitem?q=ciprofloxacino&v=full')).results;
    report.saved = item;
    expect(item, 'the item on the server').toBeTruthy();
    // The form opens again to add the units in which the item comes.
    await shot(page, 'form-item-units');
    report.afterSaving = clean(await page.locator('body').innerText()).slice(0, 1500);
    report.packagingUnit = await choose(page, 'input[id^="packagingUomUuid-"]', /caja/i).catch(error => String(error).slice(0, 300));
    await page.locator('#new-package-unit').fill('100').catch(error => { report.packSize = String(error).slice(0, 300); });
    await checkLayout(page, 'form-item-units', 'body');
    await page.locator('button[name=save]').filter({ visible: true }).first().click();
    await settle(page);
    report.unitMessages = await messages(page);
    report.units = (await json(admin, `stockmanagement/stockitempackaginguom?stockItemUuid=${item.uuid}&v=default`)).results;
    expect((report.units as Entry[]).map(({ factor }) => Number(factor)), 'a box of 100').toContain(100);
  });
});

test('a new source is registered', async ({ browser }) => {
  test.setTimeout(240_000);
  await asStaff(browser, 'jefe', 'source', async ({ admin, page, report }) => {
    await openPage(page, 'sources', 'Fuentes');
    await page.getByRole('button', { name: /fuente/i }).first().click();
    await page.locator('#fullname').fill('Droguería Sintética');
    await page.locator('#acronym').fill('DRO');
    report.types = (await page.locator('#sourceType option').allInnerTexts()).map(clean);
    await page.locator('#sourceType').selectOption({ index: 1 });
    await checkLayout(page, 'form-source', 'body');
    await page.getByRole('button', { name: 'Guardar' }).click();
    await expect(rowWith(page, 'Droguería Sintética')).toBeVisible({ timeout: 30_000 });
    report.messages = await messages(page);
    report.saved = (await json(admin, 'stockmanagement/stocksource?v=default')).results;
    await page.getByRole('searchbox', { name: 'Buscar fuentes' }).fill('drogueria');
    await expect(rowWith(page, 'Droguería Sintética')).toBeVisible();
    await expect(rowWith(page, 'Almacén Sintético')).toHaveCount(0);
    await checkLayout(page, 'sources');
  });
});

/** Fills a receipt in the form and leaves it in its last step. */
async function fillReceipt(page: Page, report: Entry, item: string, batchNo: string) {
  await page.getByRole('button', { name: 'Nueva operación' }).click();
  report.types = (await page.getByRole('menuitem').allInnerTexts()).map(clean);
  await page.getByRole('menuitem', { name: 'Recepción' }).click();
  await page.locator('#sourceUuid').waitFor({ timeout: 60_000 });
  await settle(page);
  report.sources = await choose(page, '#sourceUuid', /Almacén Sintético/);
  report.destination = await page.locator('#destinationUuid').inputValue();
  if (!report.destination) report.destinations = await choose(page, '#destinationUuid', /Almacén principal/);
  report.responsible = await page.locator('#responsiblePersonUuid').inputValue().catch(() => 'no field');
  await checkLayout(page, 'form-receipt-details', 'body');
  await page.getByRole('button', { name: 'Siguiente', exact: true }).click();
  await page.locator('#search-stock-operation-item').fill(item.split(' ')[0]);
  const found = page.locator('.cds--tile--clickable').filter({ visible: true });
  await found.first().waitFor({ timeout: 30_000 });
  report.itemsFound = (await found.allInnerTexts()).map(clean);
  await checkLayout(page, 'form-receipt-search', 'body');
  await found.first().click();
  await page.locator('#batchNumber').fill(batchNo);
  const expiration = new Date(Date.now() + 200 * 86_400_000);
  await page.locator('#expiration-input').fill(
    [String(expiration.getUTCDate()).padStart(2, '0'), String(expiration.getUTCMonth() + 1).padStart(2, '0'), expiration.getUTCFullYear()].join('/'),
  );
  await page.keyboard.press('Tab');
  await page.locator('#qty').fill('8');
  report.units = await choose(page, '#stockItemPackagingUOMUuid', /caja/i);
  await checkLayout(page, 'form-receipt-item', 'body');
  await page.getByRole('button', { name: 'Guardar' }).filter({ visible: true }).last().click();
  await expect(page.getByText(batchNo).first()).toBeVisible({ timeout: 20_000 });
  await checkLayout(page, 'form-receipt-items', 'body');
  await page.getByRole('button', { name: 'Siguiente', exact: true }).click();
  await page.locator('label[for="rbgApprovelRequired-true"]').click();
  await checkLayout(page, 'form-receipt-send', 'body');
}

test('the technician sends a receipt, the manager returns it with a reason and then approves it', async ({ browser }) => {
  test.setTimeout(480_000);
  const stock = readStock();
  let operation = '';
  let operationNumber = '';
  await asStaff(browser, 'tecnico', 'receipt-sent', async ({ admin, api, page, report }) => {
    const title = 'Operaciones de inventario';
    // What follows does not depend on the form of the scopes.
    if (!(await scopesOf(admin, stock.users.tecnico)).length) await giveScope(admin, stock, 'tecnico', 'Inventory Clerk');
    await openPage(page, 'operations', title);
    try {
      await fillReceipt(page, report, stock.items[2].name, 'FORM-1');
      await page.locator('button[name=submit]').click();
      await dialog(page).waitFor({ timeout: 30_000 });
      report.question = clean(await dialog(page).innerText());
      await dialog(page).getByRole('button', { name: 'Enviar' }).click();
      await expect(dialog(page)).toHaveCount(0);
      report.messages = await messages(page);
    } catch (error) {
      // What follows does not depend on the form.
      report.formFailed = String(error).slice(0, 900);
      report.formMessages = await messages(page);
      await shot(page, 'form-receipt-failed', true);
    }
    const mine = (await json(api, 'stockmanagement/stockoperation?status=SUBMITTED&v=full&limit=5')).results;
    operation = mine[0]?.uuid ?? await register(api, stock, 'receipt', {
      approvalRequired: true, destinationUuid: stock.parties.store, sourceUuid: stock.parties.source, stockOperationItems: [{
        batchNo: 'FORM-1', expiration: inDays(200), quantity: 8, stockItemPackagingUOMUuid: stock.items[2].unit, stockItemUuid: stock.items[2].uuid,
      }],
    });
    if (!mine.length) await act(api, operation, 'SUBMIT');
    const sent = await readOperation(api, operation);
    report.operation = sent;
    operationNumber = sent.operationNumber;
    expect.soft(report.formFailed, 'the receipt can be registered in the form').toBeUndefined();
  });

  await asStaff(browser, 'jefe', 'receipt-returned', async ({ api, page, report }) => {
    const title = 'Operaciones de inventario';
    await openPage(page, 'operations', title);
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill(operationNumber);
    await expect.poll(async () => (await namesOf(page, title)).length, { timeout: 30_000 }).toBe(1);
    await page.getByRole('button', { name: `Detalles de ${operationNumber}` }).click();
    await page.getByRole('button', { name: 'Devolver' }).waitFor();
    report.details = clean(await table(page, title).innerText());
    expect(report.details).toContain('FORM-1');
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

  await asStaff(browser, 'tecnico', 'receipt-again', async ({ api, page, report }) => {
    await openPage(page, 'operations?status=pending', 'Operaciones de inventario');
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill(operationNumber);
    await page.getByRole('button', { name: `Detalles de ${operationNumber}` }).click();
    await expect(page.getByText('Falta la guía de remisión')).toBeVisible();
    report.actions = (await page.locator('main').getByRole('button').allInnerTexts()).map(clean).filter(Boolean);
    await rowWith(page, operationNumber).getByRole('button', { name: operationNumber, exact: true }).click();
    await settle(page);
    await shot(page, 'form-returned');
    await act(api, operation, 'SUBMIT');
  });

  await asStaff(browser, 'jefe', 'receipt-approved', async ({ api, page, report }) => {
    await openPage(page, 'operations', 'Operaciones de inventario');
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill(operationNumber);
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
  await asStaff(browser, 'jefe', 'shortage', async ({ admin, api, page, report }) => {
    const reasons = await membersOf(admin, catalogs.reasons);
    const uuid = await register(api, stock, 'disposed', {
      approvalRequired: true, reasonUuid: oneOf(reasons, /vencimiento/i), sourceUuid: stock.parties.store, stockOperationItems: [{
        quantity: 17, stockBatchUuid: soon.uuid, stockItemPackagingUOMUuid: stock.items[0].unit, stockItemUuid: soon.item.uuid,
      }],
    });
    // Whichever step checks the balance first.
    const sent = await api.post('/openmrs/ws/rest/v1/stockmanagement/stockoperationaction', { data: { name: 'SUBMIT', reason: '', uuid } });
    report.submit = { status: sent.status(), text: (await sent.text()).slice(0, 700) };
    const operation = await readOperation(api, uuid);
    report.operation = operation;
    await openPage(page, 'operations', 'Operaciones de inventario');
    await page.getByRole('searchbox', { name: 'Buscar por número o lugar' }).fill(operation.operationNumber);
    await page.getByRole('button', { name: `Detalles de ${operation.operationNumber}` }).click();
    await page.getByRole('button', { name: 'Cancelar' }).first().waitFor();
    report.actions = (await page.locator('main').getByRole('button').allInnerTexts()).map(clean).filter(Boolean);
    if (operation.status === 'NEW') {
      // The balance is already checked when it is sent, and that starts in the form.
      await rowWith(page, operation.operationNumber).getByRole('button', { name: operation.operationNumber, exact: true }).click();
      await settle(page);
      await page.getByText('Enviar/Completar').first().click({ timeout: 10_000 }).catch(() => undefined);
      await page.locator('label[for="rbgApprovelRequired-true"]').click();
      await page.locator('button[name=submit]').click();
    } else {
      await page.getByRole('button', { name: 'Aprobar' }).click();
    }
    await dialog(page).waitFor({ timeout: 30_000 });
    await dialog(page).getByRole('button', { name: /^(Enviar|Aprobar)$/ }).click();
    await expect(dialog(page)).toContainText('No se pudo actualizar la operación', { timeout: 30_000 });
    report.refusal = clean(await dialog(page).innerText());
    expect(report.refusal).toContain('SIN-020');
    expect(report.refusal).toMatch(/Falta: 5 /);
    await checkLayout(page, 'window-refused', '.cds--modal-container');
  });
});

test('the operations are found by number, place, type and date on every page', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'jefe', 'operations', async ({ api, page, report }) => {
    const title = 'Operaciones de inventario';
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
    await typeDate(page, page.locator('main'), daysAgo(1), 0);
    await typeDate(page, page.locator('main'), daysAgo(0), 1);
    await settle(page);
    report.recent = await namesOf(page, title, 1);
    expect((report.recent as string[]).length, 'the disposals since yesterday').toBeGreaterThan(0);
    await checkLayout(page, 'operations');
  });
});

test('a report of the stock is requested and downloaded', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'reportes', 'report', async ({ page, report }) => {
    await openPage(page, 'reports', 'Reportes');
    await page.getByRole('button', { name: 'Nuevo reporte' }).click();
    await page.locator('#report').waitFor({ timeout: 60_000 });
    await settle(page);
    await page.locator('#report').click();
    report.names = (await page.getByRole('option').allInnerTexts()).map(clean);
    await page.getByRole('option').filter({ hasText: /stock status|estado/i }).first().click();
    await settle(page);
    await checkLayout(page, 'form-report', 'body');
    report.fields = (await page.locator('form label, form legend').allInnerTexts()).map(clean).filter(Boolean);
    if (await page.locator('#inventoryGroupBy').count()) await page.locator('#inventoryGroupBy').selectOption('LocationStockItem');
    if (await page.locator('#location').count()) await page.locator('#location').selectOption({ index: 1 });
    await page.getByRole('button', { name: 'Guardar' }).click();
    await settle(page);
    report.messages = await messages(page);
    await expect(page.getByRole('link', { name: 'Descargar' }).first()).toBeVisible({ timeout: 180_000 });
    const address = await page.getByRole('link', { name: 'Descargar' }).first().getAttribute('href');
    const file = await page.request.get(address!);
    report.file = { address, size: (await file.body()).length, status: file.status(), type: file.headers()['content-type'] };
    expect(file.status()).toBe(200);
    await checkLayout(page, 'reports');
  });
});
