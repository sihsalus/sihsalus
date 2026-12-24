import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  clean, fixture, json, medicalRecordSource, medicalRecordType, messages, rest, spa, staffSuite, viewports, type Entry,
} from './staff';

// The home page, the laboratory, imaging, allergies, the vitals header and the MINSA page, each one
// as the staff who use it. Everybody is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('servicios', process.env.SERVICES_OUTPUT!);
const patientsPath = path.join(process.env.SMOKE_STATE!, 'servicios-pacientes.json');
const readPatients = (): Record<string, { uuid: string; visit: string }> => JSON.parse(fs.readFileSync(patientsPath, 'utf8'));

const labTests = '020e5471-8750-44f6-82dd-af6d8eb63544';
const testOrderType = '52a447d3-a64a-11e3-9aeb-50e549534c5e';
const imagingOrderType = 'f9c5d0b8-8b5a-11e5-8e9b-12345678a01a';
const radiographs = '1ac7b421-f14e-49bd-b93a-70c1162b0eea';
const registrationAttribute = '0da4d3db-4385-40de-a4b0-fd8d89c4ec10';
const ordersEncounterType = '39da3525-afe4-45ff-8977-c53b7b359158';
const outpatientCare = '6f0c9a92-6f24-11e3-af88-005056821db0';
const unknownEncounterRole = 'a0b03050-c99b-11e0-9572-0800200c9a66';
const priorities = { emergency: 'e724bdb6-2c75-4b6f-a00c-d43f2c372974', urgent: 'b96959db-2106-4ce7-b39b-6fcb2ca88cda' };
const dniType = '550e8400-e29b-41d4-a716-446655440001';
const vitals = {
  systolic: '5085AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  diastolic: '5086AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  pulse: '5087AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  temperature: '5088AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  weight: '5089AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  height: '5090AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};
const diagnosis = 'Neumonía adquirida en la comunidad';
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString().replace('Z', '+0000');
const landing = (page: Page) => page.url().replace(fixture.baseURL, '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':uuid');

async function settle(page: Page) {
  await page.waitForLoadState('networkidle', { timeout: 30_000 }).catch(() => undefined);
  await page.waitForTimeout(1500);
}

// No role of the content package attends the imaging service yet: this is what the page needs.
const imagingServiceGrant = [
  'app:home', 'app:home.imagenes', 'app:home.imagenes.editar', 'View Navigation Menu', 'Get Patients', 'View Patients', 'Get Patient Identifiers',
  'View Patient Identifiers', 'Get Locations', 'View Locations', 'Get Providers', 'Get Concepts', 'View Concepts', 'Get Visits', 'Get Encounters',
  'View Encounters', 'Get Observations', 'View Observations', 'Add Observations', 'Edit Observations', 'Get Orders', 'View Orders', 'Edit Orders',
  'Get Order Types', 'View Order Types', 'Get Care Settings',
];

test('prepare the staff and the patients', async ({ context }) => {
  test.setTimeout(400_000);
  const api = context.request;
  const { location, users } = await prepareStaff(api, {
    medico: ['SIHSALUS Login', 'Provider', 'SIHSALUS Consulta Externa'],
    enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera'],
    laboratorio: ['SIHSALUS Login', 'Provider', 'Laboratorio'],
    admision: ['SIHSALUS Login', 'Provider', 'Admision'],
    farmacia: ['SIHSALUS Login', 'Provider', 'Farmacia'],
    soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'],
    imagenes: ['SIHSALUS Login', 'Provider'],
  }, { imagenes: imagingServiceGrant });
  await json(api, `provider/${users.imagenes.provider}/attribute`, { attributeType: registrationAttribute, value: 'CMP 12345' });
  const visitType = (await json(api, 'visittype?v=default')).results[0].uuid;
  const createPatient = async (givenName: string, birthdate: string, visitStart: string) => {
    const { identifier } = await json(api, `idgen/identifiersource/${medicalRecordSource}/identifier`, {});
    const { uuid } = await json(api, 'patient', {
      identifiers: [{ identifier, identifierType: medicalRecordType, location, preferred: true }],
      person: { gender: 'F', birthdate, names: [{ givenName, familyName: 'Servicios', familyName2: 'Sintetica', preferred: true }] },
    });
    const visit = await json(api, 'visit', { patient: uuid, visitType, location, startDatetime: visitStart });
    return { uuid, visit: visit.uuid };
  };
  const patients = {
    orders: await createPatient('Ordenes', '1984-03-02', hoursAgo(5 * 24)),
    allergies: await createPatient('Alergias', '1990-07-15', hoursAgo(3)),
    vitals: await createPatient('Signos', '1979-11-20', hoursAgo(6)),
    child: await createPatient('Menor', new Date(Date.now() - 730 * 86_400_000).toISOString().slice(0, 10), hoursAgo(6)),
  };
  fs.writeFileSync(patientsPath, JSON.stringify(patients));

  const createEncounter = (patient: { uuid: string; visit: string }, encounterDatetime: string, provider: string, obs: Entry[] = []) =>
    json(api, 'encounter', {
      patient: patient.uuid, visit: patient.visit, encounterType: ordersEncounterType, encounterDatetime, location,
      encounterProviders: [{ provider, encounterRole: unknownEncounterRole }], obs,
    });

  // An order that nobody attended three days ago.
  const doctor = users.medico.provider;
  const members = 'uuid,display,datatype:(display)';
  const catalog = await json(api, `concept/${labTests}?v=custom:(${members},setMembers:(${members},setMembers:(${members},setMembers:(${members}))))`);
  const tests: Array<{ uuid: string; display: string }> = [];
  const collect = (concept: any) => {
    if (concept.setMembers?.length) concept.setMembers.forEach(collect);
    else if (/numeric|num[eé]ric/i.test(concept.datatype?.display ?? '')) tests.push(concept);
  };
  collect(catalog);
  const oldTest = tests.find(({ display }) => /hemoglobina/i.test(display)) ?? tests[0];
  expect(oldTest, 'a laboratory test with a number as a result').toBeTruthy();
  const oldEncounter = await createEncounter(patients.orders, hoursAgo(3 * 24), doctor);
  const oldOrder = await json(api, 'order', {
    type: 'testorder', orderType: testOrderType, patient: patients.orders.uuid, concept: oldTest.uuid, encounter: oldEncounter.uuid,
    orderer: doctor, careSetting: outpatientCare, urgency: 'STAT', dateActivated: hoursAgo(3 * 24),
    instructions: `||priorityUuid:${priorities.emergency}||`,
  });
  await json(api, 'patientdiagnoses', {
    patient: patients.orders.uuid, encounter: oldEncounter.uuid, diagnosis: { nonCoded: diagnosis }, condition: null,
    certainty: 'PROVISIONAL', rank: 1,
  });

  // And an X-ray that the imaging service has not performed.
  const exams = (await json(api, `concept/${radiographs}?v=custom:(setMembers:(uuid,display))`)).setMembers as Array<{ uuid: string; display: string }>;
  const exam = exams.find(({ display }) => /rodilla/i.test(display)) ?? exams[0];
  const imagingOrder = await json(api, 'order', {
    type: 'order', orderType: imagingOrderType, patient: patients.orders.uuid, concept: exam.uuid, encounter: oldEncounter.uuid,
    orderer: doctor, careSetting: outpatientCare, urgency: 'STAT', dateActivated: hoursAgo(2 * 24), orderReasonNonCoded: 'Descartar fractura',
    instructions: `Cayó de una escalera ||priorityUuid:${priorities.urgent}||`,
  });

  // Triage, then a control with other measurements: two records of the same shift.
  const at = (hours: number, values: Entry) => Object.entries(values).map(([name, value]) => ({
    concept: vitals[name as keyof typeof vitals], value, obsDatetime: hoursAgo(hours),
  }));
  for (const patient of [patients.vitals, patients.child]) {
    const adult = patient === patients.vitals;
    await createEncounter(patient, hoursAgo(4), users.enfermera.provider, at(4, adult
      ? { temperature: 38.6, systolic: 128, diastolic: 82, pulse: 96 }
      : { temperature: 38.6, pulse: 118 }));
    await createEncounter(patient, hoursAgo(1), users.enfermera.provider, at(1, adult ? { weight: 62, height: 158 } : { weight: 12.1, height: 86 }));
  }
  save('prepared', {
    tests: tests.length, oldTest, exam, oldEncounter: oldEncounter.uuid, exams: exams.length,
    oldOrder: { uuid: oldOrder.uuid, orderNumber: oldOrder.orderNumber, dateActivated: oldOrder.dateActivated },
    imagingOrder: { uuid: imagingOrder.uuid, orderNumber: imagingOrder.orderNumber },
  });
});

// ---------- Home page ----------
test('everyone finds their work on the home page', async ({ browser }) => {
  test.setTimeout(600_000);
  const expected: Record<string, { sees: RegExp[]; not: RegExp[] }> = {
    admision: { sees: [/^Buscar paciente/, /^Registrar paciente/], not: [/^Laboratorio/, /^Farmacia/] },
    medico: { sees: [/^Buscar paciente/], not: [/^Laboratorio/] },
    laboratorio: { sees: [/^Laboratorio/], not: [/^Registrar paciente/, /^Farmacia/] },
    farmacia: { sees: [/^Farmacia/], not: [/^Registrar paciente/, /^Laboratorio/] },
  };
  for (const [profile, { sees, not }] of Object.entries(expected)) {
    await asStaff(browser, profile, `home-${profile}`, async ({ page, report }) => {
      await page.goto(`${spa}/home`);
      const links = page.getByRole('region', { name: 'Enlaces de referencia' });
      await links.waitFor({ timeout: 90_000 });
      await settle(page);
      const actions = page.getByRole('region', { name: 'Accesos de atención' }).getByRole('link');
      report.actions = (await actions.allInnerTexts()).map(clean);
      report.menu = (await page.locator('nav').getByRole('link').allInnerTexts()).map(clean).filter(Boolean);
      report.page = clean(await page.locator('main').first().innerText()).slice(0, 1500);
      report.references = await links.getByRole('link').evaluateAll(anchors => anchors.map(anchor => {
        const link = anchor as HTMLAnchorElement;
        const { width, height } = link.getBoundingClientRect();
        return { text: link.innerText.replace(/\s+/g, ' '), href: link.href, target: link.target, rel: link.rel, size: [Math.round(width), Math.round(height)] };
      }));
      for (const name of sees) {
        expect.soft((report.actions as string[]).some(text => name.test(text)), `${profile} sees ${name}`).toBe(true);
      }
      for (const name of not) {
        expect.soft((report.actions as string[]).some(text => name.test(text)), `${profile} does not see ${name}`).toBe(false);
      }
      expect.soft((report.references as any[]).every(({ target, rel }) => target === '_blank' && rel.includes('noopener'))).toBe(true);
      await checkLayout(page, `home-${profile}`);
    });
  }
});

// ---------- Orders ----------
/** The panel of one kind of order inside the basket. */
const basketPanel = (page: Page, title: RegExp) =>
  page.getByRole('heading', { name: title }).locator('xpath=ancestor::div[descendant::button][1]');
const workspaceSearch = (page: Page, label: string) => page.getByRole('searchbox', { name: label });

async function openBasket(page: Page, patient: string) {
  await page.goto(`${spa}/patient/${patient}/chart/Orders`);
  await page.locator('#orderTypeDropdown').waitFor({ timeout: 90_000 });
  await settle(page);
  await page.getByRole('button', { name: 'Canasta de órdenes' }).first().click();
  await page.getByRole('heading', { name: /^Órdenes de laboratorio \(/ }).waitFor();
}

test('a doctor orders a laboratory test and an X-ray', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'medico', 'orders-doctor', async ({ page, admin, report }) => {
    const { uuid: patient } = readPatients().orders;
    await openBasket(page, patient);
    report.panels = (await page.getByRole('heading', { level: 4 }).filter({ hasText: /\(\d+\)$/ }).allInnerTexts()).map(clean);
    await shot(page, 'orders-basket-empty');

    await basketPanel(page, /^Órdenes de laboratorio \(/).getByRole('button', { name: 'Agregar', exact: true }).click();
    await workspaceSearch(page, 'Buscar por tipo de prueba').fill('glucosa');
    await page.getByRole('button', { name: 'Agregar a la cesta' }).first().waitFor();
    report.labResults = (await page.getByRole('listitem').filter({ hasText: /glucosa/i }).allInnerTexts()).map(clean).slice(0, 8);
    await shot(page, 'orders-lab-search');
    await page.getByRole('button', { name: 'Agregar a la cesta' }).first().click();
    await page.getByRole('button', { name: /^Regresar a la canasta/ }).filter({ visible: true }).click();
    await page.getByRole('heading', { name: /^Órdenes de laboratorio \(1\)/ }).waitFor();

    await basketPanel(page, /^Órdenes de imágenes médicas \(/).getByRole('button', { name: 'Agregar', exact: true }).click();
    const search = page.getByPlaceholder('Buscar en Órdenes de imágenes médicas');
    await search.waitFor();
    await page.waitForTimeout(3000);
    report.beforeTyping = clean(await search.locator('xpath=ancestor::div[4]').innerText()).slice(0, 400);
    const searches: Entry = {};
    report.searches = searches;
    for (const text of ['radiografía de tórax', 'rx torax', 'ecografía obstétrica', 'tomografía cerebral', 'zzyx']) {
      await search.fill(text);
      await page.waitForTimeout(1800);
      searches[text] = (await page.getByRole('list').getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Formulario de orden' }) })
        .allInnerTexts()).map(clean).slice(0, 6);
      await shot(page, `orders-imaging-${text.replace(/\W+/g, '-')}`);
    }
    expect.soft((searches['radiografía de tórax'] as string[]).length, 'the everyday word finds the X-ray').toBeGreaterThan(0);
    expect.soft((searches['rx torax'] as string[]).length, 'and so does the abbreviation without accents').toBeGreaterThan(0);
    expect.soft(searches.zzyx).toEqual([]);

    await search.fill('radiografía de tórax');
    const result = page.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Formulario de orden' }) }).first();
    await result.waitFor();
    await checkLayout(page, 'orders-imaging-search', 'body');
    const exam = clean(await result.locator('p').first().innerText());
    report.exam = exam;
    await result.getByRole('button', { name: 'Formulario de orden' }).click();
    const presumptive = page.locator('#presumptiveDiagnosisInput');
    await presumptive.waitFor();
    await page.waitForTimeout(2000);
    report.presumptive = await presumptive.inputValue();
    expect.soft(report.presumptive, 'the diagnosis of the visit is offered').toContain('Neumonía');
    report.priorities = (await page.locator('#priorityInput option').allInnerTexts()).map(clean);
    await expect.soft(page.getByText(exam, { exact: true }).filter({ visible: true }).first(), 'the form is of the chosen exam').toBeVisible();
    await presumptive.fill('');
    await page.getByRole('button', { name: 'Guardar orden' }).click();
    await page.getByText('Escriba el diagnóstico presuntivo').filter({ visible: true }).first().waitFor();
    await checkLayout(page, 'orders-imaging-form', 'body');
    await presumptive.fill(diagnosis);
    await page.locator('#priorityInput').selectOption({ label: 'Urgente' });
    await page.locator('#additionalInstructionsInput').fill('Tos y fiebre de cinco días');
    await page.getByRole('button', { name: 'Guardar orden' }).click();
    await page.getByRole('heading', { name: /^Órdenes de imágenes médicas \(1\)/ }).waitFor();
    report.basket = clean(await page.getByRole('heading', { name: /^Órdenes de imágenes médicas \(1\)/ }).locator('xpath=ancestor::div[3]').innerText());
    await checkLayout(page, 'orders-basket', 'body');
    await page.getByRole('button', { name: 'Firmar y cerrar' }).click();
    await page.getByText(/^(Orden registrada|Órdenes registradas|Cambios en las órdenes guardados)/).first().waitFor();
    report.afterSigning = await messages(page);
    await settle(page);

    const fields = 'uuid,orderNumber,urgency,instructions,orderReasonNonCoded,display,concept:(uuid,display),orderType:(uuid,display),orderer:(uuid)';
    const stored = (await json(admin, `order?patient=${patient}&careSetting=${outpatientCare}&v=custom:(${fields})&limit=50`)).results;
    report.stored = stored;
    const imaging = stored.find((order: any) => order.orderType.uuid === imagingOrderType);
    expect.soft(imaging, 'the X-ray is stored').toBeTruthy();
    expect.soft(imaging?.orderReasonNonCoded).toBe(diagnosis);
    expect.soft(imaging?.urgency).toBe('STAT');
    expect.soft(imaging?.instructions).toContain(`||priorityUuid:${priorities.urgent}||`);
    expect.soft(imaging?.orderer.uuid).toBe(readState().users.medico.provider);

    await page.reload();
    const row = page.getByRole('row').filter({ hasText: imaging?.orderNumber });
    await row.waitFor({ timeout: 90_000 });
    report.row = clean(await row.innerText());
    expect.soft(report.row).toContain('Urgente');
    expect.soft(report.row, 'the internal mark of the priority is not shown').not.toContain('||');
    await row.getByRole('button').first().click();
    await page.getByText('Diagnóstico presuntivo').filter({ visible: true }).first().waitFor();
    await page.waitForTimeout(2500);
    report.expanded = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    expect.soft(report.expanded).toContain(diagnosis);
    expect.soft(report.expanded).not.toContain('||');
    await checkLayout(page, 'orders-page');
  });
});

// ---------- Laboratory ----------
test('the laboratory attends an order of a previous day', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'laboratorio', 'laboratory', async ({ page, admin, report }) => {
    const { uuid: patient } = readPatients().orders;
    const { oldTest, oldOrder } = JSON.parse(fs.readFileSync(path.join(process.env.SERVICES_OUTPUT!, 'prepared.json'), 'utf8'));
    await page.goto(`${spa}/home/laboratory`);
    const panel = page.getByRole('tabpanel').filter({ visible: true });
    const patientRow = panel.getByRole('row').filter({ hasText: /Ordenes/ }).first();
    await patientRow.waitFor({ timeout: 90_000 });
    await settle(page);
    report.tiles = (await page.locator('main, body').first().innerText()).slice(0, 900);
    report.tabs = (await page.getByRole('tab').allInnerTexts()).map(clean);
    report.row = clean(await patientRow.innerText());
    expect.soft(report.row, 'the order of three days ago is announced').toMatch(/Desde \d/);
    await patientRow.getByRole('button').first().click();
    await panel.getByText(oldOrder.orderNumber, { exact: true }).waitFor();
    report.details = clean(await panel.innerText()).slice(0, 3000);
    await checkLayout(page, 'laboratory-pending', 'body');
    // The box itself is hidden: people press its text.
    const previousOrders = panel.locator('label').filter({ hasText: /30 días previos/ });
    report.previousOrders = clean(await previousOrders.innerText());
    await previousOrders.click();
    await expect.soft(panel.getByText(oldOrder.orderNumber, { exact: true }), 'today only').toHaveCount(0);
    await previousOrders.click();
    await patientRow.waitFor();

    /** The actions of the old order, among the others of the patient. */
    const detailsOf = async () => {
      // The row may still be open from before: its orders can take a moment to appear, and pressing again would close it.
      const toggle = patientRow.getByRole('button').first();
      if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click();
      const order = panel.getByText(oldOrder.orderNumber, { exact: true });
      await order.waitFor();
      return order.locator('xpath=ancestor::div[descendant::button][1]');
    };
    await (await detailsOf()).getByRole('button', { name: 'Iniciar procesamiento de la solicitud' }).first().click();
    await page.getByRole('button', { name: 'Iniciar procesamiento', exact: true }).click();
    await page.getByText('Solicitud en progreso').first().waitFor();
    report.afterPicking = await messages(page);
    await page.getByRole('tab', { name: 'En progreso' }).click();
    await patientRow.waitFor();
    await (await detailsOf()).getByRole('button', { name: 'Agregar resultados de laboratorio' }).first().click();
    const field = page.locator(`[id="${oldTest.uuid}"]`);
    await field.waitFor({ timeout: 60_000 });
    report.fieldLabel = await field.evaluate((input: HTMLInputElement) => input.labels?.[0]?.innerText);
    await field.fill('12');
    await checkLayout(page, 'laboratory-result', 'body');
    await page.getByRole('button', { name: 'Guardar y cerrar' }).click();
    await page.getByText(/han sido actualizados exitosamente/).first().waitFor();
    report.afterSaving = await messages(page);
    report.saved = await json(admin, `order/${oldOrder.uuid}?v=custom:(orderNumber,fulfillerStatus,fulfillerComment,dateActivated)`);
    expect.soft((report.saved as any).fulfillerStatus).toBe('COMPLETED');
    const results = (await json(admin, `obs?patient=${patient}&concept=${oldTest.uuid}&v=custom:(uuid,value,obsDatetime,order:(orderNumber),interpretation,status)`)).results;
    report.results = results;
    expect.soft(results.map((obs: any) => [obs.value, obs.order?.orderNumber])).toEqual([[12, oldOrder.orderNumber]]);

    await page.getByRole('tab', { name: 'Completadas' }).click();
    await patientRow.waitFor();
    report.completedRow = clean(await patientRow.innerText());
    await (await detailsOf()).waitFor();
    await page.waitForTimeout(2500);
    report.completed = clean(await panel.innerText()).slice(0, 2500);
    await checkLayout(page, 'laboratory-completed', 'body');
    await patientRow.getByRole('button', { name: 'Acciones' }).click();
    await page.getByText('Imprimir resultados', { exact: true }).filter({ visible: true }).click();
    await page.locator('.cds--modal-container').filter({ visible: true }).getByRole('button', { name: 'Imprimir', exact: true }).waitFor();
    await page.waitForTimeout(2500);
    report.printed = clean((await page.locator('.cds--modal-container').filter({ visible: true }).allInnerTexts()).join(' ')).slice(0, 2500);
    await checkLayout(page, 'laboratory-print', 'body');
  });
});

// ---------- Imaging service ----------
test('the imaging service performs an X-ray and reports it', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'imagenes', 'imaging-service', async ({ page, admin, report }) => {
    const { exam, imagingOrder, oldEncounter } = JSON.parse(fs.readFileSync(path.join(process.env.SERVICES_OUTPUT!, 'prepared.json'), 'utf8'));
    const observations = async () => (await json(admin, `encounter/${oldEncounter}?v=custom:(obs:(uuid,display,order:(uuid)))`)).obs;
    const before = await observations();
    await page.goto(`${spa}/home/imaging`);
    const panel = page.getByRole('tabpanel').filter({ visible: true });
    const row = panel.getByRole('row').filter({ hasText: exam.display }).first();
    await row.waitFor({ timeout: 90_000 });
    await settle(page);
    report.tabs = (await page.getByRole('tab').allInnerTexts()).map(clean);
    report.row = clean(await row.innerText());
    expect.soft(report.row).toContain('Descartar fractura');
    expect.soft(report.row).toContain('Urgente');
    expect.soft(report.row, 'the internal mark of the priority is not shown').not.toContain('||');
    await checkLayout(page, 'imaging-to-perform');

    await row.getByRole('button', { name: /^Rechazar|^Más opciones/ }).first().click();
    report.options = (await page.getByRole('menuitem').filter({ visible: true }).allInnerTexts()).map(clean);
    await page.keyboard.press('Escape');
    await row.getByRole('button', { name: /^Marcar como realizado/ }).click();
    await page.getByText('Examen realizado. Ahora está por informar.').first().waitFor();
    await page.getByRole('tab', { name: /^Por informar/ }).click();
    await row.waitFor();
    await checkLayout(page, 'imaging-to-report');
    await row.getByRole('button', { name: /^Escribir informe/ }).click();
    await page.locator('#imaging-report-findings').waitFor();
    await page.getByRole('button', { name: 'Guardar informe' }).click();
    await page.getByText('Escriba los hallazgos').first().waitFor();
    await checkLayout(page, 'imaging-report-form', 'body');
    await page.locator('#imaging-report-findings').fill('Trazo de fractura en el platillo tibial externo.\nEspacio articular conservado.');
    await page.locator('#imaging-report-diagnosis').fill('Fractura de platillo tibial externo');
    await page.getByRole('button', { name: 'Guardar informe' }).click();
    await page.getByText('Informe guardado').first().waitFor();
    report.afterSaving = await messages(page);

    await page.getByRole('tab', { name: 'Terminados' }).click();
    await row.waitFor();
    report.finishedRow = clean(await row.innerText());
    await row.getByRole('button', { name: /^Ver informe/ }).click();
    const modal = page.locator('.cds--modal-container').filter({ visible: true });
    await modal.getByText('Fractura de platillo tibial externo').waitFor();
    report.printed = clean(await modal.innerText());
    expect.soft(report.printed, 'the author signs the report').toContain('Perfil imagenes');
    expect.soft(report.printed, 'with the registration number').toContain('CMP 12345');
    await checkLayout(page, 'imaging-report', 'body');

    report.saved = await json(admin, `order/${imagingOrder.uuid}?v=custom:(orderNumber,fulfillerStatus,fulfillerComment)`);
    expect.soft((report.saved as any).fulfillerStatus).toBe('COMPLETED');
    const after = await observations();
    report.observations = { before: before.length, after };
    expect.soft(after.filter((obs: any) => obs.order?.uuid === imagingOrder.uuid), 'one group for the report').toHaveLength(1);
    expect.soft(before.every((obs: any) => after.some(({ uuid }: any) => uuid === obs.uuid)), 'the other observations stay').toBe(true);
  });
});

test('the doctor reads the result', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'medico', 'orders-result', async ({ page, report }) => {
    const { uuid: patient } = readPatients().orders;
    const { imagingOrder, oldOrder } = JSON.parse(fs.readFileSync(path.join(process.env.SERVICES_OUTPUT!, 'prepared.json'), 'utf8'));
    await page.goto(`${spa}/patient/${patient}/chart/Orders`);
    const row = page.getByRole('row').filter({ hasText: oldOrder.orderNumber });
    await row.waitFor({ timeout: 90_000 });
    report.row = clean(await row.innerText());
    expect.soft(report.row).toMatch(/Completad/);
    await row.getByRole('button').first().click();
    await page.waitForTimeout(4000);
    report.expanded = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    await shot(page, 'orders-result', true);
    await row.getByRole('button').first().click();

    const imagingRow = page.getByRole('row').filter({ hasText: imagingOrder.orderNumber });
    report.imagingRow = clean(await imagingRow.innerText());
    expect.soft(report.imagingRow).toMatch(/Completad/);
    await imagingRow.getByRole('button').first().click();
    await page.getByText('Fractura de platillo tibial externo').first().waitFor();
    report.imagingReport = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    expect.soft(report.imagingReport, 'the findings too').toContain('Trazo de fractura');
    await checkLayout(page, 'orders-imaging-report');
  });
});

// ---------- Allergies ----------
test('a doctor assesses the allergies of a new patient', async ({ browser }) => {
  test.setTimeout(500_000);
  await asStaff(browser, 'medico', 'allergies', async ({ page, api, report }) => {
    const { uuid: patient } = readPatients().allergies;
    const status = async () => {
      const response = await api.get(`${rest}/patient/${patient}/allergy?v=custom:(display,severity:(display),reactions:(reaction:(display)))`);
      return { status: response.status(), body: response.status() === 204 ? '' : (await response.text()).slice(0, 600) };
    };
    const open = async () => {
      await page.goto(`${spa}/patient/${patient}/chart/Allergies`);
      await page.locator('main').getByRole('heading', { name: 'Alergias' }).first().waitFor({ timeout: 90_000 });
      await settle(page);
    };
    report.before = await status();
    await open();
    report.notAssessed = clean(await page.locator('main').innerText()).slice(0, 600);
    expect.soft(report.notAssessed).toContain('Sin evaluar. Pregunte al paciente');
    await checkLayout(page, 'allergies-not-assessed');
    await page.locator('main').getByRole('button', { name: 'Confirmar sin alergias conocidas' }).first().click();
    await page.getByText('Sin alergias conocidas').filter({ visible: true }).first().waitFor();
    report.afterConfirming = { messages: await messages(page), server: await status() };
    expect.soft((report.afterConfirming as any).server.status).toBe(200);
    await open();
    report.noneKnown = clean(await page.locator('main').innerText()).slice(0, 600);
    expect.soft(report.noneKnown).toContain('Sin alergias conocidas');
    await shot(page, 'allergies-none-known', true);

    await page.locator('main').getByRole('button', { name: /^Registrar alergias|^Agregar$/ }).first().click();
    const allergen = page.getByRole('combobox', { name: 'Alérgeno' });
    await allergen.click();
    report.allergens = (await page.getByRole('option').filter({ visible: true }).allInnerTexts()).map(clean).slice(0, 25);
    const options = page.getByRole('option').filter({ visible: true });
    const penicillin = options.filter({ hasText: /penicilina/i });
    const chosen = (await penicillin.count()) ? penicillin.first() : options.first();
    const allergenName = clean(await chosen.innerText());
    report.allergen = allergenName;
    await chosen.click();
    report.reactions = (await page.getByTestId('allergic-reactions-container').locator('label').allInnerTexts()).map(clean);
    await page.getByTestId('allergic-reactions-container').locator('label').first().click();
    await page.locator('label[for="severe"]').click();
    await checkLayout(page, 'allergies-form', 'body');
    await page.getByRole('button', { name: 'Guardar y cerrar' }).click();
    await page.getByText('Alergia guardada').first().waitFor();
    await open();
    report.recorded = clean(await page.locator('main').innerText()).slice(0, 800);
    report.after = await status();
    expect.soft(report.recorded).toContain(allergenName);
    await checkLayout(page, 'allergies-recorded');
  });
});

// ---------- Vitals header ----------
test('the vitals of triage stay beside the ones of the control', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'enfermera', 'vitals-header', async ({ page, report }) => {
    const patients = readPatients();
    for (const [name, wanted] of [['vitals', [/38[.,]6/, /128 \/ 82/, /62/, /24[.,]8/]], ['child', [/38[.,]6/, /12[.,]1/]]] as const) {
      await page.goto(`${spa}/patient/${patients[name].uuid}/chart/Patient%20Summary`);
      const header = page.getByRole('link', { name: 'Historial de signos vitales' }).first().locator('xpath=ancestor::div[descendant::section][1]');
      await header.waitFor({ timeout: 90_000 });
      await settle(page);
      const text = clean(await header.innerText());
      report[name] = { text, times: await header.locator('time').allInnerTexts() };
      for (const value of wanted) expect.soft(text, `${name}: ${value}`).toMatch(value);
      if (name === 'child') expect.soft(text, 'no body mass index before the age of five').not.toMatch(/IMC \d/);
      expect.soft((report[name] as any).times.length, `${name}: the earlier values say their time`).toBeGreaterThan(0);
      await checkLayout(page, `vitals-${name}`);
    }
  });
});

// ---------- Imaging ----------
test('imaging says what is missing instead of failing', async ({ browser }) => {
  test.setTimeout(400_000);
  // The core of this run has the imaging module but no Orthanc: this is what a hospital without it sees.
  await asStaff(browser, 'soporte', 'imaging-support', async ({ page, report }) => {
    await page.goto(`${spa}/patient/${readPatients().orders.uuid}/chart/Imaging`);
    await settle(page);
    await page.waitForTimeout(4000);
    report.text = clean(await page.locator('main').innerText()).slice(0, 1500);
    report.landing = landing(page);
    await checkLayout(page, 'imaging-support');
  });
  await asStaff(browser, 'medico', 'imaging-doctor', async ({ page, report }) => {
    await page.goto(`${spa}/patient/${readPatients().orders.uuid}/chart/Imaging`);
    await settle(page);
    await page.waitForTimeout(2000);
    report.text = clean(await page.locator('body').innerText()).slice(0, 1500);
    report.landing = landing(page);
    await shot(page, 'imaging-doctor', true);
  });
});

// ---------- MINSA ----------
const minsaPatient = (dni: string, changes: Entry = {}) => ({
  resourceType: 'Patient',
  id: `sintetico-${dni}`,
  active: true,
  meta: { lastUpdated: '2026-11-02T10:00:00-05:00' },
  identifier: [{
    system: 'urn:oid:2.16.840.1.113883.4.904',
    value: dni,
    type: { coding: [{ system: 'https://www.gob.pe/minsa/RENHICE/fhir/CodeSystem/IdspersonaPeru', code: '1' }] },
  }],
  name: [{
    use: 'official',
    family: 'QUISPE',
    _family: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/humanname-mothers-family', valueString: 'MAMANI' }] },
    given: ['ROSA', 'LUZ'],
  }],
  gender: 'female',
  birthDate: '1988-04-09',
  telecom: [{ system: 'phone', value: '987654321' }],
  ...changes,
});

/** MINSA is never called: an invented answer takes its place, and what the page asks is kept. */
async function answerAsMinsa(page: Page, answers: Record<string, unknown[]>) {
  const requests: string[] = [];
  await page.route('https://dyaku.minsa.gob.pe/**', route => {
    const url = new URL(route.request().url());
    requests.push(`${route.request().method()} ${url.pathname}${url.search}`);
    const found = answers[url.searchParams.get('identifier') ?? ''] ?? [];
    return route.fulfill({
      contentType: 'application/fhir+json',
      headers: { 'access-control-allow-origin': '*' },
      json: { resourceType: 'Bundle', type: 'searchset', total: found.length, entry: found.map(resource => ({ resource })) },
    });
  });
  return requests;
}

const readByDni = async (admin: APIRequestContext, dni: string) => {
  const fields = 'uuid,identifiers:(identifier,preferred,identifierType:(uuid,display)),person:(gender,birthdate,' +
    'names:(givenName,middleName,familyName,familyName2,preferred),attributes:(attributeType:(uuid,display),value))';
  return (await json(admin, `patient?q=${dni}&v=custom:(${fields})`)).results;
};

test('only support opens the MINSA page', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'admision', 'minsa-admission', async ({ page, report }) => {
    const requests = await answerAsMinsa(page, {});
    await page.goto(`${spa}/dyaku-patients`);
    await page.waitForURL(/\/home/, { timeout: 90_000 });
    await page.waitForTimeout(2500);
    report.landing = landing(page);
    report.messages = await messages(page);
    await shot(page, 'minsa-admission');
    expect.soft(requests, 'MINSA receives nothing').toEqual([]);
    expect.soft(report.messages, 'the page says why').not.toEqual([]);
  }, { serviceWorkers: 'block' });
});

test('support registers and corrects a patient with the data of MINSA', async ({ browser }) => {
  test.setTimeout(600_000);
  await asStaff(browser, 'soporte', 'minsa-support', async ({ page, admin, report }) => {
    const dni = '70123456';
    const answers: Record<string, unknown[]> = { [dni]: [minsaPatient(dni)] };
    const requests = await answerAsMinsa(page, answers);
    const search = async (text: string) => {
      await page.locator('#dyaku-dni').fill(text);
      await page.getByRole('search').getByRole('button', { name: 'Buscar' }).click();
    };
    const main = page.locator('main');
    await page.goto(`${spa}/dyaku-patients`);
    await page.locator('#dyaku-dni').waitFor({ timeout: 90_000 });
    await settle(page);
    report.onOpening = [...requests];
    expect.soft(requests, 'opening the page asks nothing to MINSA').toEqual([]);
    await checkLayout(page, 'minsa-empty');
    await search('7012');
    await page.getByText('Escriba los 8 dígitos del DNI').waitFor();
    expect.soft(requests, 'a partial number does not leave SIH.SALUS').toEqual([]);

    await search('70999999');
    await page.getByText(/El MINSA no tiene un paciente con el DNI/).waitFor();
    await checkLayout(page, 'minsa-not-found');

    await search(dni);
    await main.getByText('Sin historia en SIH.SALUS').first().waitFor();
    report.toRegister = clean(await main.innerText());
    await checkLayout(page, 'minsa-register');
    await main.getByRole('button', { name: 'Registrar paciente' }).click();
    await main.getByText('Paciente registrado').first().waitFor({ timeout: 60_000 });
    report.registered = clean(await main.innerText());
    await shot(page, 'minsa-registered', true);
    const [created] = await readByDni(admin, dni);
    report.created = created;
    expect.soft(created?.person.names).toEqual([
      expect.objectContaining({ givenName: 'ROSA', middleName: 'LUZ', familyName: 'QUISPE', familyName2: 'MAMANI', preferred: true }),
    ]);
    expect.soft(created?.person.birthdate).toMatch(/^1988-04-09/);
    expect.soft(created?.identifiers.some((item: any) => item.identifierType.uuid === dniType && item.identifier === dni)).toBe(true);

    // Later MINSA has another phone and another second surname.
    answers[dni] = [minsaPatient(dni, {
      name: [{
        use: 'official', family: 'QUISPE',
        _family: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/humanname-mothers-family', valueString: 'HUAMANI' }] },
        given: ['ROSA', 'LUZ'],
      }],
      telecom: [{ system: 'phone', value: '912345678' }],
    })];
    await page.reload();
    await page.locator('#dyaku-dni').waitFor({ timeout: 90_000 });
    await search(dni);
    await main.getByText('2 datos distintos').first().waitFor();
    report.toCorrect = clean(await main.innerText());
    await checkLayout(page, 'minsa-correct');
    const choices = main.getByRole('checkbox');
    report.choices = await choices.evaluateAll(boxes => boxes.map(box => ({
      name: (box as HTMLInputElement).labels?.[0]?.innerText ?? box.getAttribute('aria-label'), checked: (box as HTMLInputElement).checked,
    })));
    expect.soft((report.choices as any[]).every(({ checked }) => !checked), 'nothing is replaced without choosing it').toBe(true);
    await main.locator('label').filter({ hasText: /Apellido materno/ }).first().click();
    await main.getByRole('button', { name: 'Actualizar 1 dato' }).click();
    await page.getByText('Datos actualizados').first().waitFor({ timeout: 60_000 });
    await main.getByText('1 dato distinto').first().waitFor({ timeout: 60_000 });
    await page.waitForTimeout(2000);
    report.corrected = clean(await main.innerText());
    await shot(page, 'minsa-corrected', true);
    const [after] = await readByDni(admin, dni);
    report.after = after;
    expect.soft(after?.person.names, 'the same name, complete').toEqual([
      expect.objectContaining({ givenName: 'ROSA', middleName: 'LUZ', familyName: 'QUISPE', familyName2: 'HUAMANI', preferred: true }),
    ]);
    expect.soft(JSON.stringify(after?.person.attributes), 'the phone was not chosen').not.toContain('912345678');
    report.requests = requests;

    await page.setViewportSize(viewports.desktop);
    await page.goto(`${spa}/system-administration`);
    await page.getByText('Pacientes en el MINSA').first().waitFor({ timeout: 90_000 });
    await shot(page, 'minsa-card', true);
  }, { serviceWorkers: 'block' });
});
