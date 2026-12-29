import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  chosenIn, clean, createPatient, dialog, field, hoursAgo, json, list, messages, namesOf, openForm, readDone, readPrinted, rest, settle,
  spa, staffSuite, table, tick, viewports, type AttendedPatient, type Entry,
} from './staff';

// What the hospital charges: the prices that support sets, and the bills that a cashier makes, changes, charges and
// prints. Everybody and every amount is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('caja', process.env.BILLING_OUTPUT!);
const statePath = path.join(process.env.SMOKE_STATE!, 'caja-patients.json');
const administration = `${spa}/billable-services`;
const desk = `${spa}/home/billing`;
const services = { consultation: 'Consulta por médico general', laboratory: 'Procedimiento de Laboratorio', ultrasound: 'Ecografía General' };
const methods = { cash: 'Efectivo', other: 'Otro', transfer: 'Transferencia Bancaria' };
const mainDesk = 'Caja Principal - Admisión';
const outpatientVisit = 'b1f0e8a1-9c5d-4f0e-8892-81f3140fbc09';
const payerAttribute = '3a988e33-a6c0-4b76-b924-01abb998944b';
const publicInsurance = '97c6e901-7570-4ab8-a9c0-9cf2b0f5bc0c';
const laboratoryTests = '020e5471-8750-44f6-82dd-af6d8eb63544';
const outpatientCare = '6f0c9a92-6f24-11e3-af88-005056821db0';
const ordersEncounter = '39da3525-afe4-45ff-8977-c53b7b359158';
const unknownRole = 'a0b03050-c99b-11e0-9572-0800200c9a66';

interface Named { name: string; uuid: string }
interface Suite {
  exam: { display: string; uuid: string };
  patients: Record<'chart' | 'insured' | 'main' | 'ordered', AttendedPatient & { name: string }>;
}
const readSuite = (): Suite => JSON.parse(fs.readFileSync(statePath, 'utf8'));

const readNamed = async (api: APIRequestContext, resource: string) =>
  (await json(api, `billing/${resource}?v=custom:(uuid,name)&limit=100`)).results as Named[];
const uuidOf = async (api: APIRequestContext, resource: string, name: string) => {
  const found = (await readNamed(api, resource)).find(item => item.name === name);
  expect(found, `${resource}: ${name}`).toBeTruthy();
  return found!.uuid;
};

interface ServerService {
  concept: { uuid: string } | null; name: string; servicePrices: Array<{ name: string; paymentMode: Named | null; price: number; uuid: string }>;
  serviceStatus: string; shortName: string | null; uuid: string;
}
const readServices = async (api: APIRequestContext) => {
  const fields = '(uuid,name,shortName,serviceStatus,concept:(uuid),servicePrices:(uuid,name,price,paymentMode:(uuid,name)))';
  const { results } = await json(api, `billing/billableService?v=custom:${fields}&limit=100`);
  return Object.fromEntries((results as ServerService[]).map(service => [service.name, service]));
};
const pricesOf = ({ servicePrices }: ServerService) =>
  Object.fromEntries(servicePrices.map(({ paymentMode, price }) => [paymentMode?.name, Number(price)]));

/** Without the prices that the first test sets, the others would say nothing about the bills. */
async function ensurePrices(api: APIRequestContext) {
  const saved = await readServices(api);
  const wanted: Array<[string, Record<string, number>]> = [
    [services.consultation, { [methods.cash]: 10, [methods.transfer]: 12.5 }],
    [services.ultrasound, { [methods.cash]: 40, [methods.other]: 40, [methods.transfer]: 40 }],
    [services.laboratory, { [methods.cash]: 18 }],
  ];
  for (const [name, prices] of wanted) {
    const { concept, serviceStatus, servicePrices, uuid } = saved[name];
    if (servicePrices.length && (name !== services.laboratory || concept)) continue;
    await json(api, `billing/billableService/${uuid}`, {
      concept: name === services.laboratory ? readSuite().exam.uuid : null, name, serviceStatus,
      servicePrices: await Promise.all(Object.entries(prices).map(async ([method, price]) => (
        { name: method, paymentMode: await uuidOf(api, 'paymentMode', method), price }
      ))),
    });
  }
}

interface ServerBill {
  cashPoint: Named; number: string; status: string; total: number; uuid: string; visit?: string; voided: boolean;
  lines: Array<{ amount: string; name: string; uuid: string; voided: boolean }>;
  payments: Array<{ amount: number; cashier: string; method: string; tendered: number }>;
}
const billFields = 'custom:(uuid,voided,status,receiptNumber,total,visit:(uuid),cashPoint:(uuid,name),' +
  'lineItems:(uuid,voided,item,billableService,quantity,price),' +
  'payments:(uuid,voided,amount,amountTendered,instanceType:(uuid,name),cashier:(person:(display))))';
const toBill = (bill: any): ServerBill => ({
  cashPoint: bill.cashPoint, number: bill.receiptNumber, status: bill.status, total: Number(bill.total), uuid: bill.uuid, visit: bill.visit?.uuid,
  voided: bill.voided,
  lines: bill.lineItems.filter(Boolean).map((line: any) => ({
    amount: `${line.quantity} x ${Number(line.price)}`, name: line.billableService || line.item, uuid: line.uuid, voided: line.voided,
  })).sort((first: { name: string }, second: { name: string }) => first.name.localeCompare(second.name)),
  payments: bill.payments.filter((payment: any) => !payment.voided).map((payment: any) => ({
    amount: Number(payment.amount), cashier: clean(payment.cashier?.person?.display ?? ''), method: payment.instanceType?.name,
    tendered: Number(payment.amountTendered),
  })),
});
const readBill = async (api: APIRequestContext, uuid: string) => toBill(await json(api, `billing/bill/${uuid}?v=${billFields}`));
const readBillsOf = async (api: APIRequestContext, patient: string) =>
  ((await json(api, `billing/bill?patientUuid=${patient}&v=${billFields}`)).results as unknown[]).map(toBill);

/** A bill that somebody else made, to look at what happens with it afterwards. */
async function makeBill(api: APIRequestContext, { uuid: patient, visit }: AttendedPatient, quantity = 1) {
  await ensurePrices(api);
  const saved = await readServices(api);
  const lines = [{ name: services.consultation, price: 10 }, { name: services.ultrasound, price: 40 }];
  const { uuid } = await json(api, 'billing/bill', {
    cashPoint: await uuidOf(api, 'cashPoint', mainDesk), cashier: readState().users.cajera.provider, patient, visit,
    lineItems: lines.map(({ name, price }, lineItemOrder) => (
      { billableService: saved[name].uuid, lineItemOrder, price, quantity, status: 'PENDING' }
    )),
  });
  return uuid as string;
}

async function openPage(page: Page, address: string, title: string) {
  await page.goto(address);
  await page.getByRole('heading', { name: title, exact: true }).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
  await settle(page);
}
const openBills = (page: Page) => openPage(page, desk, 'Cuentas');
async function openBill(page: Page, patient: string, bill: string) {
  await page.goto(`${desk}/patient/${patient}/${bill}`);
  await billHeader(page).waitFor({ timeout: 90_000 });
  await settle(page);
}
const billHeader = (page: Page) => page.locator('header').filter({ has: page.getByRole('heading', { name: /^Cuenta \S/ }) });
/** The form that has a button. Beside a bill there may be two: the one that charges it and the one that changes it. */
const formWith = (page: Page, button: string | RegExp) =>
  page.locator('form').filter({ has: page.getByRole('button', { name: button, exact: true }), visible: true }).last();
const chargeForm = (page: Page) => formWith(page, /^Cobrar/);
const received = (page: Page) => chargeForm(page).getByRole('textbox', { name: /^Monto recibido/ });

/** What a table of amounts says, row by row. */
const readAmounts = async (page: Page, name: string) =>
  (await table(page, name).locator('tr').evaluateAll(
    rows => rows.slice(1).map(row => [...row.children].map(cell => (cell as HTMLElement).innerText)),
  )).map(cells => cells.map(clean).filter(Boolean));
const balanceOf = async (page: Page) => (await readAmounts(page, 'Servicios')).at(-1);

/** Chooses one of the options that a search offers. */
async function pick(page: Page, form: Locator, label: string, typed: string, name = typed) {
  await list(form, label).fill(typed);
  await page.getByRole('option').filter({ hasText: name, visible: true }).first().click();
  await page.waitForTimeout(400);
}
const addService = (page: Page, button: string, typed: string, name: string) => pick(page, formWith(page, button), 'Agregar un servicio', typed, name);

/** Gives a reason in the window that asks for it. */
async function removeFor(page: Page, reason: string) {
  await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
  await dialog(page).getByText('Requerido').waitFor();
  await dialog(page).getByRole('textbox', { name: 'Motivo' }).fill(reason);
  await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
}

async function findPatient(page: Page, name: string) {
  await page.locator('main').getByRole('button', { name: 'Nueva cuenta', exact: true }).click();
  await page.getByRole('searchbox', { name: /Buscar paciente por nombre/ }).filter({ visible: true }).last().fill(name);
  const result = page.getByRole('banner').filter({ hasText: name }).filter({ visible: true }).last();
  await result.waitFor({ timeout: 60_000 });
  await settle(page);
  return result;
}

test('prepare who charges and who pays', async ({ context }) => {
  test.setTimeout(420_000);
  const admin = context.request;
  // Nobody but the support staff can charge today. This is what a cashier of Admission would need besides that role.
  const admission = ['SIHSALUS Login', 'Provider', 'Admision'];
  const { location } = await prepareStaff(admin, {
    cajera: admission, enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera'], lectora: admission,
    soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'],
  }, {
    cajera: ['app:home.facturacion', 'app:home.facturacion.editar', 'View Cashier Bills', 'Manage Cashier Bills', 'Delete Cashier Bills', 'Manage Cashier Metadata'],
    lectora: ['app:home.facturacion', 'View Cashier Bills'],
  });
  const register = async (givenName: string, familyName: string, attributes: Entry[] = []) => {
    const uuid = await createPatient(admin, location, { birthdate: '1984-03-02', gender: 'F' }, { familyName, familyName2: 'Cobros', givenName });
    const { uuid: visit } = await json(admin, 'visit', { attributes, location, patient: uuid, startDatetime: hoursAgo(3), visitType: outpatientVisit });
    return { name: `${givenName} ${familyName}`, uuid: uuid as string, visit: visit as string };
  };
  const patients = {
    chart: await register('Celia', 'Historia'),
    insured: await register('Isabel', 'Asegurada', [{ attributeType: payerAttribute, value: publicInsurance }]),
    main: await register('Rosalia', 'Quispe-Huanca'),
    ordered: await register('Olinda', 'Ordenes'),
  };

  const members = 'uuid,display,datatype:(display)';
  const catalog = await json(admin, `concept/${laboratoryTests}?v=custom:(${members},setMembers:(${members},setMembers:(${members},setMembers:(${members}))))`);
  const tests: Suite['exam'][] = [];
  const collect = (concept: any) => {
    if (concept.setMembers?.length) concept.setMembers.forEach(collect);
    else if (/numeric|num[eé]ric/i.test(concept.datatype?.display ?? '')) tests.push(concept);
  };
  collect(catalog);
  const exam = tests.find(({ display }) => /hemoglobina/i.test(display)) ?? tests[0];
  expect(exam, 'a laboratory test').toBeTruthy();
  fs.writeFileSync(statePath, JSON.stringify({ exam: { display: exam.display, uuid: exam.uuid }, patients } satisfies Suite));
  save('content', { cashPoints: await readNamed(admin, 'cashPoint'), methods: await readNamed(admin, 'paymentMode'), services: await readServices(admin) });
});

test('whoever does not charge cannot open the pages', async ({ browser }) => {
  await asStaff(browser, 'enfermera', 'no-access', async ({ page, report }) => {
    await page.goto(administration);
    await expect.poll(async () => (await messages(page)).join(' · '), { timeout: 90_000 }).toContain('Acceso restringido');
    report.address = new URL(page.url()).pathname;
    expect.soft(report.address).not.toContain('billable-services');
    expect.soft(await page.getByRole('link', { name: 'Facturación', exact: true }).count(), 'the menu does not offer to charge').toBe(0);
    await shot(page, 'no-access');
  });
});

test('support gives a price to the services, and disables one', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'services', async ({ admin, page, report }) => {
    const { exam } = readSuite();
    const open = async (search: string, name: string) => {
      await page.getByRole('searchbox', { name: 'Buscar servicios' }).fill(search);
      await expect.poll(() => namesOf(page, 'Servicios'), { timeout: 30_000 }).toEqual([expect.stringContaining(name)]);
      await table(page, 'Servicios').getByRole('button', { name, exact: true }).click();
      await openForm(page).getByRole('button', { name: 'Guardar', exact: true }).waitFor();
      await page.waitForTimeout(600);
    };
    const saveForm = async () => {
      await openForm(page).getByRole('button', { name: 'Guardar', exact: true }).click();
      await readDone(page, 'Servicio guardado');
      // The message may be the one of the service before: the form only closes when the server has answered.
      await expect(page.getByRole('textbox', { name: 'Nombre corto (opcional)', exact: true }).filter({ visible: true })).toHaveCount(0);
    };
    await openPage(page, administration, 'Servicios');
    report.withoutPrice = clean(await page.locator('main').innerText()).match(/\d+ servicios habilitados no tienen precio/)?.[0];
    expect.soft(report.withoutPrice, 'the content brings no prices').toBe('14 servicios habilitados no tienen precio');
    await checkLayout(page, 'services');

    await open('médico general', services.consultation);
    await field(openForm(page), methods.cash).fill('0');
    await openForm(page).getByRole('button', { name: 'Guardar', exact: true }).click();
    await openForm(page).getByText('Escriba un monto mayor que cero').waitFor();
    await field(openForm(page), methods.cash).fill('10');
    await field(openForm(page), methods.transfer).fill('12,50');
    await checkLayout(page, 'service-form', 'body');
    await saveForm();

    await open('ecograf', services.ultrasound);
    await field(openForm(page), methods.cash).fill('40');
    await openForm(page).getByRole('button', { name: 'Mismo precio para los demás' }).click();
    await saveForm();

    await open('laboratorio', services.laboratory);
    await field(openForm(page), methods.cash).fill('18');
    await pick(page, openForm(page), 'Examen de laboratorio (opcional)', exam.display);
    await shot(page, 'service-with-exam');
    await saveForm();

    await open('hemodi', 'Sesión de Hemodiálisis');
    await tick(openForm(page), 'Habilitado');
    await saveForm();

    await page.getByRole('searchbox', { name: 'Buscar servicios' }).fill('');
    await list(page.locator('main'), 'Precio').selectOption({ label: 'Con precio' });
    await expect.poll(async () => (await namesOf(page, 'Servicios')).sort()).toEqual(Object.values(services).sort());
    await checkLayout(page, 'services-with-price');
    const saved = await readServices(admin);
    report.saved = Object.values(services).map(name => saved[name]);
    expect(pricesOf(saved[services.consultation])).toEqual({ [methods.cash]: 10, [methods.transfer]: 12.5 });
    expect(pricesOf(saved[services.ultrasound])).toEqual({ [methods.cash]: 40, [methods.other]: 40, [methods.transfer]: 40 });
    expect(saved[services.laboratory].concept?.uuid).toBe(exam.uuid);
    expect(saved['Sesión de Hemodiálisis'].serviceStatus).toBe('DISABLED');

    // A price that changes is still the same one: the bills name it.
    const before = saved[services.consultation].servicePrices.map(({ uuid }) => uuid).sort();
    await open('médico general', services.consultation);
    expect.soft(await field(openForm(page), methods.transfer).inputValue()).toBe('12.50');
    await field(openForm(page), 'Nombre corto (opcional)').fill('Medicina');
    await saveForm();
    const after = (await readServices(admin))[services.consultation];
    expect(after.servicePrices.map(({ uuid }) => uuid).sort()).toEqual(before);
    expect(after.shortName).toBe('Medicina');
    expect(pricesOf(after)).toEqual({ [methods.cash]: 10, [methods.transfer]: 12.5 });
  });
});

test('support adds, changes and removes a cash point and a payment method', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'desks', async ({ admin, page, report }) => {
    const records = [
      { add: 'Agregar caja', address: '/cash-point-config', done: 'Caja guardada', file: 'cash-points', gone: 'Caja eliminada', name: 'Caja Sintética', remove: 'Eliminar caja', resource: 'cashPoint', title: 'Cajas' },
      { add: 'Agregar medio de pago', address: '/payment-modes-config', done: 'Medio de pago guardado', file: 'methods', gone: 'Medio de pago eliminado', name: 'Tarjeta Sintética', remove: 'Eliminar medio de pago', resource: 'paymentMode', title: 'Medios de pago' },
    ];
    for (const { add, address, done, file, gone, name, remove, resource, title } of records) {
      await openPage(page, `${administration}${address}`, title);
      report[`${file}-before`] = await namesOf(page, title);
      await checkLayout(page, file);
      await page.locator('main').getByRole('button', { name: add, exact: true }).click();
      const form = openForm(page);
      await field(form, 'Nombre').fill(name);
      if (resource === 'cashPoint') {
        await form.getByRole('button', { name: 'Guardar', exact: true }).click();
        await form.getByText('Requerido').first().waitFor();
        await list(form, 'Ubicación').selectOption({ index: 1 });
      }
      await checkLayout(page, `${file}-form`, 'body');
      await form.getByRole('button', { name: 'Guardar', exact: true }).click();
      await readDone(page, done);
      await expect.poll(async () => (await readNamed(admin, resource)).map(item => item.name)).toContain(name);
      await expect.poll(async () => (await namesOf(page, title)).join(' · ')).toContain(name);

      await table(page, title).getByRole('button', { name, exact: true }).click();
      await field(openForm(page), 'Nombre').fill(`${name} 2`);
      await openForm(page).getByRole('button', { name: 'Guardar', exact: true }).click();
      await expect.poll(async () => (await namesOf(page, title)).join(' · ')).toContain(`${name} 2`);
      await table(page, title).getByRole('button', { name: `${name} 2`, exact: true }).click();
      await openForm(page).getByRole('button', { name: remove, exact: true }).click();
      await shot(page, `${file}-removal`);
      if (resource === 'cashPoint') await removeFor(page, 'Se cerró');
      else await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
      await readDone(page, gone);
      await expect.poll(async () => (await namesOf(page, title)).join(' · ')).not.toContain(name);
      expect((await readNamed(admin, resource)).map(item => item.name)).not.toContain(`${name} 2`);
    }
  });
});

test('a cashier makes a bill, corrects it, charges it in two parts and prints it', async ({ browser }) => {
  test.setTimeout(600_000);
  await asStaff(browser, 'cajera', 'bill', async ({ admin, page, report }) => {
    await ensurePrices(admin);
    const { patients: { main: patient } } = readSuite();
    const { visit } = patient;
    await openBills(page);
    report.empty = clean(await page.locator('main').innerText());
    expect.soft(report.empty).toContain('No hay cuentas por cobrar.');
    await checkLayout(page, 'bills-empty');

    const result = await findPatient(page, patient.name);
    await shot(page, 'patient-search');
    await result.getByText(patient.name).first().click();
    const create = formWith(page, 'Crear cuenta');
    await create.waitFor({ timeout: 60_000 });
    await settle(page);
    await create.getByRole('button', { name: 'Crear cuenta' }).click();
    await create.getByText('Agregue al menos un servicio').waitFor();
    await addService(page, 'Crear cuenta', 'médico', services.consultation);
    report.prices = (await list(create, 'Precio').locator('option').allTextContents()).map(clean);
    expect((report.prices as string[]).sort()).toEqual([`S/ 10.00 · ${methods.cash}`, `S/ 12.50 · ${methods.transfer}`]);
    await list(create, 'Precio').selectOption({ index: (await list(create, 'Precio').locator('option').allTextContents()).findIndex(text => text.includes(methods.transfer)) });
    await field(create, 'Cantidad').fill('2');
    await addService(page, 'Crear cuenta', 'ecograf', services.ultrasound);
    await list(create, 'Caja').selectOption({ label: mainDesk });
    report.form = clean(await create.innerText());
    expect.soft(report.form).toContain('S/ 65.00');
    await checkLayout(page, 'bill-form', 'body');
    await create.getByRole('button', { name: 'Crear cuenta' }).click();
    report.created = await readDone(page, 'Cuenta guardada');
    await billHeader(page).waitFor({ timeout: 60_000 });
    await settle(page);

    const uuid = new URL(page.url()).pathname.split('/').at(-1)!;
    expect(new URL(page.url()).pathname).toBe(`${desk}/patient/${patient.uuid}/${uuid}`);
    const made = await readBill(admin, uuid);
    report.made = made;
    expect(made).toMatchObject({ cashPoint: { name: mainDesk }, status: 'PENDING', total: 65, visit });
    expect(made.lines.map(({ amount, name }) => [name, amount])).toEqual([[services.consultation, '2 x 12.5'], [services.ultrasound, '1 x 40']]);
    const amounts = await readAmounts(page, 'Servicios');
    report.amounts = amounts;
    // The server mixes the lines of a new bill.
    expect([...amounts.slice(0, 2).sort(), ...amounts.slice(2)]).toEqual([
      [`${services.consultation} 2 × S/ 12.50 · ${methods.transfer}`, 'S/ 25.00'],
      [`${services.ultrasound} 1 × S/ 40.00`, 'S/ 40.00'],
      ['Total', 'S/ 65.00'], ['Pagado', 'S/ 0.00'], ['Saldo', 'S/ 65.00'],
    ]);
    await checkLayout(page, 'bill');

    // One service was not given: it leaves the bill, and the server keeps it with its reason.
    await table(page, 'Servicios').getByRole('button', { name: `Eliminar ${services.ultrasound}` }).click();
    await checkLayout(page, 'removal', '.cds--modal-container');
    await removeFor(page, 'No se realizó');
    await readDone(page, 'Servicio eliminado');
    await expect.poll(() => balanceOf(page)).toEqual(['Saldo', 'S/ 25.00']);

    // Changing the bill afterwards must not lose what was removed.
    await billHeader(page).getByRole('button', { name: 'Editar', exact: true }).click();
    const change = formWith(page, 'Guardar');
    await change.waitFor();
    await settle(page);
    await field(change, 'Cantidad').fill('1');
    await shot(page, 'bill-change');
    await change.getByRole('button', { name: 'Guardar', exact: true }).click();
    await expect.poll(() => balanceOf(page), { timeout: 60_000 }).toEqual(['Saldo', 'S/ 12.50']);
    const changed = await readBill(admin, uuid);
    report.changed = changed;
    expect(changed.lines.map(({ amount, name, voided }) => [name, amount, voided]).sort()).toEqual(
      [[services.consultation, '1 x 12.5', false], [services.ultrasound, '1 x 40', true]].sort());
    expect(changed.lines.map(line => line.uuid).sort(), 'the lines are still the same ones').toEqual(made.lines.map(line => line.uuid).sort());

    // The price was for a transfer, so the page proposes it. The patient pays a part in cash.
    await expect.soft(chargeForm(page).getByRole('radio', { name: methods.transfer })).toBeChecked();
    await expect(received(page)).toHaveValue('12.50');
    await tick(chargeForm(page), methods.cash);
    await received(page).fill('5');
    report.beforePart = clean(await chargeForm(page).innerText());
    expect.soft(report.beforePart).toContain('Quedará por cobrar S/ 7.50');
    expect.soft(report.beforePart).toContain(`Los precios de esta cuenta son para ${methods.transfer}.`);
    await chargeForm(page).getByRole('button', { name: /^Cobrar/ }).click();
    await readDone(page, 'Pago registrado');
    await expect.poll(() => balanceOf(page)).toEqual(['Saldo', 'S/ 7.50']);
    await expect.soft(billHeader(page)).toContainText('Pagada en parte');
    await expect.soft(billHeader(page).getByRole('button', { name: 'Editar', exact: true })).toHaveCount(0);
    await checkLayout(page, 'bill-partly-paid');

    await tick(chargeForm(page), methods.cash);
    await received(page).fill('10');
    await expect(chargeForm(page)).toContainText(/Vuelto\s*S\/\s*2\.50/);
    await chargeForm(page).getByRole('button', { name: /^Cobrar/ }).click();
    await expect.poll(() => balanceOf(page)).toEqual(['Saldo', 'S/ 0.00']);
    await expect(billHeader(page)).toContainText('Pagada');
    await expect(chargeForm(page)).toHaveCount(0);
    await expect.soft(billHeader(page).getByRole('button', { name: 'Imprimir' }), 'the focus stays in the page').toBeFocused();
    const paid = await readBill(admin, uuid);
    report.paid = paid;
    expect(paid.status).toBe('PAID');
    // The server gives them in any order, and the page shows the first one first.
    expect(paid.payments.map(({ method, tendered }) => [method, tendered]).sort()).toEqual([[methods.cash, 10], [methods.cash, 5]]);
    report.payments = await readAmounts(page, 'Pagos');
    await checkLayout(page, 'bill-paid');

    await billHeader(page).getByRole('button', { name: 'Imprimir' }).click();
    const printed = await readPrinted(page);
    report.printed = printed;
    for (const text of [`Estado de la cuenta ${paid.number}`, patient.name, 'S/ 12.50', 'vuelto S/ 2.50', 'No reemplaza la boleta ni la factura']) {
      expect.soft(printed).toContain(text);
    }

    await page.getByRole('link', { name: 'Todas las cuentas' }).click();
    await page.getByText('No hay cuentas por cobrar.').waitFor();
    await list(page.locator('main'), 'Estado').selectOption({ label: 'Pagada' });
    await expect.poll(async () => (await namesOf(page, 'Cuentas')).join(' · ')).toContain(patient.name);
    await checkLayout(page, 'bills');
  });
});

test('nothing is charged twice, and what the server refuses is said', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'cajera', 'twice', async ({ admin, page, report }) => {
    const { patients: { main: patient } } = readSuite();
    const twice = await makeBill(admin, patient);
    await openBill(page, patient.uuid, twice);
    await json(admin, `billing/bill/${twice}/payment`, {
      amount: 50, amountTendered: 50, cashier: readState().users.soporte.provider, instanceType: await uuidOf(admin, 'paymentMode', methods.cash),
    }).catch(error => { report.paymentElsewhere = String(error).slice(0, 300); });
    await tick(chargeForm(page), methods.cash);
    await chargeForm(page).getByRole('button', { name: /^Cobrar/ }).click();
    await page.getByText('Alguien cambió esta cuenta y no se cobró nada').filter({ visible: true }).waitFor();
    await expect.poll(() => balanceOf(page)).toEqual(['Saldo', 'S/ 0.00']);
    await shot(page, 'charged-elsewhere');
    report.twice = await readBill(admin, twice);
    expect((report.twice as ServerBill).payments).toHaveLength(1);

    // The content gives this method two attributes of the example of the module, and one of them is mandatory.
    const other = await makeBill(admin, patient);
    await openBill(page, patient.uuid, other);
    await tick(chargeForm(page), methods.other);
    await chargeForm(page).getByRole('button', { name: /^Cobrar/ }).click();
    await settle(page);
    report.otherMessages = await messages(page);
    report.other = await readBill(admin, other);
    await shot(page, 'other-method');
    expect.soft((report.other as ServerBill).status, 'a bill paid with Otro').toBe('PAID');
  });
});

test('a bill that was a mistake is removed with a reason', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'cajera', 'removed', async ({ admin, page, report }) => {
    const { patients: { main: patient } } = readSuite();
    const uuid = await makeBill(admin, patient);
    const { number } = await readBill(admin, uuid);
    await openBill(page, patient.uuid, uuid);
    await billHeader(page).getByRole('button', { name: 'Eliminar cuenta' }).click();
    await dialog(page).getByText(`¿Eliminar la cuenta ${number}?`).waitFor();
    await removeFor(page, 'Se hizo dos veces');
    report.done = await readDone(page, 'Cuenta eliminada');
    await expect.poll(() => new URL(page.url()).pathname.replace(/\/$/, '')).toBe(desk);
    report.removed = await readBill(admin, uuid);
    expect((report.removed as ServerBill).voided).toBe(true);
    await openBill(page, patient.uuid, uuid);
    await expect.soft(billHeader(page)).toContainText('Eliminada');
    await expect.soft(billHeader(page).getByRole('button')).toHaveCount(0);
    await shot(page, 'removed');
  });
});

test('whoever charges sees who pays for the visit and what is already due', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'cajera', 'insured', async ({ admin, page, report }) => {
    const { patients: { insured: patient } } = readSuite();
    const uuid = await makeBill(admin, patient);
    const { number } = await readBill(admin, uuid);
    await openBill(page, patient.uuid, uuid);
    const notice = page.getByText('El SIS financia esta consulta, pero su vigencia no está verificada').filter({ visible: true });
    await expect.soft(notice.first()).toBeVisible();
    await checkLayout(page, 'bill-insured');

    await openBills(page);
    await (await findPatient(page, patient.name)).getByText(patient.name).first().click();
    await formWith(page, 'Crear cuenta').waitFor({ timeout: 60_000 });
    await settle(page);
    await expect.soft(notice.first()).toBeVisible();
    await expect.soft(page.getByText(new RegExp(`${number} \\(S/\\s*50\\.00\\)`)).filter({ visible: true }).first()).toBeVisible();
    // The last cash point of this computer was the main one, but this is another browser.
    report.cashPoint = await chosenIn(list(formWith(page, 'Crear cuenta'), 'Caja'));
    await checkLayout(page, 'bill-form-insured', 'body');
  });
});

test('the server makes bills by itself for the orders', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'cajera', 'automatic', async ({ admin, page, report }) => {
    await ensurePrices(admin);
    const { exam, patients: { ordered: patient } } = readSuite();
    const { users } = readState();
    const { location } = readState();
    const { uuid: encounter } = await json(admin, 'encounter', {
      encounterDatetime: hoursAgo(1), encounterProviders: [{ encounterRole: unknownRole, provider: users.soporte.provider }],
      encounterType: ordersEncounter, location, patient: patient.uuid, visit: patient.visit,
    });
    const base = { careSetting: outpatientCare, encounter, orderer: users.soporte.provider, patient: patient.uuid };
    const order = await json(admin, 'order', { ...base, action: 'NEW', concept: exam.uuid, type: 'testorder', urgency: 'ROUTINE' });
    await expect.poll(async () => (await readBillsOf(admin, patient.uuid)).length, { message: 'a bill for the exam', timeout: 60_000 }).toBe(1);
    [report.exam] = await readBillsOf(admin, patient.uuid);
    expect.soft(report.exam).toMatchObject({ lines: [{ amount: '1 x 18', name: services.laboratory }], status: 'PENDING', visit: patient.visit });

    await openBills(page);
    await expect.poll(async () => (await namesOf(page, 'Cuentas')).join(' · ')).toContain(patient.name);
    await shot(page, 'automatic-exam');

    // The order is cancelled: its bill stays without services.
    await json(admin, 'order', { ...base, action: 'DISCONTINUE', concept: exam.uuid, orderReasonNonCoded: 'Prueba', previousOrder: order.uuid, type: 'testorder' });
    await expect.poll(async () => (await readBillsOf(admin, patient.uuid))[0].lines.every(line => line.voided), { timeout: 60_000 }).toBe(true);
    const [empty] = await readBillsOf(admin, patient.uuid);
    report.cancelled = empty;
    await openBill(page, patient.uuid, empty.uuid);
    report.cancelledPage = [clean(await billHeader(page).innerText()), ...await readAmounts(page, 'Servicios')];
    await expect.soft(billHeader(page)).toContainText('Sin monto');
    await shot(page, 'automatic-cancelled');

    // A prescription of a drug that Inventory has. Its price there is what the hospital paid for it.
    const [drug] = (await json(admin, 'drug?q=paracetamol&v=custom:(uuid,display,concept:(uuid))&limit=1')).results;
    const units = await json(admin, 'orderentryconfig');
    const oneOf = (options: Array<{ display: string; uuid: string }>, name: RegExp) => (options.find(({ display }) => name.test(display)) ?? options[0]).uuid;
    try {
      const { uuid: item } = await json(admin, 'stockmanagement/stockitem', { drugUuid: drug.uuid, expiryNotice: 120, hasExpiration: true });
      const packaging = oneOf(units.drugDispensingUnits, /tableta|unidad/i);
      const { uuid: unit } = await json(admin, 'stockmanagement/stockitempackaginguom', { factor: 1, packagingUomUuid: packaging, stockItemUuid: item });
      await json(admin, `stockmanagement/stockitem/${item}`, {
        drugUuid: drug.uuid, expiryNotice: 120, hasExpiration: true, purchasePrice: 0.35, purchasePriceUoMUuid: unit,
      });
      await json(admin, 'order', {
        ...base, action: 'NEW', asNeeded: false, concept: drug.concept.uuid, dose: 1, doseUnits: oneOf(units.drugDosingUnits, /tableta/i),
        dosingInstructions: 'Con agua', dosingType: 'org.openmrs.SimpleDosingInstructions', drug: drug.uuid, duration: 5,
        durationUnits: oneOf(units.durationUnits, /d[ií]a/i), frequency: '136ebdb7-e989-47cf-8ec6-4e8b2ffe0ab5', numRefills: 0, quantity: 15,
        quantityUnits: oneOf(units.drugDispensingUnits, /tableta/i), route: oneOf(units.drugRoutes, /oral/i), type: 'drugorder', urgency: 'STAT',
      });
      await page.waitForTimeout(15_000);
      report.prescription = (await readBillsOf(admin, patient.uuid)).find(({ uuid }) => uuid !== empty.uuid) ?? 'without a bill';
    } catch (error) {
      report.prescription = String(error).slice(0, 600);
    }
    expect.soft(report.prescription).toMatchObject({ lines: [{ amount: '15 x 0.35', name: drug.display }], status: 'PENDING' });
  });
});

test('whoever only consults the bills can print them, but not touch them', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'lectora', 'read-only', async ({ admin, page, report }) => {
    const { patients: { main: patient } } = readSuite();
    const uuid = await makeBill(admin, patient);
    await openBills(page);
    await expect.poll(async () => (await namesOf(page, 'Cuentas')).join(' · ')).toContain(patient.name);
    report.list = clean(await page.locator('main').innerText());
    await expect.soft(page.getByRole('button', { name: 'Nueva cuenta' })).toHaveCount(0);
    await checkLayout(page, 'read-only-list');
    await openBill(page, patient.uuid, uuid);
    report.buttons = (await billHeader(page).getByRole('button').allInnerTexts()).map(clean);
    expect.soft(report.buttons).toEqual(['Imprimir']);
    await expect.soft(chargeForm(page)).toHaveCount(0);
    await shot(page, 'read-only-bill');
    // The buttons are not what protects a bill.
    const { users } = readState();
    const attempt = await page.request.post(`${rest}/billing/bill/${uuid}/payment`, {
      data: { amount: 50, amountTendered: 50, cashier: users.lectora.provider, instanceType: await uuidOf(admin, 'paymentMode', methods.cash) },
    });
    report.paymentRefused = attempt.status();
    expect.soft(attempt.ok(), 'the server refuses the payment too').toBeFalsy();
    expect((await readBill(admin, uuid)).payments).toEqual([]);
  });
});

test('support sees the bills in the chart, and makes one there', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'chart', async ({ admin, page, report }) => {
    await ensurePrices(admin);
    const { patients: { chart: patient } } = readSuite();
    const title = 'Historial de facturación';
    await page.goto(`${spa}/patient/${patient.uuid}/chart/${encodeURIComponent('Billing history')}`);
    await page.getByRole('heading', { name: title, exact: true }).filter({ visible: true }).last().waitFor({ timeout: 90_000 });
    await settle(page);
    await page.getByText('Aún no tiene cuentas.').waitFor();
    await checkLayout(page, 'chart-empty');
    await page.locator('main').getByRole('button', { name: 'Nueva cuenta', exact: true }).click();
    const create = formWith(page, 'Crear cuenta');
    await create.waitFor({ timeout: 60_000 });
    await settle(page);
    await addService(page, 'Crear cuenta', 'Medicina', services.consultation).catch(() => addService(page, 'Crear cuenta', 'médico', services.consultation));
    await list(create, 'Caja').selectOption({ label: mainDesk });
    await shot(page, 'chart-form');
    await create.getByRole('button', { name: 'Crear cuenta' }).click();
    await readDone(page, 'Cuenta guardada');
    await expect(table(page, title).locator('tbody > tr').first()).toContainText(services.consultation);
    const [bill] = await readBillsOf(admin, patient.uuid);
    report.bill = bill;
    expect(bill).toMatchObject({ lines: [{ amount: '1 x 10', name: services.consultation }], status: 'PENDING', visit: patient.visit });
    await page.getByRole('button', { name: `Detalles de Cuenta ${bill.number}` }).click();
    await checkLayout(page, 'chart');

    await table(page, title).getByRole('link', { name: bill.number, exact: true }).click();
    await billHeader(page).waitFor({ timeout: 90_000 });
    await settle(page);
    // The support role has every privilege of the cash desk but the one that removes a bill, which nobody ever creates.
    await expect(billHeader(page).getByRole('button', { name: 'Editar' })).toBeVisible();
    await expect(billHeader(page).getByRole('button', { name: 'Eliminar cuenta' })).toHaveCount(0);
    await shot(page, 'support-bill');
  });
});

test('the pages of the cash desk follow the width of a phone', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'cajera', 'phone', async ({ admin, page, report }) => {
    const { patients: { main: patient } } = readSuite();
    const uuid = await makeBill(admin, patient, 3);
    await page.setViewportSize(viewports.phone);
    await openBills(page);
    await page.getByRole('link', { name: patient.name }).filter({ visible: true }).first().scrollIntoViewIfNeeded();
    await shot(page, 'phone-list', true);
    await openBill(page, patient.uuid, uuid);
    await shot(page, 'phone-bill', true);
    await billHeader(page).getByRole('button', { name: 'Editar', exact: true }).click();
    const change = formWith(page, 'Guardar');
    await change.waitFor();
    await settle(page);
    await shot(page, 'phone-form');
    const buttons = change.getByRole('button', { name: 'Guardar', exact: true });
    const box = (await buttons.boundingBox())!;
    report.saveButton = box;
    expect(box.x + box.width, 'the button fits').toBeLessThanOrEqual(viewports.phone.width);
    expect(box.y + box.height, 'the button is in sight').toBeLessThanOrEqual(viewports.phone.height);
    // The server keeps the lines of a new bill in any order.
    await field(change.getByRole('listitem').filter({ hasText: services.consultation }), 'Cantidad').fill('4');
    await buttons.click();
    await expect.poll(() => balanceOf(page), { timeout: 60_000 }).toEqual(['Saldo', 'S/ 160.00']);
  });
});
