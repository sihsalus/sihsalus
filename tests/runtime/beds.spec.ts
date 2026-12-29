import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  chosenIn, clean, createPatient, dialog, field, hoursAgo, json, list, messages, namesOf, openForm, readDone, rest, settle, spa, staffSuite, table,
  tick, viewports, type Entry,
} from './staff';

// The beds of the hospital, from the first one that somebody registers until a patient leaves it.
// Everybody and every bed is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('camas', process.env.BEDS_OUTPUT!);
const patientsPath = path.join(process.env.SMOKE_STATE!, 'camas-patients.json');
const app = `${spa}/bed-management`;
const wards = {
  children: { name: 'Sala Pediátrica', uuid: 'f8775df7-2ff9-443e-93ee-0fde6184db72' },
  infectious: { name: 'Sala Infectología', uuid: '465a6dd6-3285-4306-99e3-e35fd2c94ede' },
  men: { name: 'Sala Varones Adultos', uuid: 'c46622d7-f43a-4d70-b515-ae871cef08e1' },
  women: { name: 'Sala Mujeres Adultas', uuid: '90e28b33-92b3-4b60-8364-f1e54f5444f4' },
};
const visitType = 'e4c8b6d9-7f3a-4e7b-91a2-58b9f6c2d4b5';
const encounterTypes = {
  admission: '8993b43c-7878-4e80-9257-1da45e84a904',
  bedAssignment: '4c9dc097-a49a-464c-839a-612cc54943dc',
  cancelledRequest: '46ee60b6-8212-4464-a592-d7371e8b3a48',
  request: '07d73526-c3c4-490e-9b0a-1cd884cc3822',
};
const clinicianRole = '240b26f9-dd88-4172-823d-4a8bfeb7841f';
// The concepts of the branch of the content package that repairs the wards.
const dispositions = {
  admit: '9b06581f-0d10-4416-ace6-bcba4403edb0',
  cancelled: 'a2c1c749-1d7f-441b-b999-b59a57b867af',
  decision: 'be988a42-b5a0-4f4c-9ed9-d85cd3830e5b',
  group: 'd70c4009-872c-42f0-b1b3-e147f5b163c9',
  question: '99b78a3d-b000-446f-a9d5-5bce5a8d17de',
  requestedWard: '6ce2d166-61cd-413f-b134-cc9e3fc04765',
  transfer: '41080522-2877-49f3-92a6-d4a53056fae0',
  transferWard: '623f2d62-387c-4170-849d-8342d7985c24',
};
const note = '162169AAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

interface Patient { name: string; uuid: string; visit: string }
const readPatients = (): Record<'admitted' | 'before' | 'requested' | 'sudden', Patient> =>
  JSON.parse(fs.readFileSync(patientsPath, 'utf8'));

/** An encounter as the ward saves it. */
const attend = (api: APIRequestContext, { uuid, visit }: Patient, encounterType: string, location: string, obs: Entry[] = []) =>
  json(api, 'encounter', {
    encounterProviders: [{ encounterRole: clinicianRole, provider: readState().users.soporte.provider }],
    encounterType, location, obs, patient: uuid, visit,
  });

/** What the server answers, whatever it is. */
async function ask(api: APIRequestContext, address: string) {
  const response = await api.get(`${rest}/${address}`);
  const text = await response.text();
  let answer: any;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = clean(text.replace(/<(style|script)[\s\S]*?<\/\1>|<[^>]+>/g, ' ')).slice(0, 900);
  }
  return { answer, status: response.status(), type: response.headers()['content-type'] };
}
/** Everything that a ward needs to know: what can be decided about a patient, who is expected and who is there. */
const askForWard = async (api: APIRequestContext, ward: string) => ({
  admissions: await ask(api, `emrapi/inpatient/admission?currentInpatientLocation=${ward}`),
  configuration: await ask(api, 'emrapi/configuration?v=custom:(dispositions:ref,dispositionDescriptor:ref,admissionDecisionConcept:ref,' +
    'denyAdmissionConcept:ref,consultFreeTextCommentsConcept:ref)'),
  requests: await ask(api, `emrapi/inpatient/request?dispositionType=ADMIT,TRANSFER&dispositionLocation=${ward}&v=custom:(dispositionLocation,` +
    'dispositionType,disposition,dispositionEncounter:(uuid,encounterDatetime,location:ref),patient:(uuid),dispositionObsGroup,visit:(uuid))'),
});

interface ServerBed {
  id: number; number: string; patients: string[]; position: string; status: string; tags: string[]; type: string; uuid: string; ward: string;
}
/** The beds as the server has them. */
async function readBeds(admin: APIRequestContext) {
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

async function openPage(page: Page, address: string, title: string) {
  await page.goto(`${app}${address}`);
  await page.getByRole('heading', { name: title, exact: true }).first().waitFor({ timeout: 90_000 });
  await settle(page);
}
const openBeds = (page: Page, filters = '') => openPage(page, `/bed-administration${filters}`, 'Camas');
/** The form of what the list calls by that name. */
async function openRow(page: Page, title: string, name: string) {
  await table(page, title).getByRole('button', { name, exact: true }).click();
  await openForm(page).getByRole('button', { name: 'Guardar', exact: true }).waitFor();
  await page.waitForTimeout(600);
  return openForm(page);
}
const saveForm = (page: Page) => openForm(page).getByRole('button', { name: 'Guardar', exact: true }).click();
const isClosed = (page: Page) => expect(page.locator('form').filter({ visible: true }), 'the form is closed').toHaveCount(0);
const rowsOf = async (page: Page, title: string) =>
  (await table(page, title).locator('tbody > tr').filter({ visible: true }).evaluateAll(
    rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => (cell as HTMLElement).innerText).join(' | ')),
  )).map(clean);

/** The ward as its staff sees it. */
async function openWard(page: Page, ward = wards.men) {
  await page.goto(`${spa}/home/ward/${ward.uuid}`);
  await page.getByText('Camas totales').waitFor({ timeout: 90_000 });
  await settle(page);
}
const cardOf = (page: Page, number: string) => page.locator(`[id="bed-${number}"]`);

test('prepare the patients @published', async ({ context }) => {
  test.setTimeout(420_000);
  const admin = context.request;
  const { location } = await prepareStaff(admin, {
    enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera'],
    soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'],
  });
  const register = async (givenName: string): Promise<Patient> => {
    const name = { familyName: 'Hospitalizada', familyName2: 'Prueba', givenName };
    const uuid = await createPatient(admin, location, { birthdate: '1971-05-20', gender: 'F' }, name);
    const { uuid: visit } = await json(admin, 'visit', { location, patient: uuid, startDatetime: hoursAgo(3), visitType });
    return { name: `${givenName} Hospitalizada`, uuid, visit };
  };
  fs.writeFileSync(patientsPath, JSON.stringify({
    admitted: await register('Ingresada'), before: await register('Anterior'), requested: await register('Solicitada'),
    sudden: await register('Repentina'),
  }));
  expect(Object.keys(await readBeds(admin)), 'the content brings no beds').toEqual([]);
});

test('what a ward knows about its patients with the published content @published', async ({ browser }) => {
  test.setTimeout(420_000);
  const { before } = readPatients();
  await asStaff(browser, 'soporte', 'published-content', async ({ api, page, report }) => {
    report.withoutPatients = await askForWard(api, wards.infectious.uuid);
    await attend(api, before, encounterTypes.admission, wards.infectious.uuid);
    report.withPatient = await askForWard(api, wards.infectious.uuid);
    await openWard(page, wards.infectious);
    report.page = clean(await page.locator('main').innerText());
    await shot(page, 'published-content', true);
  });
});

test('the ward knows who is in it and who is expected', async ({ browser }) => {
  test.setTimeout(420_000);
  const { before, requested } = readPatients();
  await asStaff(browser, 'soporte', 'requests', async ({ api, page, report }) => {
    const ward = wards.infectious.uuid;
    report.loaded = await askForWard(api, ward);
    const { uuid: hospital } = (await json(api, 'location?tag=Login%20Location&v=default')).results[0];
    await attend(api, requested, encounterTypes.request, hospital, [{
      concept: dispositions.group,
      groupMembers: [
        { concept: dispositions.question, value: dispositions.admit },
        { concept: dispositions.requestedWard, value: ward },
        { concept: note, value: 'Neumonía. Necesita aislamiento.' },
      ],
    }]);
    report.requested = await askForWard(api, ward);
    await openWard(page, wards.infectious);
    report.page = clean(await page.locator('main').innerText());
    await shot(page, 'requests-ward', true);
    await page.getByRole('button', { name: 'Administrar' }).click();
    await page.getByRole('button', { name: 'Agregar paciente a hospitalización' }).waitFor();
    await settle(page);
    report.panel = clean(await page.locator('body').innerText()).slice(0, 3000);
    await shot(page, 'requests-panel', true);

    // Somebody of this ward goes to another one, and the request of the other patient does not continue.
    await attend(api, before, encounterTypes.request, ward, [{
      concept: dispositions.group,
      groupMembers: [
        { concept: dispositions.question, value: dispositions.transfer },
        { concept: dispositions.transferWard, value: wards.women.uuid },
        { concept: note, value: 'Ya no necesita aislamiento.' },
      ],
    }]);
    await attend(api, requested, encounterTypes.cancelledRequest, ward, [{ concept: dispositions.decision, value: dispositions.cancelled }]);
    report.leaving = await askForWard(api, ward);
    report.receiving = await askForWard(api, wards.women.uuid);
    await openWard(page, wards.infectious);
    report.leavingPage = clean(await page.locator('main').innerText());
    await shot(page, 'requests-leaving', true);
  });
});

test('every panel of a patient in the ward opens', async ({ browser }) => {
  test.setTimeout(600_000);
  const { before } = readPatients();
  await asStaff(browser, 'soporte', 'panels', async ({ page, report }) => {
    for (const device of ['desktop', 'phone'] as const) {
      await page.setViewportSize(viewports[device]);
      for (const name of ['Paciente hospitalizado', 'Nota del paciente', 'Transferencias', 'Alta', 'Órdenes', 'Formularios clínicos']) {
        await openWard(page, wards.infectious);
        await page.getByRole('button', { name: new RegExp(before.name) }).filter({ visible: true }).first().click();
        await settle(page);
        const action = page.getByRole('button', { name, exact: true }).filter({ visible: true }).first();
        const isOffered = await action.waitFor({ timeout: 8_000 }).then(() => true, () => false);
        if (isOffered && name !== 'Paciente hospitalizado') {
          await action.click();
          await settle(page);
        }
        const file = `panel-${device}-${name.normalize('NFD').replace(/[^\w ]/g, '').replace(/ /g, '-').toLowerCase()}`;
        report[file] = { isOffered, messages: await messages(page), text: clean(await page.locator('body').innerText()).slice(0, 2500) };
        await shot(page, file, true);
      }
    }
  });
});

test('whoever does not manage beds cannot open the page', async ({ browser }) => {
  await asStaff(browser, 'enfermera', 'no-access', async ({ page, report }) => {
    await page.goto(app);
    await expect.poll(async () => (await messages(page)).join(' · '), { timeout: 90_000 }).toContain('Acceso restringido');
    report.address = new URL(page.url()).pathname;
    expect.soft(report.address).not.toContain('bed-management');
    await shot(page, 'no-access');
  });
});

test('the first beds are registered from a hospital without any, and the type without leaving the form', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'first-beds', async ({ admin, page, report }) => {
    await openPage(page, '', 'Resumen');
    report.empty = clean(await page.locator('main').innerText());
    expect.soft(await page.getByText('Sin camas', { exact: true }).count(), 'wards without beds').toBe(6);
    await checkLayout(page, 'summary-empty');

    await page.getByRole('link', { name: wards.men.name, exact: true }).click();
    await page.getByText('Todavía no hay camas.').waitFor();
    expect.soft(new URL(page.url()).search).toBe(`?ward=${wards.men.uuid}`);
    await checkLayout(page, 'beds-empty');

    await page.getByRole('button', { name: 'Agregar cama', exact: true }).click();
    const addType = openForm(page).getByRole('button', { name: 'Agregar tipo de cama' });
    await addType.waitFor();
    expect.soft(await chosenIn(list(openForm(page), 'Sala'))).toBe(wards.men.name);
    await shot(page, 'first-bed');
    // A bed without a number nor a type is not sent.
    await saveForm(page);
    await openForm(page).getByText('Requerido').first().waitFor();
    await field(openForm(page), 'Número de cama').fill('V-01');
    await addType.click();
    await expect(openForm(page).getByText('Nombre corto')).toBeVisible();
    await field(openForm(page), 'Nombre').fill('Cama estándar');
    // The server refuses more than ten letters.
    await field(openForm(page), 'Nombre corto').pressSequentially('Cama estándar');
    report.shortName = await field(openForm(page), 'Nombre corto').inputValue();
    expect.soft(report.shortName).toBe('Cama están');
    await field(openForm(page), 'Nombre corto').fill('Estándar');
    await saveForm(page);
    report.typeSaved = await readDone(page, 'Tipo de cama guardado');

    await expect(field(openForm(page), 'Número de cama')).toHaveValue('V-01');
    await expect.poll(() => chosenIn(list(openForm(page), 'Tipo de cama')), 'the new type is chosen').toBe('Cama estándar');
    await tick(openForm(page), 'Seguir agregando camas');
    await saveForm(page);
    await readDone(page, 'Cama V-01 guardada');
    await expect(field(openForm(page), 'Número de cama'), 'the next number').toHaveValue('V-02');
    await shot(page, 'next-bed');
    await saveForm(page);
    await readDone(page, 'Cama V-02 guardada');
    await expect(field(openForm(page), 'Número de cama'), 'the next number').toHaveValue('V-03');
    await tick(openForm(page), 'Seguir agregando camas');
    await saveForm(page);
    report.bedSaved = await readDone(page, 'Cama V-03 guardada');
    await isClosed(page);

    await expect.poll(() => namesOf(page, 'Camas'), 'the list has what was added').toEqual(['V-01', 'V-02', 'V-03']);
    report.rows = await rowsOf(page, 'Camas');
    report.beds = Object.values(await readBeds(admin));
    const beds = report.beds as ServerBed[];
    expect(beds.map(({ number, status, type, ward }) => [number, status, type, ward])).toEqual(
      ['V-01', 'V-02', 'V-03'].map(number => [number, 'AVAILABLE', 'Cama estándar', wards.men.uuid]));
    expect(new Set(beds.map(({ position }) => position)).size, 'every bed has its own position').toBe(3);
    await openPage(page, '', 'Resumen');
    report.summary = clean(await page.locator('main').innerText());
    expect.soft(report.summary).toContain('3 disponibles de 3');
  });
});

test('types and tags are registered and renamed, and none is repeated', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'types-and-tags', async ({ admin, page, report }) => {
    await openPage(page, '/bed-types', 'Tipos de cama');
    await page.getByRole('button', { name: 'Agregar tipo de cama', exact: true }).click();
    await field(openForm(page), 'Nombre').fill('CAMA ESTANDAR');
    await field(openForm(page), 'Nombre corto').fill('Otra');
    await saveForm(page);
    await openForm(page).getByText('Este nombre ya está en uso').waitFor();
    await shot(page, 'type-repeated');
    await field(openForm(page), 'Nombre').fill('Cuna');
    await field(openForm(page), 'Nombre corto').fill('Cuna');
    await field(openForm(page), 'Descripción (opcional)').fill('Recién nacidos');
    await saveForm(page);
    await readDone(page, 'Tipo de cama guardado');
    await isClosed(page);
    await expect.poll(async () => (await namesOf(page, 'Tipos de cama')).length).toBe(2);
    report.types = await rowsOf(page, 'Tipos de cama');
    expect.soft((report.types as string[])[0]).toMatch(/^Cama estándar \| 3 \| Estándar$/);
    expect.soft((report.types as string[])[1]).toMatch(/^Cuna Recién nacidos \| 0 \| Cuna$/);
    await checkLayout(page, 'types');

    await openPage(page, '/bed-tags', 'Etiquetas de cama');
    for (const name of ['Con oxígeno', 'Junto a la ventana']) {
      await page.getByRole('button', { name: 'Agregar etiqueta de cama', exact: true }).first().click();
      await field(openForm(page), 'Nombre').fill(name);
      await saveForm(page);
      await expect.poll(async () => (await namesOf(page, 'Etiquetas de cama').catch(() => [] as string[])).join(), name).toContain(name);
      await isClosed(page);
    }
    await openRow(page, 'Etiquetas de cama', 'Junto a la ventana');
    await field(openForm(page), 'Nombre').fill('Ventana');
    await saveForm(page);
    await isClosed(page);
    await expect.poll(() => namesOf(page, 'Etiquetas de cama')).toEqual(['Con oxígeno', 'Ventana']);
    await checkLayout(page, 'tags');
    report.tags = (await json(admin, 'bedTag?v=default')).results.map(({ name }: any) => name).sort();
    expect(report.tags).toEqual(['Con oxígeno', 'Ventana']);
  });
});

test('a bed changes its ward, its status and its tags at once', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'change-beds', async ({ admin, page, report }) => {
    await openBeds(page);
    let form = await openRow(page, 'Camas', 'V-03');
    report.statuses = (await list(form, 'Estado').locator('option').allInnerTexts()).map(clean);
    expect.soft(report.statuses).toEqual(['Disponible', 'En limpieza', 'En mantenimiento', 'En aislamiento']);
    await list(form, 'Sala').selectOption({ label: wards.women.name });
    await list(form, 'Estado').selectOption({ label: 'En mantenimiento' });
    await tick(form, 'Con oxígeno');
    await tick(form, 'Ventana');
    await checkLayout(page, 'bed-form', 'body');
    await saveForm(page);
    await readDone(page, 'Cama V-03 guardada');
    await isClosed(page);
    let beds = await readBeds(admin);
    report.moved = beds['V-03'];
    expect(beds['V-03']).toMatchObject({ status: 'MAINTENANCE', tags: ['Con oxígeno', 'Ventana'], ward: wards.women.uuid });

    // What nobody touches stays: this one only loses a tag.
    await openBeds(page);
    form = await openRow(page, 'Camas', 'V-03');
    await tick(form, 'Ventana');
    await saveForm(page);
    await isClosed(page);
    beds = await readBeds(admin);
    expect(beds['V-03']).toMatchObject({ status: 'MAINTENANCE', tags: ['Con oxígeno'], ward: wards.women.uuid });

    // A number that the ward already has, and what was typed is not lost by accident.
    form = await openRow(page, 'Camas', 'V-02');
    await field(form, 'Número de cama').fill('v-01');
    await saveForm(page);
    await form.getByText('Esta sala ya tiene una cama con este número').waitFor();
    await shot(page, 'number-taken');
    await form.getByRole('button', { name: 'Cancelar', exact: true }).click();
    await dialog(page).getByRole('button', { name: 'Descartar cambios' }).click();
    await isClosed(page);

    form = await openRow(page, 'Camas', 'V-02');
    await list(form, 'Estado').selectOption({ label: 'En limpieza' });
    await saveForm(page);
    await isClosed(page);
    beds = await readBeds(admin);
    expect(beds['V-02']).toMatchObject({ number: 'V-02', status: 'CLEANING', ward: wards.men.uuid });
    await expect.poll(async () => (await rowsOf(page, 'Camas')).join(' // ')).toContain('V-02 | En limpieza');
    report.rows = await rowsOf(page, 'Camas');
  });
});

test('a patient is admitted to a bed, is moved to another one and leaves', async ({ browser }) => {
  test.setTimeout(600_000);
  const { admitted } = readPatients();
  await asStaff(browser, 'soporte', 'ward', async ({ admin, page, report }) => {
    await openWard(page);
    report.empty = clean(await page.locator('main').innerText());
    await expect(cardOf(page, 'V-01')).toContainText('Cama vacía');
    expect.soft(clean(await cardOf(page, 'V-01').innerText())).toBe('V-01 Cama vacía');
    expect.soft(clean(await cardOf(page, 'V-02').innerText())).toBe('V-02 Cama vacía · En limpieza');
    expect.soft(report.empty, 'a bed in cleaning is not free').toMatch(/Camas libres 1 Camas totales 2/);
    await checkLayout(page, 'ward-empty');

    await page.getByRole('button', { name: 'Administrar' }).click();
    const add = page.getByRole('button', { name: 'Agregar paciente a hospitalización' });
    await add.waitFor();
    await settle(page);
    report.requests = clean(await page.locator('body').innerText()).slice(0, 2000);
    await shot(page, 'ward-requests');
    await add.click();
    const search = page.getByRole('searchbox', { name: /Buscar paciente por nombre/ }).filter({ visible: true }).last();
    await search.fill(admitted.name);
    await page.getByText(admitted.name).filter({ visible: true }).last().click();
    const admit = page.getByRole('button', { name: 'Admitir paciente' }).filter({ visible: true }).last();
    await admit.waitFor();
    await settle(page);
    await shot(page, 'ward-admit');
    await admit.click();
    await page.getByRole('heading', { name: 'Seleccione una cama' }).waitFor();
    report.offeredBeds = (await page.locator('label').filter({ hasText: /V-0\d · /, visible: true }).allInnerTexts()).map(clean);
    expect.soft(report.offeredBeds).toEqual(['V-01 · Vacío', 'V-02 · Vacío · En limpieza']);
    await checkLayout(page, 'ward-choose-bed', 'body');
    await page.locator('label').filter({ hasText: 'V-01 · Vacío' }).click();
    await page.getByRole('button', { name: 'Admitir', exact: true }).click();
    report.admittedMessage = await readDone(page, 'Paciente admitido con éxito');
    await expect.poll(async () => (await readBeds(admin))['V-01']).toMatchObject({ patients: [admitted.uuid], status: 'OCCUPIED' });
    const card = page.getByRole('button', { name: new RegExp(admitted.name) }).filter({ visible: true }).first();
    await card.waitFor();
    await settle(page);
    report.occupied = clean(await page.locator('main').innerText());
    await checkLayout(page, 'ward-occupied');

    // Bed management knows it, and does not let anybody contradict it.
    await openBeds(page, `?ward=${wards.men.uuid}`);
    report.rows = await rowsOf(page, 'Camas');
    expect.soft((report.rows as string[])[0]).toContain('V-01 | Ocupada');
    const form = await openRow(page, 'Camas', 'V-01');
    report.occupiedForm = clean(await form.innerText());
    expect.soft(report.occupiedForm).toContain('Hay un paciente en esta cama');
    expect.soft(report.occupiedForm).toContain('Una cama ocupada no se puede eliminar.');
    await expect.soft(list(form, 'Estado')).toHaveCount(0);
    await expect.soft(list(form, 'Sala')).toHaveCount(0);
    await tick(form, 'Con oxígeno');
    await shot(page, 'bed-occupied');
    await saveForm(page);
    await isClosed(page);
    expect((await readBeds(admin))['V-01']).toMatchObject({
      patients: [admitted.uuid], status: 'OCCUPIED', tags: ['Con oxígeno'], ward: wards.men.uuid,
    });

    await openWard(page);
    await card.click();
    await settle(page);
    await shot(page, 'ward-patient');
    await page.getByRole('button', { name: 'Transferencias' }).click();
    await page.getByRole('tab', { name: 'Cambio de cama' }).click();
    await page.locator('label').filter({ hasText: 'V-02 · Vacío · En limpieza' }).click();
    await shot(page, 'ward-change-bed');
    await openForm(page).getByRole('button', { name: 'Guardar', exact: true }).click();
    report.movedMessage = await readDone(page, 'Paciente asignado a nueva cama');
    await expect.poll(async () => (await readBeds(admin))['V-02']).toMatchObject({ patients: [admitted.uuid], status: 'OCCUPIED' });
    report.afterChange = await readBeds(admin);
    expect.soft((report.afterChange as Record<string, ServerBed>)['V-01']).toMatchObject({ patients: [], status: 'AVAILABLE' });

    await openWard(page);
    await card.click();
    await page.getByRole('button', { name: 'Alta', exact: true }).click();
    const leave = page.getByRole('button', { name: 'Proceder con el alta del paciente' });
    await leave.waitFor();
    await settle(page);
    await shot(page, 'ward-discharge');
    await leave.click();
    report.leftMessage = await readDone(page, 'Paciente dado de alta');
    await expect.poll(async () => (await readBeds(admin))['V-02']).toMatchObject({ patients: [], status: 'AVAILABLE' });
    await expect(card).toHaveCount(0);
  });
});

test('a bed that a patient takes while its form is open keeps them', async ({ browser }) => {
  test.setTimeout(420_000);
  const { sudden } = readPatients();
  await asStaff(browser, 'soporte', 'just-occupied', async ({ admin, page, report }) => {
    const { id: freeBed, patients } = (await readBeds(admin))['V-01'];
    // Nobody is in it if the previous test ended well.
    expect.soft(patients).toEqual([]);
    for (const patient of patients) await admin.delete(`${rest}/beds/${freeBed}?patientUuid=${patient}`);
    await openBeds(page);
    const form = await openRow(page, 'Camas', 'V-01');
    await list(form, 'Estado').selectOption({ label: 'En aislamiento' });
    const { id } = (await readBeds(admin))['V-01'];
    const { uuid: encounterUuid } = await attend(admin, sudden, encounterTypes.bedAssignment, wards.men.uuid);
    await json(admin, `beds/${id}`, { encounterUuid, patientUuid: sudden.uuid });
    await saveForm(page);
    await openForm(page).getByText('Un paciente acaba de ocupar esta cama').waitFor();
    report.form = clean(await openForm(page).innerText());
    await shot(page, 'just-occupied');
    report.bed = (await readBeds(admin))['V-01'];
    expect(report.bed).toMatchObject({ patients: [sudden.uuid], status: 'OCCUPIED' });
  });
});

test('the beds are found on every page by what they have', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'find-beds', async ({ admin, page, report }) => {
    for (let column = 1; column <= 12; column += 1) {
      await json(admin, 'bed', {
        bedNumber: `P-${String(column).padStart(2, '0')}`, bedType: 'Cuna', column, locationUuid: wards.children.uuid, row: 1,
        status: column === 4 ? 'CLEANING' : 'AVAILABLE',
      });
    }
    await openBeds(page);
    await expect.poll(async () => (await namesOf(page, 'Camas')).length).toBe(10);
    report.firstPage = await rowsOf(page, 'Camas');
    await checkLayout(page, 'beds');
    const next = page.getByRole('button', { name: /siguiente/i }).filter({ visible: true });
    for (const device of ['phone', 'narrow'] as const) {
      await page.setViewportSize(viewports[device]);
      await next.scrollIntoViewIfNeeded();
      await expect.soft(next, `the arrow of the next page on ${device}`).toBeInViewport({ ratio: 1 });
      await shot(page, `beds-pages-${device}`);
    }
    await next.click();
    await expect.poll(async () => (await namesOf(page, 'Camas')).length).toBe(5);
    report.secondPage = await rowsOf(page, 'Camas');
    await page.setViewportSize(viewports.desktop);

    await page.getByRole('searchbox', { name: 'Buscar camas' }).fill('p-1');
    await expect.poll(() => namesOf(page, 'Camas')).toEqual(['P-10', 'P-11', 'P-12']);
    await page.getByRole('searchbox', { name: 'Buscar camas' }).fill('pediatrica');
    await list(page.locator('main'), 'Estado').selectOption({ label: 'En limpieza' });
    await expect.poll(() => namesOf(page, 'Camas')).toEqual(['P-04']);
    report.address = new URL(page.url()).search;
    await list(page.locator('main'), 'Estado').selectOption({ label: 'En aislamiento' });
    const clear = page.getByRole('button', { name: 'Limpiar filtros' });
    await clear.waitFor();
    await expect(list(page.locator('main'), 'Estado'), 'the filter that found nothing stays').toBeVisible();
    await shot(page, 'beds-without-results');
    await clear.click();
    await expect.poll(async () => (await namesOf(page, 'Camas')).length).toBe(10);
    const tagged = Object.values(await readBeds(admin)).filter(({ tags }) => tags.includes('Con oxígeno')).map(({ number }) => number);
    expect.soft(tagged.sort()).toEqual(['V-01', 'V-03']);
    await list(page.locator('main'), 'Etiqueta').selectOption({ label: 'Con oxígeno' });
    await expect.poll(async () => (await namesOf(page, 'Camas')).sort()).toEqual(tagged);

    await openPage(page, '', 'Resumen');
    report.summary = clean(await page.locator('main').innerText());
    await checkLayout(page, 'summary');
    await page.goto(`${app}/location/${wards.women.uuid}`);
    await expect.poll(() => namesOf(page, 'Camas'), 'the old address of a ward').toEqual(['V-03']);
  });
});

test('what is no longer needed is removed, and what is in use says why it stays', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'removal', async ({ admin, page, report }) => {
    let beds = await readBeds(admin);
    const tagged = Object.values(beds).filter(({ tags }) => tags.includes('Con oxígeno')).length;
    await openPage(page, '/bed-tags', 'Etiquetas de cama');
    let form = await openRow(page, 'Etiquetas de cama', 'Con oxígeno');
    await form.getByRole('button', { name: 'Eliminar etiqueta' }).click();
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).waitFor();
    report.tagDialog = clean(await dialog(page).innerText());
    expect.soft(report.tagDialog).toContain('¿Eliminar la etiqueta Con oxígeno?');
    expect.soft(report.tagDialog).toContain(tagged === 1 ? 'La perderá 1 cama.' : `La perderán ${tagged} camas.`);
    await checkLayout(page, 'removal', '.cds--modal-container');
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
    await readDone(page, 'Etiqueta de cama eliminada');
    await isClosed(page);
    beds = await readBeds(admin);
    expect(Object.values(beds).flatMap(({ tags }) => tags), 'no bed keeps it').toEqual([]);

    await openPage(page, '/bed-types', 'Tipos de cama');
    form = await openRow(page, 'Tipos de cama', 'Cuna');
    report.typeInUse = clean(await form.innerText());
    expect.soft(report.typeInUse).toContain('No se puede eliminar mientras 12 camas lo usen.');

    await openBeds(page);
    form = await openRow(page, 'Camas', 'V-03');
    await form.getByRole('button', { name: 'Eliminar cama' }).click();
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
    await readDone(page, 'Cama V-03 eliminada');
    await isClosed(page);
    beds = await readBeds(admin);
    expect(beds['V-03']).toBeUndefined();

    // The number and the position of a bed that left can be used again.
    await openBeds(page, `?ward=${wards.women.uuid}`);
    await page.getByRole('button', { name: 'Agregar cama', exact: true }).click();
    await field(openForm(page), 'Número de cama').fill('V-03');
    await list(openForm(page), 'Tipo de cama').selectOption({ label: 'Cama estándar' });
    await saveForm(page);
    await readDone(page, 'Cama V-03 guardada');
    expect((await readBeds(admin))['V-03']).toMatchObject({ status: 'AVAILABLE', tags: [], ward: wards.women.uuid });
    save('beds-at-the-end', await readBeds(admin));
  });
});
