import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  clean, createPatient, daysAgo, dialog, dniType, fillForm, fixture, hoursAgo, json, messages, notifications, openForm, readDone, readPrinted, rest, rowWith,
  settle, spa, staffSuite, typeDate, viewports, type Entry,
} from './staff';

// The home page, the laboratory, imaging, allergies, the vitals header and the MINSA page, each one
// as the staff who use it. Everybody is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('servicios', process.env.SERVICES_OUTPUT!);
const patientsPath = path.join(process.env.SMOKE_STATE!, 'servicios-pacientes.json');
const readPatients = (): Record<string, { uuid: string; visit: string }> => JSON.parse(fs.readFileSync(patientsPath, 'utf8'));
/** What a test has left in the evidence, for the ones that go on from there. */
const readEvidence = (file: string) => JSON.parse(fs.readFileSync(path.join(process.env.SERVICES_OUTPUT!, `${file}.json`), 'utf8'));

const labTests = '020e5471-8750-44f6-82dd-af6d8eb63544';
const testOrderType = '52a447d3-a64a-11e3-9aeb-50e549534c5e';
const imagingOrderType = 'f9c5d0b8-8b5a-11e5-8e9b-12345678a01a';
const radiographs = '1ac7b421-f14e-49bd-b93a-70c1162b0eea';
const registrationAttribute = '0da4d3db-4385-40de-a4b0-fd8d89c4ec10';
const ordersEncounterType = '39da3525-afe4-45ff-8977-c53b7b359158';
const outpatientCare = '6f0c9a92-6f24-11e3-af88-005056821db0';
const unknownEncounterRole = 'a0b03050-c99b-11e0-9572-0800200c9a66';
const priorities = { emergency: 'e724bdb6-2c75-4b6f-a00c-d43f2c372974', urgent: 'b96959db-2106-4ce7-b39b-6fcb2ca88cda' };
const medications = { amoxicillin: 'fea1180e-c138-4d37-a5c0-4b964cb00808', paracetamol: '2bd33f65-5a26-40fe-acfa-b502e2205297' };
const threeTimesADay = '136ebdb7-e989-47cf-8ec6-4e8b2ffe0ab5';
const vitals = {
  systolic: '5085AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  diastolic: '5086AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  pulse: '5087AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  temperature: '5088AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  weight: '5089AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  height: '5090AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};
const diagnosis = 'Neumonía adquirida en la comunidad';
const landing = (page: Page) => page.url().replace(fixture.baseURL, '').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, ':uuid');

// No role of the content package attends the imaging service yet: this is what the page needs.
const imagingServiceGrant = [
  'app:home', 'app:home.imagenes', 'app:home.imagenes.editar', 'View Navigation Menu', 'Get Patients', 'View Patients', 'Get Patient Identifiers',
  'View Patient Identifiers', 'Get Locations', 'View Locations', 'Get Providers', 'Get Concepts', 'View Concepts', 'Get Visits', 'Get Encounters',
  'View Encounters', 'Get Observations', 'View Observations', 'Add Observations', 'Edit Observations', 'Get Orders', 'View Orders', 'Edit Orders',
  'Get Order Types', 'View Order Types', 'Get Care Settings',
];

// The content package gives the pages of pregnancy and delivery only to support.
const maternalGrant = [
  'app:hoja.clinica.controlPrenatal', 'app:hoja.clinica.controlPrenatal.editar', 'app:hoja.clinica.partoPuerperio',
  'app:hoja.clinica.partoPuerperio.editar', 'app:hoja.clinica.atencionPostnatal',
  // Without it the children linked to the mother cannot be read (docs/contracts/hospital-access-profiles.md of the content).
  'View Metadata Via Mapping',
];
// The same happens with these programmes.
const programmesGrant = ['psicologia', 'terapiaFisica', 'tamizajes', 'prevencionCancer', 'planificacionFamiliar', 'odontologia']
  .flatMap(page => [`app:hoja.clinica.${page}`, `app:hoja.clinica.${page}.editar`])
  // An odontogram is signed with the role that the server maps: without this permission it cannot be read.
  .concat('View Metadata Via Mapping');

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
    lectura: ['SIHSALUS Login', 'Provider', 'SIHSALUS Consulta Externa', 'Application: Uses Patient Summary'],
    imagenes: ['SIHSALUS Login', 'Provider'],
    obstetricia: ['SIHSALUS Login', 'Provider', 'SIHSALUS Consulta Externa'],
    programas: ['SIHSALUS Login', 'Provider', 'SIHSALUS Consulta Externa'],
  }, { imagenes: imagingServiceGrant, obstetricia: maternalGrant, programas: programmesGrant });
  // Who signs a report needs the registration number: without it the name is left to be written by hand.
  await json(api, `provider/${users.imagenes.provider}/attribute`, { attributeType: registrationAttribute, value: 'CMP 12345' });
  await json(api, `provider/${users.laboratorio.provider}/attribute`, { attributeType: registrationAttribute, value: 'CTMP 5678' });
  const visitType = (await json(api, 'visittype?v=default')).results[0].uuid;
  const startVisit = async (givenName: string, birthdate: string, visitStart: string) => {
    const uuid = await createPatient(api, location, { gender: 'F', birthdate }, { givenName, familyName: 'Servicios', familyName2: 'Sintetica' });
    const visit = await json(api, 'visit', { patient: uuid, visitType, location, startDatetime: visitStart });
    return { uuid, visit: visit.uuid as string };
  };
  const patients = {
    orders: await startVisit('Ordenes', '1984-03-02', hoursAgo(5 * 24)),
    allergies: await startVisit('Alergias', '1990-07-15', hoursAgo(3)),
    vitals: await startVisit('Signos', '1979-11-20', hoursAgo(6)),
    child: await startVisit('Menor', new Date(Date.now() - 730 * 86_400_000).toISOString().slice(0, 10), hoursAgo(6)),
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
  const otherTest = tests.find(({ uuid, display }) => uuid !== oldTest.uuid && !/glucosa/i.test(display));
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

  // And two medications that the patient is taking.
  const units = await json(api, 'orderentryconfig');
  const unit = (kind: string, name: RegExp) => {
    const found = units[kind].find(({ display }: { display: string }) => name.test(display)) ?? units[kind][0];
    expect(found, `${kind} ${name}`).toBeTruthy();
    return found.uuid as string;
  };
  const prescribe = async (drugUuid: string, dose: number) => {
    const drug = await json(api, `drug/${drugUuid}?v=custom:(uuid,display,concept:(uuid))`);
    const { uuid, orderNumber } = await json(api, 'order', {
      type: 'drugorder', action: 'NEW', patient: patients.orders.uuid, encounter: oldEncounter.uuid, orderer: doctor, careSetting: outpatientCare,
      drug: drug.uuid, concept: drug.concept.uuid, dose, doseUnits: unit('drugDosingUnits', /tableta|c[aá]psula|miligramo|^mg$/i),
      route: unit('drugRoutes', /oral/i), frequency: threeTimesADay, asNeeded: false, numRefills: 0, quantity: 21,
      quantityUnits: unit('drugDispensingUnits', /tableta|c[aá]psula|unidad/i), duration: 7, durationUnits: unit('durationUnits', /d[ií]a/i),
      dosingType: 'org.openmrs.SimpleDosingInstructions', dosingInstructions: 'Con agua', orderReasonNonCoded: diagnosis,
      dateActivated: hoursAgo(2 * 24),
    });
    return { uuid, orderNumber, drug: drug.display };
  };
  const amoxicillin = await prescribe(medications.amoxicillin, 1);
  const paracetamol = await prescribe(medications.paracetamol, 1);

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
    tests: tests.length, oldTest, otherTest, exam, oldEncounter: oldEncounter.uuid, exams: exams.length,
    oldOrder: { uuid: oldOrder.uuid, orderNumber: oldOrder.orderNumber, dateActivated: oldOrder.dateActivated },
    imagingOrder: { uuid: imagingOrder.uuid, orderNumber: imagingOrder.orderNumber }, amoxicillin, paracetamol,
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

async function openOrders(page: Page, patient: string) {
  await page.goto(`${spa}/patient/${patient}/chart/Orders`);
  await page.getByRole('searchbox', { name: 'Buscar órdenes' }).waitFor({ timeout: 90_000 });
  await settle(page);
}

async function openBasket(page: Page, patient: string) {
  await openOrders(page, patient);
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
    const glucose = page.getByRole('listitem').filter({ hasText: /glucosa/i }).first();
    await glucose.waitFor();
    report.labResults = (await page.getByRole('listitem').filter({ hasText: /glucosa/i }).allInnerTexts()).map(clean).slice(0, 8);
    await shot(page, 'orders-lab-search');
    await glucose.getByRole('button', { name: 'Agregar a la canasta' }).click();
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

    const row = rowWith(page, imaging?.orderNumber);
    await row.waitFor();
    report.row = clean(await row.innerText());
    expect.soft(report.row, 'the list has the new order without opening it again').toContain('Urgente');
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
    const { oldTest, oldOrder } = readEvidence('prepared');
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
      // The buttons arrive after the data: a block with two order numbers is the one of the whole patient.
      return order.locator('xpath=ancestor::div[descendant::button and count(descendant::*[normalize-space(text())="Número de orden:"])=1][1]');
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

    // This list is of one day. The order is of another one.
    await page.getByRole('tab', { name: 'Completadas' }).click();
    await typeDate(page, panel, daysAgo(5));
    await patientRow.waitFor();
    report.completedRow = clean(await patientRow.innerText());
    await (await detailsOf()).waitFor();
    await page.waitForTimeout(2500);
    report.completed = clean(await panel.innerText()).slice(0, 2500);
    await checkLayout(page, 'laboratory-completed', 'body');
    await patientRow.getByRole('button', { name: 'Acciones' }).click();
    await page.getByText('Imprimir resultados', { exact: true }).filter({ visible: true }).click();
    const print = dialog(page).getByRole('button', { name: 'Imprimir', exact: true });
    await print.waitFor();
    await page.waitForTimeout(2500);
    report.preview = clean((await dialog(page).allInnerTexts()).join(' ')).slice(0, 2500);
    await checkLayout(page, 'laboratory-print', 'body');
    await print.click();
    report.printed = await readPrinted(page);
    for (const text of [oldOrder.orderNumber, 'Perfil medico', 'Perfil laboratorio', 'CTMP 5678']) {
      expect.soft(report.printed, `the report has ${text}`).toContain(text);
    }
  });
});

// ---------- Imaging service ----------
test('the imaging service performs an X-ray and reports it', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'imagenes', 'imaging-service', async ({ page, admin, report }) => {
    const { exam, imagingOrder, oldEncounter } = readEvidence('prepared');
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
    await dialog(page).getByText('Fractura de platillo tibial externo').waitFor();
    await checkLayout(page, 'imaging-report', 'body');
    await dialog(page).getByRole('button', { name: 'Imprimir', exact: true }).click();
    report.printed = await readPrinted(page);
    expect.soft(report.printed, 'the author signs the report').toContain('Perfil imagenes');
    expect.soft(report.printed, 'with the registration number').toContain('CMP 12345');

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
    const { imagingOrder, oldOrder } = readEvidence('prepared');
    await page.goto(`${spa}/patient/${patient}/chart/Orders`);
    const row = rowWith(page, oldOrder.orderNumber);
    await row.waitFor({ timeout: 90_000 });
    report.row = clean(await row.innerText());
    expect.soft(report.row).toMatch(/Completad/);
    await row.getByRole('button').first().click();
    await page.waitForTimeout(4000);
    report.expanded = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    await shot(page, 'orders-result', true);
    await row.getByRole('button').first().click();

    const imagingRow = rowWith(page, imagingOrder.orderNumber);
    report.imagingRow = clean(await imagingRow.innerText());
    expect.soft(report.imagingRow).toMatch(/Completad/);
    await imagingRow.getByRole('button').first().click();
    await page.getByText('Fractura de platillo tibial externo').first().waitFor();
    report.imagingReport = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    expect.soft(report.imagingReport, 'the findings too').toContain('Trazo de fractura');
    await checkLayout(page, 'orders-imaging-report');
  });
});

test('the doctor changes what was ordered', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'medico', 'orders-changes', async ({ page, admin, report }) => {
    const { uuid: patient } = readPatients().orders;
    const { amoxicillin, oldEncounter, oldOrder, otherTest, paracetamol } = readEvidence('prepared');
    const testToCancel = await json(admin, 'order', {
      type: 'testorder', orderType: testOrderType, patient, concept: otherTest.uuid, encounter: oldEncounter, careSetting: outpatientCare,
      orderer: readState().users.medico.provider, urgency: 'ROUTINE', dateActivated: hoursAgo(1),
    });
    const readOrder = (uuid: string, fields = '') =>
      json(admin, `order/${uuid}?v=custom:(uuid,orderNumber,action,dateStopped,fulfillerStatus,fulfillerComment,previousOrder:(uuid)${fields})`);
    const chooseFromMenu = async (orderNumber: string, option: string) => {
      await rowWith(page, orderNumber).getByRole('button', { name: /^Más opciones/ }).click();
      await page.getByRole('menuitem', { name: option }).click();
    };
    const sign = async (message: RegExp) => {
      await page.getByRole('button', { name: 'Firmar y cerrar' }).click();
      await page.locator(notifications).filter({ hasText: message }).first().waitFor();
      await settle(page);
    };
    const basket = page.getByRole('heading', { name: /^Órdenes de medicamentos \(/ }).locator('xpath=ancestor::div[contains(@class, "cds--tile")][1]');

    await openOrders(page, patient);
    report.rows = (await page.getByRole('row').allInnerTexts()).map(clean);
    await rowWith(page, amoxicillin.orderNumber).getByRole('button', { name: /^Más opciones/ }).click();
    report.medicationMenu = (await page.getByRole('menuitem').filter({ visible: true }).allInnerTexts()).map(clean);
    await shot(page, 'orders-medication-menu');
    await page.keyboard.press('Escape');

    // Another dose.
    await chooseFromMenu(amoxicillin.orderNumber, 'Modificar orden');
    await basket.getByRole('listitem').first().click();
    await page.locator('#doseSelection').waitFor();
    await settle(page);
    report.medicationForm = await page.locator('#drugOrderForm input').evaluateAll(inputs =>
      Object.fromEntries((inputs as HTMLInputElement[]).filter(({ id }) => id).map(({ id, value }) => [id, value])));
    await checkLayout(page, 'orders-medication-form', 'body');
    await page.locator('#doseSelection').fill('2');
    await page.getByRole('button', { name: 'Guardar prescripción' }).click();
    await page.getByRole('heading', { name: /^Órdenes de medicamentos \(1\)/ }).waitFor();
    report.basket = clean(await basket.innerText());
    await sign(/Orden actualizada|Cambios en las órdenes guardados/);
    const active = (await json(admin, `order?patient=${patient}&careSetting=${outpatientCare}&limit=50` +
      '&v=custom:(uuid,orderNumber,action,previousOrder:(uuid))')).results;
    const revision = active.find((order: any) => order.previousOrder?.uuid === amoxicillin.uuid);
    expect(revision, 'the server has the new prescription').toBeTruthy();
    report.revision = await readOrder(revision.uuid, ',dose');
    report.replaced = await readOrder(amoxicillin.uuid);
    expect.soft((report.revision as any).dose).toBe(2);
    expect.soft((report.replaced as any).dateStopped, 'the previous prescription stops').toBeTruthy();
    await expect.soft(rowWith(page, amoxicillin.orderNumber)).toContainText('Reemplazada');
    await expect.soft(rowWith(page, revision.orderNumber)).toContainText('Pendiente');

    // It is not taken any more.
    await chooseFromMenu(paracetamol.orderNumber, 'Descontinuar');
    await page.getByRole('heading', { name: /^Órdenes de medicamentos \(1\)/ }).waitFor();
    report.basketToDiscontinue = clean(await basket.innerText());
    await shot(page, 'orders-medication-discontinue');
    await sign(/Orden descontinuada|Cambios en las órdenes guardados/);
    report.discontinued = await readOrder(paracetamol.uuid);
    expect.soft((report.discontinued as any).dateStopped, 'the medication stops').toBeTruthy();
    await expect.soft(rowWith(page, paracetamol.orderNumber)).toContainText('Descontinuada');

    // An exam that cannot be done.
    await chooseFromMenu(testToCancel.orderNumber, 'Cancelar orden');
    const cancel = page.getByRole('button', { name: 'Cancelar orden', exact: true });
    await cancel.click();
    await page.getByText('El motivo de cancelación es obligatorio').waitFor();
    await checkLayout(page, 'orders-cancel', 'body');
    await page.getByRole('button', { name: 'No hay reactivo', exact: true }).click();
    await cancel.click();
    await page.locator(notifications).filter({ hasText: 'Orden cancelada' }).first().waitFor();
    report.cancelled = await readOrder(testToCancel.uuid);
    expect.soft(report.cancelled).toMatchObject({ fulfillerStatus: 'DECLINED', fulfillerComment: 'No hay reactivo' });
    const cancelledRow = rowWith(page, testToCancel.orderNumber);
    await expect.soft(cancelledRow).toContainText('Cancelada');
    await cancelledRow.getByRole('button').first().click();
    await expect.soft(page.getByText('Motivo de cancelación').filter({ visible: true }).first()).toBeVisible();
    await expect.soft(page.getByText('No hay reactivo').filter({ visible: true }).first()).toBeVisible();
    await checkLayout(page, 'orders-details');

    // Finding an order, and the list on paper.
    const count = page.getByText(/^(\d+ de )?\d+ órdenes$/).filter({ visible: true }).first();
    report.total = clean(await count.innerText());
    await page.getByRole('searchbox', { name: 'Buscar órdenes' }).fill('amoxi pendiente');
    await expect.soft(count).toHaveText(/^1 de /);
    await expect.soft(rowWith(page, revision.orderNumber)).toBeVisible();
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();
    await expect.soft(count).toHaveText(report.total as string);
    report.filters = await page.locator('main select').evaluateAll(lists => (lists as HTMLSelectElement[]).map(list =>
      ({ name: list.labels?.[0]?.innerText, options: [...list.options].map(option => option.text) })));
    await page.getByRole('combobox', { name: 'Estado' }).selectOption({ label: 'Descontinuada' });
    await expect.soft(count).toHaveText(/^1 de /);
    await checkLayout(page, 'orders-filtered');
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();
    await page.getByRole('button', { name: 'Imprimir', exact: true }).click();
    report.printed = await readPrinted(page);
    for (const text of [amoxicillin.orderNumber, paracetamol.orderNumber, 'Reemplazada', 'Descontinuada', 'Cancelada']) {
      expect.soft(report.printed, `the list on paper has ${text}`).toContain(text);
    }
    expect.soft(report.printed, 'the internal mark of the priority is not printed').not.toContain('||');
    await typeDate(page, page.locator('main'), daysAgo(1), 0);
    await typeDate(page, page.locator('main'), daysAgo(0), 1);
    await expect.soft(count).toHaveText(/^\d+ de /);
    await expect.soft(rowWith(page, revision.orderNumber)).toBeVisible();
    await expect.soft(rowWith(page, oldOrder.orderNumber), 'an order of three days ago').toHaveCount(0);
    await shot(page, 'orders-dates');

    await page.goto(`${spa}/patient/${patient}/chart/Medications`);
    const medicationsPage = page.locator('main').first();
    await medicationsPage.getByText(/amoxicilina/i).first().waitFor({ timeout: 90_000 });
    await settle(page);
    report.activeMedications = clean(await medicationsPage.innerText()).slice(0, 2500);
    await shot(page, 'orders-active-medications', true);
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

// ---------- Family record ----------

const consentAttribute = '49ff9334';
const relationshipsOf = async (admin: APIRequestContext, person: string) =>
  (await json(admin, `relationship?person=${person}&v=custom:(uuid,startDate,endDate,relationshipType:(aIsToB,bIsToA),` +
    'personA:(uuid,display,birthdate,birthdateEstimated,attributes:(attributeType:(uuid,display),value)),personB:(uuid,display))')).results;

async function openFamily(page: Page, patient: string, tab = 'Familia') {
  await page.goto(`${spa}/patient/${patient}/chart/relationships`);
  await page.getByRole('tab', { name: tab, exact: true }).click({ timeout: 90_000 });
  await settle(page);
}
/** Chooses what the relative is to the patient, and tells what could be chosen. */
async function chooseRelationship(page: Page, name: string) {
  const options = openForm(page).getByRole('combobox', { name: 'Relación con el paciente' });
  const offered = (await options.locator('option').allInnerTexts()).map(clean);
  await options.selectOption({ label: name });
  return offered;
}
async function writeNewPerson(page: Page, givenName: string, familyName: string, sex: string) {
  const form = openForm(page);
  await form.getByText('Alguien nuevo', { exact: true }).click();
  await form.getByRole('textbox', { name: 'Primer nombre' }).fill(givenName);
  await form.getByRole('textbox', { name: 'Primer apellido' }).fill(familyName);
  await form.getByText(sex, { exact: true }).click();
}
const saveForm = (page: Page) => openForm(page).locator('button[type=submit]').click();
const relativesPage = (page: Page) => page.getByRole('tabpanel').filter({ visible: true });

test('the family of a child is recorded, corrected and removed', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'family', async ({ admin, page, report }) => {
    const { uuid: child } = readPatients().child;
    await openFamily(page, child);
    report.empty = clean(await relativesPage(page).innerText());
    expect.soft(report.empty).toContain('Este paciente no tiene familiares registrados.');

    // A mother with one surname, born on a day that can also be read as a month.
    await page.getByRole('button', { name: 'Agregar familiar' }).click();
    report.offered = await chooseRelationship(page, 'Madre');
    await writeNewPerson(page, 'Rufina', 'Apaza', 'Femenino');
    await typeDate(page, openForm(page), ['05', '03', '1990']);
    await checkLayout(page, 'family-form', 'body');
    await saveForm(page);
    await readDone(page, 'Relación guardada');
    const [mother] = await relationshipsOf(admin, child);
    report.mother = mother;
    expect.soft(mother.personA.birthdate, 'the day is the first number').toMatch(/^1990-03-05/);
    expect.soft(mother.personA.birthdateEstimated).toBe(false);
    expect.soft(mother.personB.uuid, 'the mother is the first side of the relationship').toBe(child);
    expect.soft(mother.startDate, 'nobody wrote since when').toBeNull();

    // A brother whose age is only known in months.
    await page.getByRole('button', { name: 'Agregar familiar' }).click();
    await chooseRelationship(page, 'Hermano');
    await writeNewPerson(page, 'Eloy', 'Apaza', 'Masculino');
    await openForm(page).getByText('No, solo la edad aproximada', { exact: true }).click();
    await openForm(page).getByRole('textbox', { name: 'Meses' }).fill('8');
    await saveForm(page);
    await expect.poll(async () => (await relationshipsOf(admin, child)).length, { timeout: 60_000 }).toBe(2);
    const brother = (await relationshipsOf(admin, child)).find(({ personA }: any) => personA.display.includes('Eloy'));
    report.brother = brother;
    const months = (Date.now() - Date.parse(brother.personA.birthdate)) / 86_400_000 / 30.44;
    expect.soft(Math.round(months), 'a baby of eight months').toBe(8);
    expect.soft(brother.personA.birthdateEstimated).toBe(true);
    await settle(page);
    report.listed = (await relativesPage(page).locator('tbody tr').allInnerTexts()).map(clean);
    expect.soft((report.listed as string[]).join(' '), 'the mother comes first').toMatch(/Rufina.*Madre.*Eloy.*Hermano/);
    await checkLayout(page, 'family');

    // The mother is still the mother when somebody corrects the dates.
    const edit = () => page.getByRole('button', { name: /^Editar: Rufina/ }).click();
    await edit();
    const chosen = openForm(page).getByRole('combobox', { name: 'Relación con el paciente' });
    await chosen.waitFor();
    report.chosen = clean(await chosen.locator('option:checked').innerText());
    expect.soft(report.chosen).toMatch(/^Madre/);
    await typeDate(page, openForm(page), ['06', '02', '2026'], 0);
    await typeDate(page, openForm(page), ['07', '11', '2026'], 1);
    await saveForm(page);
    await expect.poll(async () => (await relationshipsOf(admin, child)).find(({ uuid }: any) => uuid === mother.uuid)?.endDate, { timeout: 60_000 })
      .toMatch(/^2026-11-07/);
    await settle(page);
    await edit();
    await chosen.waitFor();
    for (const part of ['day', 'month', 'year']) {
      await openForm(page).locator(`[role=spinbutton][data-type=${part}]`).nth(1).click();
      for (let key = 0; key < 4; key++) await page.keyboard.press('Backspace');
    }
    await saveForm(page);
    await expect.poll(async () => (await relationshipsOf(admin, child)).find(({ uuid }: any) => uuid === mother.uuid)?.endDate, { timeout: 60_000 })
      .toBeNull();
    const [corrected] = (await relationshipsOf(admin, child)).filter(({ uuid }: any) => uuid === mother.uuid);
    report.corrected = corrected;
    expect.soft(corrected.startDate).toMatch(/^2026-02-06/);
    expect.soft(corrected.personB.uuid, 'nobody changed sides').toBe(child);

    await settle(page);
    await page.getByRole('button', { name: /^Eliminar: Eloy/ }).click();
    report.removal = clean(await dialog(page).innerText());
    await shot(page, 'family-removal');
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
    await readDone(page, 'Relación quitada');
    expect.soft(await relationshipsOf(admin, child)).toHaveLength(1);
  });
});

test('a sexual contact is recorded only with consent', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'contact', async ({ admin, page, report }) => {
    const { uuid: patient } = readPatients().vitals;
    await openFamily(page, patient, 'Contactos sexuales');
    await page.getByRole('button', { name: 'Agregar contacto' }).click();
    await openForm(page).getByRole('combobox', { name: 'Relación con el paciente' }).waitFor();
    report.form = clean(await openForm(page).innerText());
    report.offered = await chooseRelationship(page, 'Pareja');
    await writeNewPerson(page, 'Fermin', 'Quispe', 'Masculino');
    // The first two dates are since when and until when.
    await typeDate(page, openForm(page), ['04', '09', '1988'], 2);
    await saveForm(page);
    await openForm(page).getByText('Sin este consentimiento no se puede registrar el contacto').waitFor();
    expect.soft(await relationshipsOf(admin, patient), 'nothing is saved without it').toEqual([]);
    await openForm(page).locator('label').filter({ hasText: 'La persona autoriza' }).click();
    await checkLayout(page, 'contact-form', 'body');
    await saveForm(page);
    await expect.poll(async () => (await relationshipsOf(admin, patient)).length, { timeout: 60_000 }).toBe(1);
    const [contact] = await relationshipsOf(admin, patient);
    report.contact = contact;
    expect.soft(contact.personA.birthdate).toMatch(/^1988-09-04/);
    expect.soft(contact.personA.attributes.map(({ attributeType }: any) => attributeType.uuid.slice(0, 8)), 'the consent is kept').toContain(consentAttribute);
    await settle(page);
    report.listed = (await relativesPage(page).locator('tbody tr').allInnerTexts()).map(clean);
    expect.soft((report.listed as string[]).join(' ')).toMatch(/Fermin.*Pareja.*Autorizado/);
    await checkLayout(page, 'contacts');
  });
});

test('whoever only reads the clinical record does not change the family', async ({ browser }) => {
  test.setTimeout(240_000);
  await asStaff(browser, 'lectura', 'family-reader', async ({ page, report }) => {
    await openFamily(page, readPatients().child.uuid);
    await relativesPage(page).getByText('Rufina').first().waitFor();
    report.listed = clean(await relativesPage(page).innerText());
    for (const name of [/^Agregar/, /^Editar: /, /^Eliminar: /]) {
      expect.soft(await relativesPage(page).getByRole('button', { name }).count(), String(name)).toBe(0);
    }
    await shot(page, 'family-reader', true);
  });
});

// ---------- Consultation with another service ----------

test('a doctor asks for a consultation on the day that was written', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'medico', 'interconsultation', async ({ admin, page, report }) => {
    const { uuid: patient } = readPatients().allergies;
    await page.goto(`${spa}/patient/${patient}/chart/interconsultas`);
    await page.locator('main').getByRole('button', { name: /interconsult/i }).filter({ visible: true }).last().click({ timeout: 90_000 });
    const form = openForm(page);
    await form.getByText('Especialista externo o remoto', { exact: true }).click();
    await form.getByRole('textbox', { name: /Especialidad o profesional destino/ }).fill('Cardiologia remota');
    await form.getByRole('textbox', { name: /^Motivo/ }).fill('Soplo por estudiar, dato inventado');
    await form.getByText('Programada', { exact: true }).click();
    // The fifth of March or of April: both numbers can be a day and a month.
    const today = new Date();
    const wanted = `${today.getFullYear() + 1}-${today.getMonth() === 3 ? '04' : '03'}-05`;
    const [year, month, day] = wanted.split('-') as [string, string, string];
    await typeDate(page, form, [day, month, year]);
    await checkLayout(page, 'interconsultation', 'body');
    await form.locator('button[type=submit]').click();
    report.done = await readDone(page, 'Interconsulta solicitada');
    const { results } = await json(admin, `order?patient=${patient}&v=custom:(uuid,urgency,scheduledDate,display)`);
    report.orders = results;
    expect(results.find(({ urgency }: any) => urgency === 'ON_SCHEDULED_DATE')?.scheduledDate).toContain(wanted);
    await settle(page);
    report.listed = clean(await page.locator('main').innerText()).slice(0, 1500);
    await shot(page, 'interconsultation-listed', true);
  });
});

// ---------- Pharmacy ----------

const companionAttribute = '710da0b9-e15f-47f0-827a-e97f1937c81d';

test('the pharmacy starts the visit of a child with the adult who comes with them', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'farmacia', 'pharmacy-child', async ({ admin, page, report }) => {
    const { location } = readState();
    const birthdate = new Date(Date.now() - 3 * 365 * 86_400_000).toISOString().slice(0, 10);
    const child = await createPatient(admin, location, { birthdate, gender: 'M' }, { familyName: 'Recetas', familyName2: 'Sintetico', givenName: 'Nicanor' });
    const adult = await json(admin, 'person', {
      birthdate: '1990-05-14', gender: 'F', names: [{ familyName: 'Recetas', familyName2: 'Sintetica', givenName: 'Eufrasia', preferred: true }],
    });
    await page.goto(`${spa}/dispensing`);
    await page.getByRole('button', { name: 'Registrar receta manualmente' }).click({ timeout: 90_000 });
    await page.getByRole('searchbox', { name: /Buscar paciente por nombre/ }).filter({ visible: true }).last().fill('Nicanor Recetas');
    const result = page.getByRole('banner').filter({ hasText: 'Nicanor Recetas' }).filter({ visible: true }).last();
    await result.waitFor({ timeout: 60_000 });
    await settle(page);
    await result.getByRole('button', { name: 'Iniciar consulta' }).click();
    await page.getByText('Iniciar una consulta', { exact: true }).filter({ visible: true }).first().waitFor();
    await settle(page);
    report.visitForm = clean(await page.locator('form').filter({ visible: true }).last().innerText());
    await shot(page, 'pharmacy-visit', true);
    const existing = page.getByRole('button', { name: 'Seleccionar persona existente' }).filter({ visible: true }).last();
    if (!(await existing.waitFor({ timeout: 20_000 }).then(() => true, () => false))) {
      // The form was once empty between its header and its buttons: this tells what hides it.
      report.hidden = await page.locator('form[data-openmrs-role="Start Visit Form"]').evaluateAll(forms => forms.map(form => {
        const chain: string[] = [];
        for (let element: Element | null = form.querySelector('fieldset section') ?? form.querySelector('fieldset'); element && element !== document.body; element = element.parentElement) {
          const { containerType, contentVisibility, display, opacity, overflow, visibility } = getComputedStyle(element);
          const { height, width, x, y } = element.getBoundingClientRect();
          chain.push(`${element.tagName}.${element.className} ${[x, y, width, height].map(Math.round)} ${[display, visibility, opacity, overflow, containerType, contentVisibility].join(' ')}`);
        }
        return { chain, sections: form.querySelectorAll('section').length, text: form.textContent?.slice(0, 600) };
      }));
      await page.addStyleTag({ content: 'form[data-openmrs-role="Start Visit Form"] * { container-type: normal !important; }' });
      report.shownWithoutContainers = await existing.waitFor({ timeout: 10_000 }).then(() => true, () => false);
      await shot(page, 'pharmacy-visit-without-containers', true);
    }

    await page.getByRole('button', { name: 'Seleccionar persona existente' }).filter({ visible: true }).last().click();
    await page.getByRole('searchbox', { name: 'Buscar persona' }).filter({ visible: true }).last().fill('Eufrasia');
    await page.getByText('Eufrasia Recetas').filter({ visible: true }).first().waitFor();
    await checkLayout(page, 'pharmacy-companion', 'body');
    await page.getByRole('button', { name: 'Seleccionar', exact: true }).filter({ visible: true }).last().click();
    await page.getByText('Acompañante de esta consulta').filter({ visible: true }).first().waitFor();
    await settle(page);
    await shot(page, 'pharmacy-companion-chosen', true);
    // The search of people is another form that is still there, after the one of the visit.
    await page.getByRole('combobox', { name: 'Seleccione una UPSS' }).filter({ visible: true }).last().click();
    await page.getByRole('option').filter({ hasText: 'CONSULTA EXTERNA' }).first().click();
    await page.getByRole('combobox', { name: /^Tipo de atención/ }).filter({ visible: true }).last().click();
    await page.getByRole('option').filter({ visible: true }).first().click();
    await page.locator('button[type=submit]').filter({ hasText: 'Iniciar consulta', visible: true }).last().click();
    await expect.poll(async () => {
      const { results } = await json(admin, `visit?patient=${child}&includeInactive=false&v=custom:(attributes:(attributeType:(uuid),value))`);
      return results[0]?.attributes.find(({ attributeType }: any) => attributeType.uuid === companionAttribute)?.value;
    }, { timeout: 60_000 }).toBe(adult.uuid);
    await settle(page);
    report.messages = await messages(page);
    await shot(page, 'pharmacy-visit-started', true);
  });
});

// ---------- Pregnancy and delivery ----------

const maternalTypes = {
  hospital: '8993b43c-7878-4e80-9257-1da45e84a904', postnatal: '1bba4502-5493-4c41-8e29-71b81e137690', prenatal: '58a87b85-cb6c-4a4c-bc5f-0a2d1e0ff8ba',
};
const motherProgram = '3cb4ffd6-1b67-4c52-8398-4bf9844a415e';
const maternal = {
  delivery: '43bdd458-565e-4093-90ce-c3fbfbee1bfe', deliveryGroup: '84ef48b8-88f1-5f55-9573-183b60b2d752',
  diastolic: '5086AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', gestationalAge: '1e35f0dd-3bbb-4b45-96fd-2fc590c1b385',
  lastPeriod: '57634c13-00a8-4764-93ec-dab90b6d20ce', lastPeriodGroup: '7fd7a31f-9c62-5b69-bc1b-643c6c8bd3af',
  nextAppointment: 'efc8d765-bcf8-490c-9483-04dc803fdce6', postpartumCheck: '2e6e4656-56c5-5718-83a1-0643e1a367d6',
  postpartumTime: 'b1c5577c-8cd9-4994-aa4c-da7eb1ed8adf', prenatalGroup: '09db4323-02b1-53b3-9198-a836a640dbda',
  proteinuria: 'dd87f34a-e5cd-45f6-9b98-2e18b2bc3b7d', pulse: '5087AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
  systolic: '5085AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', uterineHeight: '4bcdcee3-54c2-4368-a5cf-733e9c25fe50',
  vitals: '1114AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', weight: '5089AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
};
const inLima = { timezoneId: 'America/Lima' };
/** A day of the calendar of Lima, which at night is behind the one of the server. */
const dayBefore = (days: number) => new Date(Date.now() - (days * 24 + 5) * 3_600_000).toISOString().slice(0, 10);
/** An instant of some days ago at an hour of Lima, as the server writes it. */
const limaTime = (days: number, time: string) => new Date(`${dayBefore(days)}T${time}:00-05:00`).toISOString().replace('Z', '+0000');

/** A woman with an open visit that began before everything that is recorded, in the programme of pregnancy. */
async function admitWoman(admin: APIRequestContext, givenName: string) {
  const { location, users } = readState();
  const uuid = await createPatient(admin, location, { gender: 'F', birthdate: '1998-04-11' }, { givenName, familyName: 'Materna', familyName2: 'Sintetica' });
  const visitType = (await json(admin, 'visittype?v=default')).results[0].uuid;
  const visit = await json(admin, 'visit', { patient: uuid, visitType, location, startDatetime: hoursAgo(300 * 24) });
  await json(admin, 'programenrollment', { patient: uuid, program: motherProgram, dateEnrolled: hoursAgo(290 * 24), location });
  const record = async (formName: string, encounterType: string, encounterDatetime: string, obs: Entry[]) => {
    const { results } = await json(admin, `form?q=${encodeURIComponent(formName)}&v=custom:(uuid,name,published)`);
    const form = results.find(({ name, published }: any) => published && name.startsWith(formName));
    expect(form, `the form ${formName}`).toBeTruthy();
    return json(admin, 'encounter', {
      patient: uuid, visit: visit.uuid, encounterType, encounterDatetime, form: form.uuid, location, obs,
      encounterProviders: [{ provider: users.obstetricia.provider, encounterRole: unknownEncounterRole }],
    });
  };
  return { uuid, record };
}
async function openMaternal(page: Page, patient: string, tab?: string) {
  await page.goto(`${spa}/patient/${patient}/chart/maternal-care-dashboard`);
  await page.getByRole('tab', { name: 'Puerperio', exact: true }).waitFor({ timeout: 90_000 });
  if (tab) await page.getByRole('tab', { name: tab, exact: true }).click();
  await settle(page);
}
/** A table of controls: the head of each column, and the values of each row. */
async function readControls(page: Page, title: string) {
  const controls = page.getByRole('table', { name: title, exact: true });
  await controls.waitFor({ timeout: 60_000 });
  const heads = (await controls.locator('thead th').allInnerTexts()).map(clean);
  const rows: Record<string, string[]> = {};
  for (const row of await controls.locator('tbody tr').all()) {
    rows[clean(await row.locator('th').innerText())] = (await row.locator('td').allInnerTexts()).map(clean);
  }
  return { heads, rows };
}

test('the pages of a pregnant woman show all her controls', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'obstetricia', 'maternal-pregnant', async ({ admin, page, report }) => {
    const { uuid, record } = await admitWoman(admin, 'Gestante');
    const proteinuria = (await json(admin, `concept/${maternal.proteinuria}?v=custom:(answers:(uuid,display))`)).answers[0];
    await record('OBST-002', maternalTypes.prenatal, hoursAgo(160 * 24), [
      { concept: maternal.lastPeriodGroup, groupMembers: [{ concept: maternal.lastPeriod, value: dayBefore(171) }] },
    ]);
    const total = 11;
    for (let index = 0; index < total; index++) {
      const days = 155 - index * 15;
      await record('OBST-003', maternalTypes.prenatal, hoursAgo(days * 24), [{ concept: maternal.prenatalGroup, groupMembers: [
        { concept: maternal.gestationalAge, value: Math.floor((171 - days) / 7) }, { concept: maternal.weight, value: 56.5 + index },
        { concept: maternal.systolic, value: 101 + index }, { concept: maternal.diastolic, value: 61 + index },
        { concept: maternal.proteinuria, value: proteinuria.uuid }, { concept: maternal.nextAppointment, value: dayBefore(days - 15) },
        ...(index > 5 ? [{ concept: maternal.uterineHeight, value: 10 + index }] : []),
      ] }]);
    }

    await openMaternal(page, uuid);
    const summary = page.locator('dl').filter({ hasText: 'Última menstruación' });
    await summary.waitFor();
    report.summary = clean(await summary.innerText());
    await page.getByText(/vínculo madre–hijo/).first().waitFor({ timeout: 20_000 }).catch(() => undefined);
    report.children = clean(await page.getByRole('heading', { name: 'Hijos vinculados' }).locator('xpath=ancestor::*[2]').innerText());
    expect.soft(report.children).toContain('No hay un vínculo madre–hijo registrado');
    expect.soft(report.summary, 'the weeks of today').toMatch(/24 semanas y 3 días/);
    expect.soft(report.summary).toMatch(/Fecha probable de parto/);
    await checkLayout(page, 'maternal-summary');

    await openMaternal(page, uuid, 'Control prenatal');
    const controls = await readControls(page, 'Controles prenatales');
    report.controls = controls;
    expect.soft(controls.heads, 'every control has its column').toHaveLength(total + 1);
    expect.soft(controls.rows['Presión arterial (mmHg)']).toEqual(Array.from({ length: total }, (_, index) => `${101 + index}/${61 + index}`));
    expect.soft(controls.rows['Peso (kg)']?.at(-1)).toBe('66.5');
    expect.soft(controls.rows['Proteinuria']?.at(-1)).toBe(clean(proteinuria.display));
    expect.soft(controls.rows['Próxima cita']?.at(-1)).toContain(String(new Date(`${dayBefore(-10)}T12:00:00Z`).getUTCFullYear()));
    await checkLayout(page, 'maternal-prenatal');

    await openMaternal(page, uuid, 'Embarazo Actual');
    await page.getByRole('button', { name: 'Registrar otro embarazo' }).click();
    await page.waitForTimeout(6000);
    report.another = clean(await page.locator('body').innerText()).slice(-1500);
    await shot(page, 'maternal-another-pregnancy');
  }, inLima);
});

test('the pages of a puerperal woman count from the delivery, with the time that was written', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'obstetricia', 'maternal-puerperal', async ({ admin, page, report }) => {
    const { uuid, record } = await admitWoman(admin, 'Puerpera');
    await record('OBST-002', maternalTypes.prenatal, hoursAgo(250 * 24), [
      { concept: maternal.lastPeriodGroup, groupMembers: [{ concept: maternal.lastPeriod, value: dayBefore(285) }] },
    ]);
    // Eleven at night in Lima is already the next day for the server.
    await record('OBST-005', maternalTypes.prenatal, limaTime(8, '23:40'), [
      { concept: maternal.deliveryGroup, groupMembers: [{ concept: maternal.delivery, value: limaTime(8, '23:10') }] },
    ]);
    const check = (time: string, systolic: number): Entry => ({ concept: maternal.postpartumCheck, groupMembers: [
      { concept: maternal.postpartumTime, value: limaTime(8, time) }, { concept: maternal.systolic, value: systolic },
      { concept: maternal.diastolic, value: 70 }, { concept: maternal.pulse, value: 84 },
    ] });
    await record('HOSP-007', maternalTypes.hospital, limaTime(8, '23:55'), [check('23:25', 112), check('23:40', 110)]);
    await record('OBST-009', maternalTypes.postnatal, limaTime(1, '10:15'), [{ concept: maternal.vitals, groupMembers: [
      { concept: maternal.systolic, value: 114 }, { concept: maternal.diastolic, value: 72 }, { concept: maternal.weight, value: 61.2 },
    ] }]);

    await openMaternal(page, uuid, 'Puerperio');
    const immediate = await readControls(page, 'Puerperio inmediato');
    const controls = await readControls(page, 'Controles de puerperio');
    Object.assign(report, { controls, immediate });
    expect.soft(immediate.rows['Presión arterial (mmHg)']).toEqual(['112/70', '110/70']);
    expect.soft(immediate.heads[1], 'the time that was written').toMatch(/11:25|23:25/);
    expect.soft(controls.rows['Días después del parto']).toEqual(['7']);
    expect.soft(controls.rows['Presión arterial (mmHg)']).toEqual(['114/72']);
    await checkLayout(page, 'maternal-postpartum');

    await openMaternal(page, uuid, 'Parto y recién nacido');
    await page.getByRole('tab', { name: 'Partos y Abortos', exact: true }).click();
    await page.getByRole('tabpanel').filter({ visible: true }).last().locator('button.cds--table-expand__button').first().click({ timeout: 30_000 }).catch(() => undefined);
    await page.getByText(/(11|23):10/).filter({ visible: true }).first().waitFor({ timeout: 30_000 }).catch(() => undefined);
    report.delivery = clean(await page.getByRole('tabpanel').filter({ visible: true }).last().innerText()).slice(0, 2500);
    expect.soft(report.delivery, 'the time of the delivery').toMatch(/(11|23):10/);
    expect.soft(report.delivery, 'not the time of the server').not.toMatch(/\b0?4:10/);
    await shot(page, 'maternal-delivery', true);

    // The same time in the details of the visit.
    await page.goto(`${spa}/patient/${uuid}/chart/Visits`);
    await settle(page);
    report.visits = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    expect.soft(report.visits, 'how old the vital signs are').toMatch(/Estos signos vitales tienen \d+ días? de antigüedad/);
    expect.soft(report.visits, 'not the time of the server').not.toMatch(/\b0?4:10/);
    await shot(page, 'maternal-visits', true);
  }, inLima);
});

// ---------- Programmes that list what was recorded with a form ----------

/** Fills the clinical form that is open, saves it and tells what the server kept. The last date is the next appointment. */
async function recordForm(page: Page, admin: APIRequestContext) {
  const saveButton = page.getByRole('button', { name: /^Guardar/ }).last();
  await saveButton.waitFor({ timeout: 90_000 });
  await settle(page);
  const filled = await fillForm(page);
  const days = page.locator('form').filter({ visible: true }).last().locator('[role=spinbutton][data-type=day]:visible');
  const dates = await days.count();
  if (dates > 1) await typeDate(page, page.locator('form').filter({ visible: true }).last(), daysAgo(-90), dates - 1);
  const saved = page.waitForResponse(
    response => response.request().method() === 'POST' && /\/ws\/rest\/v1\/encounter(\/[\w-]+)?$/.test(new URL(response.url()).pathname),
    { timeout: 45_000 },
  ).catch(() => undefined);
  await saveButton.click();
  const response = await saved;
  const kept: Entry = { dates, filled, status: response?.status(), messages: await messages(page) };
  if (response?.ok()) {
    const { uuid } = await response.json();
    const encounter = await json(admin, `encounter/${uuid}?v=custom:(uuid,form:(name),obs:(display,value))`);
    // The page is in Spanish and the answers of the server in English: a chosen answer is compared with all its names.
    const names: string[] = [];
    for (const { value } of encounter.obs) {
      if (value?.uuid) names.push(...(await json(admin, `concept/${value.uuid}?v=custom:(names:(display))`)).names.map(({ display }: any) => display));
    }
    Object.assign(kept, { form: encounter.form?.name, names, obs: encounter.obs.map(({ display }: any) => display) });
  }
  return kept;
}
const yearOf = (days: number) => daysAgo(days)[2];

test('a cervical screening is recorded in Screenings and read in cancer prevention', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'programas', 'programmes-screening', async ({ admin, page, report }) => {
    const { uuid } = await admitWoman(admin, 'Tamizada');
    await page.goto(`${spa}/patient/${uuid}/chart/tamizajes`);
    await page.getByText('No hay tamizajes registrados').first().waitFor({ timeout: 90_000 });
    await page.getByRole('button', { name: 'Agregar', exact: true }).click();
    report.offered = (await page.getByRole('menuitem').allInnerTexts()).map(clean);
    expect.soft(report.offered).toEqual(['Cáncer de cuello uterino', 'Cáncer de mama', 'Salud mental']);
    await page.getByRole('menuitem', { name: 'Cáncer de cuello uterino' }).click();
    const kept = await recordForm(page, admin);
    report.kept = kept;
    expect(kept.status, 'the screening is saved').toBe(201);
    expect.soft(kept.form).toBe('CANCER-001-TAMIZAJE CERVICAL');
    const row = page.getByRole('row').filter({ hasText: 'Cáncer de cuello uterino' }).first();
    await row.waitFor({ timeout: 60_000 });
    report.row = clean(await row.innerText());
    await row.getByRole('button').first().click();
    await page.waitForTimeout(3000);
    report.answers = clean(await page.locator('main').first().innerText()).slice(0, 2000);
    await checkLayout(page, 'programmes-screenings');

    await page.goto(`${spa}/patient/${uuid}/chart/cancer-prevention-dashboard`);
    const { heads, rows } = await readControls(page, 'Tamizaje de cáncer de cuello uterino');
    Object.assign(report, { heads, rows });
    expect.soft(heads).toHaveLength(2);
    expect.soft(rows['Método'], 'the method that was chosen').toBeTruthy();
    expect.soft(kept.names as string[]).toContain(rows['Método']?.[0] ?? '?');
    expect.soft(kept.names as string[]).toContain(rows['Resultado']?.[0] ?? '?');
    if (Number(kept.dates) > 1) expect.soft(rows['Próximo tamizaje']?.[0]).toContain(yearOf(-90));
    await checkLayout(page, 'programmes-cancer');
  }, inLima);
});

test('the method of family planning that was chosen is shown', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'programas', 'programmes-family-planning', async ({ admin, page, report }) => {
    const { uuid } = await admitWoman(admin, 'Planificadora');
    await page.goto(`${spa}/patient/${uuid}/chart/family-planning-dashboard`);
    await page.getByRole('button', { name: 'Registrar consejerías de planificación familiar' }).click({ timeout: 90_000 });
    const kept = await recordForm(page, admin);
    report.kept = kept;
    expect(kept.status, 'the counseling is saved').toBe(201);
    const { heads, rows } = await readControls(page, 'Consejería y método');
    Object.assign(report, { heads, rows });
    expect.soft(kept.names as string[]).toContain(rows['Método anticonceptivo']?.[0] ?? '?');
    await checkLayout(page, 'programmes-family-planning');
  }, inLima);
});

test('a psychology session is recorded, and physical therapy says that it has no form', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'programas', 'programmes-psychology', async ({ admin, page, report }) => {
    const { uuid } = await admitWoman(admin, 'Atendida');
    await page.goto(`${spa}/patient/${uuid}/chart/terapia-fisica`);
    await page.getByText('No hay un formulario para registrar esta atención').first().waitFor({ timeout: 90_000 });
    expect.soft(await page.getByRole('button', { name: 'Agregar', exact: true }).count()).toBe(0);
    await checkLayout(page, 'programmes-therapy');

    await page.goto(`${spa}/patient/${uuid}/chart/psicologia`);
    await page.getByRole('button', { name: 'Agregar', exact: true }).click({ timeout: 90_000 });
    report.offered = (await page.getByRole('menuitem').allInnerTexts()).map(clean);
    expect.soft(report.offered).toHaveLength(4);
    await page.getByRole('menuitem', { name: 'Sesión de intervención psicológica' }).click();
    const kept = await recordForm(page, admin);
    report.kept = kept;
    await shot(page, 'programmes-psychology-saved', true);
    expect(kept.status, 'the session is saved').toBe(201);
    const row = page.getByRole('row').filter({ hasText: 'Sesión de intervención psicológica' }).first();
    await row.waitFor({ timeout: 60_000 });
    report.row = clean(await row.innerText());
    await row.getByRole('button').first().click();
    await page.getByText('Prueba sintética').first().waitFor({ timeout: 30_000 });
    await checkLayout(page, 'programmes-psychology');
  }, inLima);
});

test('an odontogram is recorded, read again and corrected, and a reader sees it in the whole screen', async ({ browser }) => {
  test.setTimeout(480_000);
  const { location } = readState();
  const seen = { uuid: '' };
  const stored = async (admin: APIRequestContext) => {
    const { results } = await json(admin, `encounter?patient=${seen.uuid}&v=custom:(uuid,encounterType:(uuid),form:(name),visit:(uuid),obs:(value))`);
    return results.filter(({ form }: any) => form?.name === 'ODONT-001-ODONTOGRAMA');
  };
  const note = 'Dolor al masticar en "36" y <2 meses & sensibilidad';
  await asStaff(browser, 'programas', 'dental-record', async ({ admin, page, report }) => {
    seen.uuid = await createPatient(admin, location, { gender: 'M', birthdate: '1990-05-20' }, { givenName: 'Odontograma', familyName: 'Sintetico', familyName2: 'Prueba' });
    const visitType = (await json(admin, 'visittype?v=default')).results[0].uuid;
    await json(admin, 'visit', { patient: seen.uuid, visitType, location, startDatetime: hoursAgo(2) });
    const chart = `${spa}/patient/${seen.uuid}/chart/atencion-odontologica`;
    await page.goto(chart);
    await page.getByRole('button', { name: 'Registrar odontograma inicial' }).click({ timeout: 90_000 });
    await page.getByRole('button', { name: 'Seleccionar hallazgo...' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Lesión de caries dental' }).click();
    await page.getByRole('button', { name: 'MB', exact: true }).click();
    await page.getByRole('button', { name: 'Diente 36' }).click();
    const designs = page.getByRole('dialog', { name: /^Seleccionar diseño/ });
    await designs.getByRole('button', { name: /^Diseño/ }).first().click();
    await designs.getByRole('button', { name: 'Cerrar' }).click();
    await page.getByRole('textbox', { name: /^Observaciones/ }).fill(note);
    await shot(page, 'dental-editor', true);
    await page.getByTestId('save-edit-btn').click();
    report.saved = await readDone(page, 'Odontograma guardado');
    const [first] = await stored(admin);
    report.first = { form: first?.form?.name, inVisit: Boolean(first?.visit), sizes: first?.obs.map(({ value }: any) => String(value).length) };
    expect(report.first).toMatchObject({ form: 'ODONT-001-ODONTOGRAMA', inVisit: true });

    // It has to be there when somebody comes back.
    await page.goto(chart);
    const remarks = page.getByRole('textbox', { name: /^Observaciones/ });
    await remarks.waitFor({ timeout: 90_000 });
    report.remarks = await remarks.inputValue();
    expect.soft(report.remarks, 'what was written').toBe(note);
    await checkLayout(page, 'dental-saved');
    await page.getByTestId('edit-odontogram-btn').click();
    await page.getByRole('textbox', { name: /^Observaciones/ }).fill('Corregido');
    await page.getByTestId('save-edit-btn').click();
    await expect.poll(async () => JSON.stringify((await stored(admin)).map(({ obs }: any) => obs)), { timeout: 45_000 }).toContain('Corregido');
    const records = await stored(admin);
    report.corrected = { records: records.length, answers: records[0].obs.length };
    expect.soft(report.corrected, 'the same record, without repeated answers').toEqual({ records: 1, answers: 2 });
  }, inLima);
  await asStaff(browser, 'lectura', 'dental-reader', async ({ page, report }) => {
    await page.goto(`${spa}/patient/${seen.uuid}/chart/atencion-odontologica`);
    await page.getByRole('button', { name: 'Ver en grande' }).click({ timeout: 90_000 });
    await page.getByTestId('odontogram-close-btn').waitFor();
    report.edit = await page.getByTestId('edit-odontogram-btn').count();
    report.save = await page.getByTestId('odontogram-save-btn').count();
    expect.soft({ edit: report.edit, save: report.save }, 'a reader only reads').toEqual({ edit: 0, save: 0 });
    await shot(page, 'dental-reader');
  }, inLima);
});

test('a link to the search of patients fits in a phone', async ({ browser }) => {
  test.setTimeout(240_000);
  await asStaff(browser, 'admision', 'search-phone', async ({ page, report }) => {
    for (const device of ['phone', 'narrow'] as const) {
      await page.setViewportSize(viewports[device]);
      await page.goto(`${spa}/search?query=Sintetica`);
      const more = page.getByRole('button', { name: 'Refinar búsqueda' });
      await more.waitFor({ timeout: 90_000 });
      await settle(page);
      const width = () => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      const results = await width();
      await shot(page, `search-${device}`);
      await more.click();
      await page.getByRole('button', { name: 'Restablecer campos' }).waitFor();
      report[device] = { results, filters: await width() };
      await shot(page, `search-${device}-filters`);
      expect.soft(report[device], `${device}: nothing goes out of the screen`).toEqual({ results: 0, filters: 0 });
    }
  });
});
