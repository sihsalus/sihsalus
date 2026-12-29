import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  assignBed, asWritten, clean, createPatient, dialog, field, fillForm, hoursAgo, json, messages, openForm, readBeds, readDone, recordEncounter, settle, spa,
  staffSuite, tick, viewports, type AttendedPatient, type Entry,
} from './staff';

// A ward from the screen of its nurse: who is on it, who is expected, and what happens to them until they leave.
// Everybody and every bed is invented and the environment is destroyed afterwards.
// The tests marked @published run with the content package of the image. The others run once run.sh has loaded over that
// same database what the package still lacks.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('sala', process.env.WARD_OUTPUT!);
const patientsPath = path.join(process.env.SMOKE_STATE!, 'sala-patients.json');

interface Place { name: string; uuid: string }
const wards = {
  infectious: { name: 'Sala Infectología', uuid: '465a6dd6-3285-4306-99e3-e35fd2c94ede' },
  maternity: { name: 'Sala Maternidad', uuid: 'e9f41b37-b1e1-41a2-af67-5a7a34672bd4' },
};
const services = {
  emergency: { name: 'UPSS - EMERGENCIA', uuid: '35d2234e-129a-4c40-abb2-1ae0b2400003' },
  hospitalization: { name: 'UPSS - HOSPITALIZACIÓN', uuid: '35d2234e-129a-4c40-abb2-1ae0b2400002' },
};
const visitTypes = { emergency: 'c2a1d3e2-4b8f-4326-94d9-7f6c9a1b7c98', hospitalization: 'e4c8b6d9-7f3a-4e7b-91a2-58b9f6c2d4b5' };
const encounterTypes = {
  admission: '2af7f685-6605-4b57-b34c-0f30552597fe',
  bedAssignment: '4c9dc097-a49a-464c-839a-612cc54943dc',
  cancelledRequest: '46ee60b6-8212-4464-a592-d7371e8b3a48',
  exit: '23bcca89-6dad-4a50-bed2-0ca224a9603f',
  // The one of the clinical forms of a hospitalized patient. The published content also takes it as an admission.
  form: '8993b43c-7878-4e80-9257-1da45e84a904',
  note: '3942f612-fea0-4414-b7a6-eaf24413e145',
  request: '07d73526-c3c4-490e-9b0a-1cd884cc3822',
  transfer: 'c1c5747b-b705-4390-a9ee-27ba7c4b0794',
};
// The concepts of the branch of the content package that repairs the wards.
const dispositions = {
  admit: '9b06581f-0d10-4416-ace6-bcba4403edb0',
  cancelled: 'a2c1c749-1d7f-441b-b999-b59a57b867af',
  discharge: 'c71c1bda-d909-4b84-9218-609c69e1eb7e',
  group: 'd70c4009-872c-42f0-b1b3-e147f5b163c9',
  question: '99b78a3d-b000-446f-a9d5-5bce5a8d17de',
  requestedWard: '6ce2d166-61cd-413f-b134-cc9e3fc04765',
};
const note = '162169AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const companionAttribute = '710da0b9-e15f-47f0-827a-e97f1937c81d';
const laboratoryOrder = '52a447d3-a64a-11e3-9aeb-50e549534c5e';

// Each one goes through one thing only, so that a test that fails does not take the others with it.
const people = {
  arriving: 'Llegada', attended: 'Atendida', before: 'Anterior', child: 'Menor', derived: 'Derivada', elsewhere: 'Ajena', examined: 'Evaluada',
  expected: 'Esperada', leaving: 'Egresada', moved: 'Movida', requested: 'Solicitada', transferred: 'Trasladada', treated: 'Tratada',
};
type Person = keyof typeof people;
interface Patient extends AttendedPatient { fullName: string; name: string }
const readPatients = (): Record<Person, Patient> => JSON.parse(fs.readFileSync(patientsPath, 'utf8'));

// ---------- What was already so ----------
const record = (admin: APIRequestContext, patient: AttendedPatient, encounterType: string, place: string, obs: Entry[] = []) =>
  recordEncounter(admin, readState().users.enfermera.provider, patient, encounterType, place, obs);

/** Somebody who was already on a ward, in a bed. */
async function admit(admin: APIRequestContext, patient: Patient, ward: Place, bedNumber: string) {
  const { uuid } = await record(admin, patient, encounterTypes.admission, ward.uuid);
  await assignBed(admin, (await readBeds(admin))[bedNumber], patient.uuid, uuid);
}

/** Somebody of the emergency service who needs a place on a ward. */
const requestPlace = (admin: APIRequestContext, patient: Patient, ward: Place, reason: string) =>
  record(admin, patient, encounterTypes.request, services.emergency.uuid, [{
    concept: dispositions.group,
    groupMembers: [
      { concept: dispositions.question, value: dispositions.admit },
      { concept: dispositions.requestedWard, value: ward.uuid },
      { concept: note, value: reason },
    ],
  }]);

// ---------- What the server has ----------
/** Who is on a ward and who is expected on it. */
async function readWard(admin: APIRequestContext, ward: Place) {
  const read = async (address: string): Promise<string[]> =>
    (await json(admin, `emrapi/inpatient/${address}=${ward.uuid}&v=custom:(patient:(uuid))`)).results.map(({ patient }: any) => patient.uuid);
  return {
    admitted: await read('admission?currentInpatientLocation'),
    expected: await read('request?dispositionType=ADMIT,TRANSFER&dispositionLocation'),
  };
}

interface ServerEncounter { form?: string; place: string; type: string; values: string[]; visit: string }
/** What was recorded for a patient, the last thing at the end. */
async function readEncounters(admin: APIRequestContext, { uuid }: Patient): Promise<ServerEncounter[]> {
  const { results } = await json(admin, `encounter?patient=${uuid}&limit=50&v=custom:(encounterDatetime,encounterType:(uuid),form:(name),` +
    'location:(uuid),visit:(uuid),obs:(value,groupMembers:(value)))');
  return results.sort((one: any, other: any) => one.encounterDatetime.localeCompare(other.encounterDatetime)).map((encounter: any) => ({
    form: encounter.form?.name,
    place: encounter.location?.uuid,
    type: encounter.encounterType.uuid,
    values: encounter.obs.flatMap((obs: any) => obs.groupMembers?.length ? obs.groupMembers : [obs])
      .map(({ value }: any) => asWritten(String(value?.uuid ?? value))),
    visit: encounter.visit?.uuid,
  }));
}
const readEncountersOf = async (admin: APIRequestContext, patient: Patient, type: string) =>
  (await readEncounters(admin, patient)).filter(encounter => encounter.type === type);

// ---------- What the nurse sees ----------
async function openWard(page: Page, ward: Place = wards.infectious) {
  await page.goto(`${spa}/home/ward/${ward.uuid}`);
  await page.getByText('Camas totales').waitFor({ timeout: 90_000 });
  await settle(page);
}
const readPage = async (page: Page) => clean(await page.locator('main').innerText());
/** One of the numbers above the beds. */
const metric = async (page: Page, name: string) =>
  clean(await page.locator('main dl > div').filter({ hasText: name }).locator('dd').innerText());
const nameButton = (page: Page, { name }: Patient) => page.getByRole('button', { name: new RegExp(`^${name}`) });
const cardOf = (page: Page, patient: Patient) => page.locator('main li').filter({ has: nameButton(page, patient) }).first();
const bedOf = (page: Page, number: string) => page.locator(`[id="bed-${number}"]`);

/** Opens the panel of a patient of the ward, or one of those in the menu beside it. */
async function openPatient(page: Page, patient: Patient, panel?: string) {
  await cardOf(page, patient).getByRole('button', { name: new RegExp(`^${patient.name}`) }).click();
  await page.getByText('Paciente hospitalizado', { exact: true }).filter({ visible: true }).first().waitFor();
  await settle(page);
  if (panel) {
    await page.getByRole('button', { name: panel, exact: true }).filter({ visible: true }).last().click();
    await settle(page);
  }
}
/** The request of somebody, once those of the ward are open. */
async function openRequest(page: Page, patient: Patient) {
  await page.getByRole('button', { name: 'Revisar solicitudes' }).click();
  const card = page.getByRole('listitem').filter({ hasText: patient.name }).filter({ visible: true }).last();
  await card.waitFor();
  await settle(page);
  return card;
}
/** Looks for somebody who is not on the ward. */
async function findSomebody(page: Page, patient: Patient) {
  await page.locator('main').getByRole('button', { name: 'Ingresar paciente', exact: true }).first().click();
  await page.getByRole('searchbox', { name: /Buscar paciente por nombre/ }).filter({ visible: true }).last().fill(patient.name);
  const result = page.getByRole('banner').filter({ hasText: patient.name }).filter({ visible: true }).last();
  await result.waitFor({ timeout: 60_000 });
  await settle(page);
  return result;
}
/** Sends the form that is open. */
const send = (page: Page, name: string) => openForm(page).getByRole('button', { name, exact: true }).click();
/** Waits until the form that admits somebody is ready. */
async function waitForAdmission(page: Page, name: string) {
  await openForm(page).getByRole('button', { name, exact: true }).waitFor();
  await settle(page);
}
const readOptions = async (page: Page) =>
  (await openForm(page).locator('label.cds--radio-button__label').allInnerTexts()).map(clean);
const isClosed = (page: Page) => expect(page.locator('form').filter({ visible: true }), 'the panels are closed').toHaveCount(0);

test('prepare the ward, its beds and its patients @published', async ({ context }) => {
  test.setTimeout(600_000);
  const admin = context.request;
  // Nobody but the support staff can open a ward today. This is what a nurse would need besides their role.
  const nurse = ['SIHSALUS Login', 'Provider', 'Enfermera'];
  // EMRAPI finds the encounter types of the ward by their code, and without the last one it answers no list.
  const reading = ['app:home.hospitalizacion', 'Get Admission Locations', 'Get Beds', 'View Metadata Via Mapping'];
  const { location } = await prepareStaff(admin, { enfermera: nurse, lectora: nurse }, {
    enfermera: [
      ...reading, 'app:home.hospitalizacion.editar', 'Assign Beds', 'Edit Admission Locations', 'app:opciones.registrarAcompanante', 'Add People',
    ],
    lectora: reading,
  });

  const bedType = 'Cama de sala';
  await json(admin, 'bedtype', { description: 'Prueba sintética', displayName: 'Sala', name: bedType });
  for (const [ward, letter, count] of [[wards.infectious, 'H', 12], [wards.maternity, 'M', 3]] as const) {
    for (let column = 1; column <= count; column += 1) {
      const bedNumber = `${letter}-${String(column).padStart(2, '0')}`;
      const status = bedNumber === 'H-08' ? 'CLEANING' : 'AVAILABLE';
      await json(admin, 'bed', { bedNumber, bedType, column, locationUuid: ward.uuid, row: 1, status });
    }
  }

  const patients: Record<string, Entry> = {};
  for (const [person, givenName] of Object.entries(people)) {
    const birthdate = person === 'child' ? new Date(Date.now() - 8 * 366 * 86_400_000).toISOString().slice(0, 10) : '1971-05-20';
    const name = { familyName: 'Hospitalizada', familyName2: 'Prueba', givenName };
    const uuid = await createPatient(admin, location, { birthdate, gender: 'F' }, name);
    const isFromEmergency = ['derived', 'expected', 'requested'].includes(person);
    const visit = ['arriving', 'child'].includes(person) ? undefined : (await json(admin, 'visit', {
      location: (isFromEmergency ? services.emergency : services.hospitalization).uuid, patient: uuid, startDatetime: hoursAgo(3),
      visitType: isFromEmergency ? visitTypes.emergency : visitTypes.hospitalization,
    })).uuid;
    patients[person] = { fullName: `${givenName} Hospitalizada Prueba`, name: `${givenName} Hospitalizada`, uuid, visit };
  }
  fs.writeFileSync(patientsPath, JSON.stringify(patients));
});

test('with the published content the ward says what it could not read, and still admits @published', async ({ browser }) => {
  test.setTimeout(420_000);
  const { before } = readPatients();
  await asStaff(browser, 'enfermera', 'published', async ({ admin, page, report }) => {
    await openWard(page);
    report.empty = await readPage(page);
    expect.soft(report.empty).toContain('No se pudo leer toda la información de la sala');
    expect.soft(report.empty, 'nobody is waiting').not.toMatch(/\d+ solicitud/);
    expect.soft(report.empty, 'a bed in cleaning is not free').toMatch(/Camas libres 11 Camas totales 12/);
    expect.soft(clean(await bedOf(page, 'H-08').innerText())).toBe('H-08 Cama vacía · En limpieza');
    await checkLayout(page, 'published');

    await (await findSomebody(page, before)).getByText(before.name).first().click();
    await waitForAdmission(page, 'Ingresar a esta sala');
    report.options = await readOptions(page);
    await tick(openForm(page), 'H-01 · Vacía');
    await shot(page, 'published-admission');
    await send(page, 'Ingresar a esta sala');
    report.done = await readDone(page, `${before.fullName} ya está en ${wards.infectious.name}`);
    await expect.poll(async () => (await readBeds(admin))['H-01']).toMatchObject({ patients: [before.uuid], status: 'OCCUPIED' });
    expect(await readEncounters(admin, before)).toMatchObject([
      { place: wards.infectious.uuid, type: encounterTypes.form, visit: before.visit },
    ]);
    await expect(bedOf(page, 'H-01')).toContainText(before.name);
    await settle(page);
    report.occupied = await readPage(page);
    await shot(page, 'published-occupied', true);
  });
});

test('whoever was admitted with the previous content is registered again in their bed', async ({ browser }) => {
  test.setTimeout(420_000);
  const { before } = readPatients();
  await asStaff(browser, 'enfermera', 'registered-again', async ({ admin, page, report }) => {
    await openWard(page);
    report.page = await readPage(page);
    expect.soft(report.page, 'now the ward can be read').not.toContain('No se pudo leer');
    await expect(cardOf(page, before)).toContainText('No figura con un ingreso vigente');
    await checkLayout(page, 'not-admitted');
    await cardOf(page, before).getByRole('button', { name: 'Registrar en esta sala' }).click();
    await waitForAdmission(page, 'Ingresar a esta sala');
    await expect.soft(openForm(page).getByRole('radio', { name: 'H-01 · Cama actual' })).toBeChecked();
    await shot(page, 'registered-again-form');
    await send(page, 'Ingresar a esta sala');
    report.done = await readDone(page, `${before.fullName} ya está en ${wards.infectious.name}`);
    await expect(cardOf(page, before)).not.toContainText('No figura con un ingreso vigente');
    expect((await readWard(admin, wards.infectious)).admitted).toEqual([before.uuid]);
    expect((await readBeds(admin))['H-01']).toMatchObject({ patients: [before.uuid], status: 'OCCUPIED' });
  });
});

test('somebody who was requested from emergency is admitted to a bed', async ({ browser }) => {
  test.setTimeout(600_000);
  const { requested } = readPatients();
  await asStaff(browser, 'enfermera', 'request', async ({ admin, page, report }) => {
    await requestPlace(admin, requested, wards.infectious, 'Neumonía & fiebre. Necesita aislamiento.');
    await openWard(page);
    report.page = await readPage(page);
    expect.soft(report.page).toMatch(/\b1 solicitud de ingreso\b/);
    await checkLayout(page, 'ward-with-request');
    const card = await openRequest(page, requested);
    report.request = clean(await card.innerText());
    for (const fact of [`Viene de ${services.emergency.name}`, 'Pedido por Perfil enfermera', 'Nota Neumonía & fiebre. Necesita aislamiento.']) {
      expect.soft(report.request).toContain(fact);
    }
    await checkLayout(page, 'requests', 'body');

    await card.getByRole('button', { name: 'Ingresar paciente' }).click();
    await waitForAdmission(page, 'Ingresar a esta sala');
    report.options = await readOptions(page);
    expect.soft(report.options).toHaveLength(13);
    expect.soft(report.options).toContain('H-08 · Vacía · En limpieza');
    // Nothing is saved until somebody says where they will be.
    await send(page, 'Ingresar a esta sala');
    await openForm(page).getByText('Elija una cama o indique que aún no tiene').waitFor();
    await tick(openForm(page), 'H-02 · Vacía');
    await checkLayout(page, 'admission', 'body');
    await send(page, 'Ingresar a esta sala');
    report.done = await readDone(page, `${requested.fullName} ya está en ${wards.infectious.name}`);
    await isClosed(page);
    await expect(bedOf(page, 'H-02')).toContainText(requested.name);
    await expect.soft(page.getByRole('button', { name: 'Revisar solicitudes' })).toHaveCount(0);
    expect((await readBeds(admin))['H-02']).toMatchObject({ patients: [requested.uuid], status: 'OCCUPIED' });
    const ward = await readWard(admin, wards.infectious);
    expect(ward.admitted).toContain(requested.uuid);
    expect(ward.expected).not.toContain(requested.uuid);
    // It stays in the visit that began in emergency.
    expect(await readEncountersOf(admin, requested, encounterTypes.admission)).toMatchObject([
      { place: wards.infectious.uuid, visit: requested.visit },
    ]);
  });
});

test('every panel of a patient opens, and their vital signs are taken on the ward', async ({ browser }) => {
  test.setTimeout(900_000);
  const { attended } = readPatients();
  await asStaff(browser, 'enfermera', 'panels', async ({ admin, page, report }) => {
    await admit(admin, attended, wards.infectious, 'H-03');
    await openWard(page);
    report.card = clean(await cardOf(page, attended).innerText());
    await checkLayout(page, 'ward');
    await openPatient(page, attended);
    await checkLayout(page, 'panel-patient', 'body');

    const panels = {
      Notas: () => field(openForm(page), 'Nota'),
      Traslado: () => openForm(page).locator('label').filter({ hasText: wards.maternity.name }),
      Egreso: () => openForm(page).locator('label').filter({ hasText: 'Alta hospitalaria' }),
      Formularios: () => page.getByRole('button', { name: /HOSP-013/ }),
      Órdenes: () => page.getByRole('heading', { name: /^Órdenes de laboratorio \(/ }),
    };
    for (const device of ['desktop', 'phone'] as const) {
      await page.setViewportSize(viewports[device]);
      for (const [panel, getContent] of Object.entries(panels)) {
        const file = `panel-${panel.normalize('NFD').replace(/[^\w ]/g, '').replace(/ /g, '-').toLowerCase()}`;
        await openWard(page);
        await openPatient(page, attended, panel);
        await expect.soft(getContent().filter({ visible: true }).first(), `${panel} on ${device}`).toBeVisible();
        report[`${file}-${device}`] = await messages(page);
        if (device === 'desktop') await checkLayout(page, file, 'body');
        else await shot(page, `${file}-opened-on-a-phone`, true);
      }
    }

    await page.setViewportSize(viewports.desktop);
    await openWard(page);
    await openPatient(page, attended);
    await page.getByRole('button', { name: 'Registrar signos vitales' }).filter({ visible: true }).first().click();
    const temperature = page.locator('input[id$="-temperature"]').filter({ visible: true }).last();
    await temperature.waitFor();
    await temperature.fill('37.2');
    await page.locator('input[id$="-pulse"]').filter({ visible: true }).last().fill('84');
    await checkLayout(page, 'vital-signs', 'body');
    await page.getByRole('button', { name: 'Guardar y cerrar' }).filter({ visible: true }).last().click();
    report.done = await readDone(page, 'Signos vitales y datos biométricos guardados');
    await settle(page);
    report.panel = clean(await page.locator('body').innerText()).slice(0, 3000);
    await shot(page, 'vital-signs-saved');
    const encounters = await readEncounters(admin, attended);
    report.encounters = encounters;
    const vitalSigns = encounters.find(({ values }) => values.includes('37.2'));
    expect(vitalSigns, 'they are of the ward and of the visit').toMatchObject({ place: wards.infectious.uuid, visit: attended.visit });
    expect(vitalSigns?.values).toContain('84');
    expect((await readWard(admin, wards.infectious)).admitted).toContain(attended.uuid);
  });
});

test('a note is written, corrected and deleted', async ({ browser }) => {
  test.setTimeout(600_000);
  const { attended } = readPatients();
  await asStaff(browser, 'enfermera', 'notes', async ({ admin, page, report }) => {
    const first = 'Pasó la noche sin fiebre & comió bien.';
    const corrected = 'Pasó la noche con SatO2 < 92 % & comió poco.';
    const readNotes = async () => (await readEncountersOf(admin, attended, encounterTypes.note)).flatMap(({ values }) => values);
    const written = (text: string) => page.getByRole('listitem').filter({ hasText: text }).filter({ visible: true }).last();
    const chooseFromMenu = async (text: string, option: string) => {
      await written(text).getByRole('button', { name: /^Más opciones de la nota/ }).click();
      await page.getByRole('menuitem', { name: option, exact: true }).click();
    };
    await openWard(page);
    await openPatient(page, attended, 'Notas');
    await expect.soft(page.getByText('Aún no hay notas en esta consulta')).toBeVisible();
    await send(page, 'Guardar nota');
    await openForm(page).getByText('Escriba la nota clínica').waitFor();
    await field(openForm(page), 'Nota').fill(first);
    await send(page, 'Guardar nota');
    report.saved = await readDone(page, 'Nota del paciente guardada');
    await isClosed(page);
    expect(await readNotes()).toEqual([first]);
    expect(await readEncountersOf(admin, attended, encounterTypes.note)).toMatchObject([
      { place: wards.infectious.uuid, visit: attended.visit },
    ]);

    // The menu of the patient is still there for what comes next.
    await page.getByRole('button', { name: 'Notas', exact: true }).filter({ visible: true }).last().click();
    await written(first).waitFor();
    await settle(page);
    await checkLayout(page, 'notes', 'body');
    await written(first).getByRole('button', { name: /^Más opciones de la nota/ }).click();
    report.menu = (await page.getByRole('menuitem').filter({ visible: true }).allInnerTexts()).map(clean);
    await shot(page, 'note-menu');
    await page.keyboard.press('Escape');
    await chooseFromMenu(first, 'Editar');
    await page.getByRole('textbox', { name: 'Editar nota' }).fill(corrected);
    await shot(page, 'note-editor');
    await send(page, 'Guardar nota');
    await written(corrected).waitFor();
    await expect.soft(written(corrected)).toContainText('Editada por');
    report.note = clean(await written(corrected).innerText());
    expect(await readNotes(), 'the correction is saved').toEqual([corrected]);

    await chooseFromMenu(corrected, 'Ver historial de edición');
    await dialog(page).getByText(first).waitFor();
    report.history = clean(await dialog(page).innerText());
    expect.soft(report.history).toContain(corrected);
    await checkLayout(page, 'note-history', '.cds--modal-container');
    await page.keyboard.press('Escape');
    await expect(dialog(page)).toHaveCount(0);

    await chooseFromMenu(corrected, 'Eliminar');
    await dialog(page).getByText('¿Eliminar esta nota?').waitFor();
    await shot(page, 'note-removal');
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
    await readDone(page, 'Nota eliminada correctamente');
    await expect(page.getByText('Aún no hay notas en esta consulta')).toBeVisible();
    expect(await readNotes()).toEqual([]);
  });
});

test('a patient changes their bed, and can be left without one', async ({ browser }) => {
  test.setTimeout(420_000);
  const { moved } = readPatients();
  await asStaff(browser, 'enfermera', 'change-of-bed', async ({ admin, page, report }) => {
    await admit(admin, moved, wards.infectious, 'H-04');
    await openWard(page);
    await openPatient(page, moved, 'Traslado');
    await page.getByRole('tab', { name: 'Cama en esta sala' }).click();
    report.options = await readOptions(page);
    expect.soft(report.options).toContain('H-04 · Cama actual');
    await send(page, 'Guardar cama');
    await openForm(page).getByText('Elija otra cama').waitFor();
    await tick(openForm(page), 'H-05 · Vacía');
    await checkLayout(page, 'change-of-bed', 'body');
    await send(page, 'Guardar cama');
    report.moved = await readDone(page, `${moved.fullName} ya está en la cama H-05`);
    await expect(bedOf(page, 'H-05')).toContainText(moved.name);
    await expect(bedOf(page, 'H-04')).toContainText('Cama vacía');
    const beds = await readBeds(admin);
    expect(beds['H-05']).toMatchObject({ patients: [moved.uuid], status: 'OCCUPIED' });
    expect(beds['H-04']).toMatchObject({ patients: [], status: 'AVAILABLE' });
    expect(await readEncountersOf(admin, moved, encounterTypes.bedAssignment)).toMatchObject([
      { place: wards.infectious.uuid, visit: moved.visit },
    ]);

    await isClosed(page);
    await openPatient(page, moved, 'Traslado');
    await page.getByRole('tab', { name: 'Cama en esta sala' }).click();
    await tick(openForm(page), 'Sin cama');
    await send(page, 'Guardar cama');
    report.withoutBed = await readDone(page, `${moved.fullName} ya no tiene cama`);
    await expect(cardOf(page, moved)).toContainText('Sin cama');
    await shot(page, 'without-bed', true);
    expect((await readBeds(admin))['H-05']).toMatchObject({ patients: [], status: 'AVAILABLE' });
    expect((await readWard(admin, wards.infectious)).admitted, 'still on the ward').toContain(moved.uuid);
  });
});

test('a patient is transferred to another ward, which receives them', async ({ browser }) => {
  test.setTimeout(600_000);
  const { transferred } = readPatients();
  await asStaff(browser, 'enfermera', 'transfer', async ({ admin, page, report }) => {
    await admit(admin, transferred, wards.infectious, 'H-06');
    await openWard(page);
    const leavingBefore = Number(await metric(page, 'Salida pendiente'));
    await openPatient(page, transferred, 'Traslado');
    report.options = await readOptions(page);
    expect.soft(report.options, 'with its free beds').toContain(`${wards.maternity.name} · 3 camas libres`);
    expect.soft((report.options as string[]).join(), 'not to where they are').not.toContain(wards.infectious.name);
    await send(page, 'Enviar solicitud');
    await openForm(page).getByText('Elija una sala').waitFor();
    await tick(openForm(page), wards.maternity.name);
    await field(openForm(page), 'Nota para la sala (opcional)').fill('Trabajo de parto.');
    await checkLayout(page, 'transfer', 'body');
    await send(page, 'Enviar solicitud');
    report.sent = await readDone(page, `Solicitud de ${transferred.fullName} enviada a ${wards.maternity.name}`);
    await expect(cardOf(page, transferred)).toContainText(`Traslado pendiente a ${wards.maternity.name}`);
    expect.soft(Number(await metric(page, 'Salida pendiente'))).toBe(leavingBefore + 1);
    await isClosed(page);
    await checkLayout(page, 'pending-transfer');

    await openWard(page, wards.maternity);
    const card = await openRequest(page, transferred);
    report.request = clean(await card.innerText());
    expect.soft(report.request).toContain(`Viene de ${wards.infectious.name}`);
    expect.soft(report.request).toContain('Nota Trabajo de parto.');
    await card.getByRole('button', { name: 'Recibir traslado' }).click();
    await waitForAdmission(page, 'Trasladar a esta sala');
    await tick(openForm(page), 'M-01 · Vacía');
    await shot(page, 'transfer-received-form');
    await send(page, 'Trasladar a esta sala');
    report.received = await readDone(page, `${transferred.fullName} ya está en ${wards.maternity.name}`);
    await expect(bedOf(page, 'M-01')).toContainText(transferred.name);
    const beds = await readBeds(admin);
    expect(beds['M-01']).toMatchObject({ patients: [transferred.uuid], status: 'OCCUPIED' });
    expect(beds['H-06']).toMatchObject({ patients: [], status: 'AVAILABLE' });
    expect((await readWard(admin, wards.infectious)).admitted).not.toContain(transferred.uuid);
    const ward = await readWard(admin, wards.maternity);
    expect(ward.admitted).toContain(transferred.uuid);
    expect(ward.expected).not.toContain(transferred.uuid);
    expect(await readEncountersOf(admin, transferred, encounterTypes.transfer)).toMatchObject([
      { place: wards.maternity.uuid, visit: transferred.visit },
    ]);
  });
});

test('a request goes to another ward and is cancelled there with its reason', async ({ browser }) => {
  test.setTimeout(420_000);
  const { derived } = readPatients();
  await asStaff(browser, 'enfermera', 'cancelled-request', async ({ admin, page, report }) => {
    await requestPlace(admin, derived, wards.infectious, 'Fiebre.');
    await openWard(page);
    await (await openRequest(page, derived)).getByRole('button', { name: 'Pedir otra sala' }).click();
    await openForm(page).getByText(`Reemplaza la solicitud pendiente para ${wards.infectious.name}`).waitFor();
    report.options = await readOptions(page);
    await tick(openForm(page), wards.maternity.name);
    await shot(page, 'another-ward');
    await send(page, 'Enviar solicitud');
    report.sent = await readDone(page, `Solicitud de ${derived.fullName} enviada a ${wards.maternity.name}`);
    expect((await readWard(admin, wards.infectious)).expected).not.toContain(derived.uuid);
    expect((await readWard(admin, wards.maternity)).expected).toContain(derived.uuid);

    await openWard(page, wards.maternity);
    await (await openRequest(page, derived)).getByRole('button', { name: 'Anular solicitud' }).click();
    await field(openForm(page), 'Motivo').waitFor();
    await send(page, 'Anular solicitud');
    await openForm(page).getByText('Escriba por qué se anula').waitFor();
    await field(openForm(page), 'Motivo').fill('Volvió a su domicilio.');
    await checkLayout(page, 'cancelled-request', 'body');
    await send(page, 'Anular solicitud');
    report.cancelled = await readDone(page, `Solicitud de ${derived.fullName} anulada`);
    expect((await readWard(admin, wards.maternity)).expected).not.toContain(derived.uuid);
    const [cancelled] = await readEncountersOf(admin, derived, encounterTypes.cancelledRequest);
    expect(cancelled?.values.sort()).toEqual([dispositions.cancelled, 'Volvió a su domicilio.'].sort());
  });
});

// The mapping of the content package that says which encounter admits a patient.
async function takeAsAdmission(admin: APIRequestContext, encounterType: string) {
  // EMRAPI may have created the mapping before the content was read, and then it has another uuid.
  const { results } = await json(admin, 'metadatamapping/termmapping?code=emr.admissionEncounterType&v=default');
  expect(results).toHaveLength(1);
  await json(admin, `metadatamapping/termmapping/${results[0].uuid}`, {
    metadataClass: 'org.openmrs.EncounterType', metadataUuid: encounterType,
  });
}

test('a clinical form is filled on the ward, and the patient stays on it', async ({ browser }) => {
  test.setTimeout(600_000);
  const { examined } = readPatients();
  await asStaff(browser, 'enfermera', 'clinical-form', async ({ admin, page, report }) => {
    await admit(admin, examined, wards.infectious, 'H-07');
    await openWard(page);
    await openPatient(page, examined, 'Formularios');
    const glasgow = page.getByRole('button', { name: /HOSP-013/ }).filter({ visible: true }).first();
    await glasgow.waitFor();
    report.panel = clean(await page.locator('body').innerText()).slice(-2500);
    await glasgow.click();
    await page.getByText('Respuesta ocular').filter({ visible: true }).first().waitFor();
    await settle(page);
    report.filled = await fillForm(page);
    await checkLayout(page, 'clinical-form', 'body');
    await page.getByRole('button', { name: /^Guardar/ }).filter({ visible: true }).last().click();
    await expect.poll(async () => (await readEncountersOf(admin, examined, encounterTypes.form)).length, { timeout: 60_000 }).toBe(1);
    report.messages = await messages(page);
    await settle(page);
    await shot(page, 'clinical-form-saved');
    const [form] = await readEncountersOf(admin, examined, encounterTypes.form);
    report.form = form;
    expect(form.form).toContain('HOSP-013');
    expect(form.visit).toBe(examined.visit);
    expect((await readWard(admin, wards.infectious)).admitted, 'still on the ward').toContain(examined.uuid);
    await openWard(page);
    await expect(bedOf(page, 'H-07')).toContainText(examined.name);
    await expect(bedOf(page, 'H-07')).not.toContainText('No figura con un ingreso vigente');

    // What happened with the published content, whose forms are recorded with the same encounter that admits a patient.
    const shared: Record<string, boolean> = {};
    const isOnTheWard = async () => (await readWard(admin, wards.infectious)).admitted.includes(examined.uuid);
    try {
      await takeAsAdmission(admin, encounterTypes.form);
      await record(admin, examined, encounterTypes.form, wards.infectious.uuid);
      shared.afterTheAdmission = await isOnTheWard();
      await page.waitForTimeout(1500);
      await record(admin, examined, encounterTypes.form, form.place);
      shared.afterTheForm = await isOnTheWard();
    } finally {
      await takeAsAdmission(admin, encounterTypes.admission);
    }
    report.withTheSharedEncounter = shared;
    expect.soft(shared).toEqual({ afterTheAdmission: true, afterTheForm: false });
    expect(await isOnTheWard()).toBe(true);
  });
});

/** The panel of one kind of order inside the basket. */
const basketPanel = (page: Page, title: RegExp) =>
  page.getByRole('heading', { name: title }).filter({ visible: true }).locator('xpath=ancestor::div[descendant::button][1]');
/** Chooses in a list what matches, or its first option, and tells which one it was. */
async function chooseIn(page: Page, id: string, text: RegExp) {
  await page.locator(`#${id}`).click();
  const options = page.getByRole('option').filter({ visible: true });
  await options.first().waitFor();
  const names = (await options.allInnerTexts()).map(clean);
  const index = Math.max(names.findIndex(name => text.test(name)), 0);
  await options.nth(index).click();
  return names[index];
}

test('a laboratory test and a medicine are ordered from the ward', async ({ browser }) => {
  test.setTimeout(600_000);
  const { treated } = readPatients();
  await asStaff(browser, 'enfermera', 'orders', async ({ admin, page, report }) => {
    await admit(admin, treated, wards.infectious, 'H-09');
    await openWard(page);
    await openPatient(page, treated, 'Órdenes');
    await basketPanel(page, /^Órdenes de laboratorio \(/).getByRole('button', { name: 'Agregar', exact: true }).click();
    await page.getByRole('searchbox', { name: 'Buscar por tipo de prueba' }).fill('glucosa');
    const glucose = page.getByRole('listitem').filter({ hasText: /glucosa/i }).filter({ visible: true }).first();
    await glucose.waitFor();
    await shot(page, 'orders-laboratory');
    await glucose.getByRole('button', { name: 'Agregar a la canasta' }).click();
    await page.getByRole('button', { name: /^Regresar a la canasta/ }).filter({ visible: true }).click();
    await page.getByRole('heading', { name: /^Órdenes de laboratorio \(1\)/ }).waitFor();

    await basketPanel(page, /^Órdenes de medicamentos \(/).getByRole('button', { name: 'Agregar', exact: true }).click();
    await page.getByPlaceholder(/^Buscar un medicamento/).fill('paracetamol');
    const toForm = page.getByRole('button', { name: 'Formulario de prescripción' });
    const medicine = page.getByRole('listitem').filter({ has: toForm, hasText: /paracetamol/i }).filter({ visible: true }).first();
    await medicine.waitFor();
    report.medicine = clean(await medicine.innerText());
    await medicine.getByRole('button', { name: 'Formulario de prescripción' }).click();
    await page.locator('#doseSelection').fill('5');
    report.prescription = {
      unit: await chooseIn(page, 'dosingUnits', /mililitro|^ml/i),
      route: await chooseIn(page, 'editRoute', /oral/i),
      frequency: await chooseIn(page, 'editFrequency', /tres veces|cada 8|3 veces/i),
      durationUnit: await chooseIn(page, 'durationUnitPlaceholder', /d[ií]a/i),
      dispensingUnit: await chooseIn(page, 'dispensingUnits', /frasco|unidad/i),
    };
    await page.locator('#durationInput').fill('3');
    await page.locator('#quantityDispensed').fill('1');
    await page.locator('#prescriptionRefills').fill('0');
    await page.locator('#indication').fill('Fiebre');
    await checkLayout(page, 'orders-prescription', 'body');
    await page.getByRole('button', { name: 'Guardar prescripción' }).click();
    await page.getByRole('heading', { name: /^Órdenes de medicamentos \(1\)/ }).waitFor();
    await checkLayout(page, 'orders-basket', 'body');
    await page.getByRole('button', { name: 'Firmar y cerrar' }).click();
    await page.getByText(/^(Orden registrada|Órdenes registradas|Cambios en las órdenes guardados)/).first().waitFor();
    report.done = await messages(page);
    const { results: orders } = await json(admin, `order?patient=${treated.uuid}&v=custom:(display,orderType:(uuid,display),` +
      'orderer:(uuid),encounter:(location:(uuid,display),visit:(uuid)))');
    report.orders = orders;
    expect(orders).toHaveLength(2);
    expect(orders.map(({ orderType }: any) => orderType.uuid)).toContain(laboratoryOrder);
    for (const order of orders) {
      expect.soft(order.encounter.visit.uuid).toBe(treated.visit);
      expect.soft(order.orderer.uuid).toBe(readState().users.enfermera.provider);
    }
    await expect(cardOf(page, treated)).toContainText('Laboratorio: 1 pendiente');
    await shot(page, 'orders-pending', true);
    expect((await readWard(admin, wards.infectious)).admitted, 'still on the ward').toContain(treated.uuid);
  });
});

test('a patient leaves with their reason, and writing their report does not admit them again', async ({ browser }) => {
  test.setTimeout(420_000);
  const { leaving } = readPatients();
  await asStaff(browser, 'enfermera', 'exit', async ({ admin, page, report }) => {
    await admit(admin, leaving, wards.infectious, 'H-10');
    await openWard(page);
    await openPatient(page, leaving, 'Egreso');
    report.reasons = await readOptions(page);
    expect.soft(report.reasons).toEqual([
      'Alta hospitalaria', 'Referencia a otro establecimiento', 'Retiro voluntario', 'Fallecimiento', 'Fuga',
    ]);
    await send(page, 'Registrar egreso');
    await openForm(page).getByText('Elija el motivo del egreso').waitFor();
    await tick(openForm(page), 'Alta hospitalaria');
    await field(openForm(page), 'Nota (opcional)').fill('Controles en consulta externa.');
    await checkLayout(page, 'exit', 'body');
    await send(page, 'Registrar egreso');
    report.done = await readDone(page, `Egreso de ${leaving.fullName} registrado`);
    await expect(cardOf(page, leaving)).toHaveCount(0);
    await expect(bedOf(page, 'H-10')).toContainText('Cama vacía');
    await shot(page, 'after-exit', true);
    expect((await readBeds(admin))['H-10']).toMatchObject({ patients: [], status: 'AVAILABLE' });
    const [exit] = await readEncountersOf(admin, leaving, encounterTypes.exit);
    expect(exit).toMatchObject({ place: wards.infectious.uuid, visit: leaving.visit });
    expect(exit.values.sort()).toEqual([dispositions.discharge, 'Controles en consulta externa.'].sort());
    const visit = await json(admin, `visit/${leaving.visit}?v=custom:(stopDatetime)`);
    expect(visit.stopDatetime, 'their visit stays open for what is left to write').toBeNull();

    await record(admin, leaving, encounterTypes.form, wards.infectious.uuid);
    expect((await readWard(admin, wards.infectious)).admitted).not.toContain(leaving.uuid);
  });
});

/** The visit of a patient that is open, with what the server knows of it. */
async function readOpenVisit(admin: APIRequestContext, { uuid }: Patient) {
  const { results } = await json(admin, `visit?patient=${uuid}&includeInactive=false&v=custom:(uuid,location:(uuid),visitType:(uuid),` +
    'attributes:(attributeType:(uuid),value))');
  expect(results, 'open visits').toHaveLength(1);
  return results[0];
}
/** Starts the visit whose form is open, which already knows that it is for a ward. */
async function startVisit(page: Page, file: string, report: Entry) {
  report.visitForm = clean(await openForm(page).innerText());
  expect.soft(report.visitForm).toContain('Hospitalización');
  expect.soft(report.visitForm).toContain(services.hospitalization.name);
  await checkLayout(page, file, 'body');
  await page.locator('button[type=submit]').filter({ hasText: 'Iniciar consulta', visible: true }).last().click();
  report.visitStarted = await readDone(page, 'Consulta iniciada');
  await settle(page);
}

test('somebody without a visit starts it from the search and is admitted', async ({ browser }) => {
  test.setTimeout(420_000);
  const { arriving } = readPatients();
  await asStaff(browser, 'enfermera', 'arrival', async ({ admin, page, report }) => {
    await openWard(page);
    const result = await findSomebody(page, arriving);
    await checkLayout(page, 'search', 'body');
    await result.getByRole('button', { name: 'Iniciar consulta' }).click();
    await page.getByText('Iniciar una consulta', { exact: true }).filter({ visible: true }).first().waitFor();
    await settle(page);
    await startVisit(page, 'start-visit', report);
    const visit = await readOpenVisit(admin, arriving);
    expect(visit).toMatchObject({ location: { uuid: services.hospitalization.uuid }, visitType: { uuid: visitTypes.hospitalization } });

    await result.getByText(arriving.name).first().click();
    await waitForAdmission(page, 'Ingresar a esta sala');
    await tick(openForm(page), 'H-11 · Vacía');
    await send(page, 'Ingresar a esta sala');
    report.done = await readDone(page, `${arriving.fullName} ya está en ${wards.infectious.name}`);
    await expect(bedOf(page, 'H-11')).toContainText(arriving.name);
    expect(await readEncountersOf(admin, arriving, encounterTypes.admission)).toMatchObject([
      { place: wards.infectious.uuid, visit: visit.uuid },
    ]);
  });
});

test('a child is admitted with the adult who comes with them', async ({ browser }) => {
  test.setTimeout(420_000);
  const { child } = readPatients();
  await asStaff(browser, 'enfermera', 'child', async ({ admin, page, report }) => {
    await openWard(page);
    await (await findSomebody(page, child)).getByText(child.name).first().click();
    const obstacle = page.getByText('No tiene una consulta activa').filter({ visible: true }).last();
    await obstacle.waitFor();
    await settle(page);
    await checkLayout(page, 'without-visit', 'body');
    await obstacle.locator('xpath=ancestor::div[descendant::button][1]').getByRole('button', { name: 'Iniciar consulta' }).click();
    await page.getByText('Iniciar una consulta', { exact: true }).filter({ visible: true }).first().waitFor();
    await settle(page);
    await page.getByRole('button', { name: 'Registrar nueva persona' }).filter({ visible: true }).last().click();
    await page.locator('#companion-given-name').fill('Apoderada');
    await page.locator('#companion-family-name').fill('Hospitalizada');
    await page.locator('#companion-gender').selectOption('F');
    await page.locator('#companion-estimated-age').fill('34');
    await checkLayout(page, 'companion', 'body');
    await page.getByRole('button', { name: 'Guardar y regresar' }).click();
    await page.getByText('Acompañante de esta consulta').filter({ visible: true }).first().waitFor();
    await settle(page);
    await startVisit(page, 'start-visit-of-a-child', report);
    const visit = await readOpenVisit(admin, child);
    expect(visit).toMatchObject({ location: { uuid: services.hospitalization.uuid }, visitType: { uuid: visitTypes.hospitalization } });
    const companion = visit.attributes.find(({ attributeType }: any) => attributeType.uuid === companionAttribute)?.value;
    expect(clean((await json(admin, `person/${companion}?v=custom:(display)`)).display)).toContain('Apoderada Hospitalizada');

    // The panel that asked for the visit goes on without asking for the child again.
    await waitForAdmission(page, 'Ingresar a esta sala');
    await tick(openForm(page), 'Sin cama');
    await send(page, 'Ingresar a esta sala');
    report.done = await readDone(page, `${child.fullName} ya está en ${wards.infectious.name}`);
    await expect(cardOf(page, child)).toContainText('Sin cama');
    await shot(page, 'child-admitted', true);
    expect((await readWard(admin, wards.infectious)).admitted).toContain(child.uuid);
  });
});

test('somebody who is on another ward is brought from the search', async ({ browser }) => {
  test.setTimeout(420_000);
  const { elsewhere } = readPatients();
  await asStaff(browser, 'enfermera', 'elsewhere', async ({ admin, page, report }) => {
    await admit(admin, elsewhere, wards.maternity, 'M-02');
    await openWard(page);
    await (await findSomebody(page, elsewhere)).getByText(elsewhere.name).first().click();
    await waitForAdmission(page, 'Trasladar a esta sala');
    await expect.soft(page.getByText(`Ahora está en ${wards.maternity.name}`).filter({ visible: true }).first()).toBeVisible();
    await tick(openForm(page), 'H-12 · Vacía');
    await shot(page, 'elsewhere');
    await send(page, 'Trasladar a esta sala');
    report.done = await readDone(page, `${elsewhere.fullName} ya está en ${wards.infectious.name}`);
    await expect(bedOf(page, 'H-12')).toContainText(elsewhere.name);
    const beds = await readBeds(admin);
    expect(beds['H-12']).toMatchObject({ patients: [elsewhere.uuid], status: 'OCCUPIED' });
    expect(beds['M-02']).toMatchObject({ patients: [], status: 'AVAILABLE' });
    expect(await readEncountersOf(admin, elsewhere, encounterTypes.transfer)).toMatchObject([{ place: wards.infectious.uuid }]);
    expect((await readWard(admin, wards.maternity)).admitted).not.toContain(elsewhere.uuid);
  });
});

test('nobody leaves a ward with something half written without being asked', async ({ browser }) => {
  test.setTimeout(420_000);
  const { attended } = readPatients();
  await asStaff(browser, 'enfermera', 'half-written', async ({ page, report }) => {
    // Every address that is added to the history, and who adds it: a ward that is there twice makes going back do nothing.
    await page.addInitScript(() => {
      const calls: string[][] = ((window as any).historyCalls = []);
      for (const name of ['pushState', 'replaceState'] as const) {
        const original = history[name];
        history[name] = function (this: History, ...values: Parameters<History['pushState']>) {
          const from = (new Error().stack ?? '').split('\n').slice(2, 9).map(line => line.trim().replace(/https?:\/\/[^/]+/, ''));
          calls.push([name, String(values[2]), location.pathname, ...from]);
          return original.apply(this, values);
        };
      }
    });
    await openWard(page, wards.maternity);
    report.entries = [await page.evaluate(() => history.length)];
    // One ward more in between: whoever stays with what they were writing takes the place of the page they went back to.
    for (const name of ['Sala Pediátrica', wards.infectious.name]) {
      await page.getByRole('combobox', { name: /Sala de hospitalización/ }).click();
      await page.getByRole('option', { name }).click();
      await page.getByRole('heading', { name }).waitFor();
      await settle(page);
      (report.entries as number[]).push(await page.evaluate(() => history.length));
    }
    report.historyCalls = await page.evaluate(() => (window as any).historyCalls);
    await cardOf(page, attended).waitFor();
    await settle(page);
    await openPatient(page, attended, 'Notas');
    await field(openForm(page), 'Nota').fill('Nota a medias');

    // What the browser and the application believe, before and after going back.
    await page.evaluate(() => {
      const seen: string[] = ((window as any).seenRoutes = []);
      for (const name of ['popstate', 'single-spa:before-routing-event', 'openmrs:before-page-changed', 'single-spa:routing-event']) {
        // The router of the application keeps for later whatever is added in the usual way.
        EventTarget.prototype.addEventListener.call(window, name, event => {
          const { newUrl, oldUrl } = (event as CustomEvent).detail ?? {};
          seen.push([name, oldUrl, newUrl ?? location.href].filter(Boolean).join(' '));
        });
      }
    });
    const readRoute = () => page.evaluate(() => ({ entries: history.length, path: location.pathname, seen: (window as any).seenRoutes }));
    report.beforeGoingBack = await readRoute();
    await page.evaluate(() => history.back());
    await page.waitForTimeout(3000);
    report.afterGoingBack = await readRoute();
    const question = dialog(page).filter({ hasText: 'Cerrar espacios de trabajo' });
    await question.waitFor();
    report.question = clean(await question.innerText());
    await shot(page, 'half-written');
    await question.getByRole('button', { name: 'Cancelar', exact: true }).click();
    await expect(question).toHaveCount(0);
    await settle(page);
    expect(new URL(page.url()).pathname).toContain(wards.infectious.uuid);
    await expect(field(openForm(page), 'Nota')).toHaveValue('Nota a medias');

    await page.evaluate(() => history.back());
    await question.getByRole('button', { name: 'Descartar cambios' }).click();
    await page.waitForTimeout(3000);
    report.afterLeaving = await readRoute();
    expect.soft(report.entries, 'each ward is once in the history').toEqual([2, 3, 4]);
    await page.getByRole('heading', { name: wards.maternity.name }).waitFor();
    // The panels of a patient stay on their ward.
    await isClosed(page);
    await expect(page.getByRole('button', { name: 'Notas', exact: true }).filter({ visible: true })).toHaveCount(0);
    expect(new URL(page.url()).pathname).toContain(wards.maternity.uuid);
  });
});

test('whoever can only look at the ward is not offered to change it', async ({ browser }) => {
  test.setTimeout(420_000);
  const { attended, expected } = readPatients();
  await asStaff(browser, 'lectora', 'read-only', async ({ admin, page, report }) => {
    const offered = async (root = 'body') =>
      (await page.locator(root).getByRole('button').filter({ visible: true }).evaluateAll(buttons => buttons.map(button =>
        (button as HTMLElement).innerText.trim() || button.getAttribute('aria-label') || ''))).map(clean).filter(Boolean);
    await requestPlace(admin, expected, wards.infectious, 'Dengue con signos de alarma.');
    await openWard(page);
    report.page = await readPage(page);
    report.pageButtons = await offered('main');
    await expect(cardOf(page, attended)).toBeVisible();
    for (const action of ['Ingresar paciente', 'Registrar en esta sala', 'Anular solicitud']) {
      expect.soft(report.pageButtons).not.toContain(action);
    }
    const card = await openRequest(page, expected);
    expect.soft(await card.getByRole('button').count(), 'buttons of a request').toBe(0);
    await shot(page, 'read-only-requests');

    await openWard(page);
    await openPatient(page, attended);
    report.patientButtons = await offered();
    for (const action of ['Notas', 'Traslado', 'Egreso', 'Órdenes', 'Registrar signos vitales']) {
      expect.soft(report.patientButtons).not.toContain(action);
    }
    await checkLayout(page, 'read-only-patient', 'body');
    const forms = page.getByRole('button', { name: 'Formularios', exact: true }).filter({ visible: true });
    if (await forms.count()) {
      await forms.last().click();
      const form = page.getByRole('button', { name: /HOSP-013/ }).filter({ visible: true }).first();
      await form.waitFor();
      await settle(page);
      await form.click();
      await settle(page);
      report.afterPressingAForm = { buttons: await offered(), messages: await messages(page) };
      await shot(page, 'read-only-forms');
    }
  });
});

test('the proposed permissions are enough for what each one does', async () => {
  const output = process.env.WARD_OUTPUT!;
  const denied = fs.readdirSync(output).filter(file => file.endsWith('.json')).flatMap(file => {
    const { problems = [] } = JSON.parse(fs.readFileSync(path.join(output, file), 'utf8')) as { problems?: string[] };
    return problems
      // Whoever prescribes is refused the saved prescriptions everywhere, not only on a ward, and prescribes without them.
      .filter(problem => / 403 /.test(problem) && !problem.endsWith('/ordertemplates/orderTemplate'))
      .map(problem => `${file}: ${problem}`);
  });
  save('denied', denied);
  expect(denied).toEqual([]);
});
