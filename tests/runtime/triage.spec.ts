import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import { clean, createPatient, dialog, fixture, json, messages, notifications, rowWith, settle, spa, staffSuite, type Entry } from './staff';

// From the arrival to the queue of the service, with two appointments on the same day that share the visit, and the
// name of the past diagnoses. Everybody is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('triaje', process.env.TRIAGE_OUTPUT!);
const patientsPath = path.join(process.env.SMOKE_STATE!, 'triaje-pacientes.json');
const readPatients = (): Record<string, string> => JSON.parse(fs.readFileSync(patientsPath, 'utf8'));

const outpatient = '35d2234e-129a-4c40-abb2-1ae0b2400001';
const services = { general: '7ba3aa21-cc56-47ca-bb4d-a60549f666c0', nutrition: '3663f478-80fb-4585-b92f-7f82873198ee' };
const queues = {
  triage: 'c3d4e5f6-a7b8-49c0-d1e2-f3a4b5c6d7e8',
  general: 'd4e5f6a7-b8c9-40d1-e2f3-a4b5c6d7e8f9',
  nutrition: 'd6e7f8a9-b0c1-42d3-e4f5-a6b7c8d9e0f1',
};
const triageEncounterType = '67a71486-1a54-468f-ac3e-7091a9a79584';
const appointmentLink = '193508ab-20c6-5291-9f23-0257335eaabd';
const insurance = {
  type: '56188294-b42c-481d-a987-4b495116c580', code: '374b130f-7457-476f-87b1-f182aa77c434',
  status: '9b3df0a1-0c58-4f55-9868-9c38f1db1005', checkedAt: '9b3df0a1-0c58-4f55-9868-9c38f1db1006',
  method: 'bc1e5c92-e46a-4bc9-8cba-d9093a0eb659',
};
const sis = { active: '9b3df0a1-0c58-4f55-9868-9c38f1db2051', financer: '97c6e901-7570-4ab8-a9c0-9cf2b0f5bc0c' };

const notice = (page: Page, text: string | RegExp) => page.locator(notifications).filter({ hasText: text }).first();
const inQueues = (care: Awaited<ReturnType<typeof readCare>>) => care.queueEntries.map((entry: any) => entry.queue.uuid);

/** The visits, the open places in the queues, the triages and the appointments of a patient. */
async function readCare(admin: APIRequestContext, patient: string) {
  const appointments = readPatients();
  const visits = (await json(admin, `visit?patient=${patient}&includeInactive=true&v=custom:(uuid,stopDatetime,location:(uuid),` +
    'visitType:(uuid),attributes:(attributeType:(uuid),value,voided,dateCreated))')).results;
  const queueEntries = (await json(admin, `queue-entry?patient=${patient}&isEnded=false&v=custom:(uuid,queue:(uuid,display),` +
    'status:(display),priority:(display),startedAt)')).results;
  const triages = (await json(admin, `encounter?patient=${patient}&encounterType=${triageEncounterType}&v=custom:(uuid,encounterDatetime,visit:(uuid))`)).results;
  const statuses: Record<string, string> = {};
  for (const name of ['general', 'nutrition']) {
    statuses[name] = (await json(admin, `appointment?uuid=${appointments[name]}`)).status;
  }
  return {
    queueEntries, statuses, triages, visits,
    links: visits.flatMap((visit: any) => visit.attributes)
      .filter(({ attributeType, voided }: any) => !voided && attributeType.uuid === appointmentLink).map(({ value }: any) => value),
  };
}

test('prepare the staff, the patient and two appointments', async ({ context }) => {
  test.setTimeout(400_000);
  const api = context.request;
  await prepareStaff(api, {
    admision: ['SIHSALUS Login', 'Provider', 'Admision'],
    triaje: ['SIHSALUS Login', 'Provider', 'SIHSALUS Enfermero Triaje'],
    medico: ['SIHSALUS Login', 'Provider', 'SIHSALUS Consulta Externa'],
  });
  const patient = await createPatient(api, outpatient, {
    gender: 'F', birthdate: '1986-05-09',
    attributes: [
      { attributeType: insurance.type, value: sis.financer }, { attributeType: insurance.code, value: '2-45678901' },
      { attributeType: insurance.status, value: sis.active }, { attributeType: insurance.checkedAt, value: new Date().toISOString() },
      { attributeType: insurance.method, value: 'manual-web' },
    ],
  }, { givenName: 'Casilda', familyName: 'Doscitas', familyName2: 'Sintetica' });
  // Both today, whatever the hour: the list of appointments shows one day.
  const appoint = async (serviceUuid: string, minutes: number) => {
    const start = new Date(Date.now() + minutes * 60_000);
    return (await json(api, 'appointment', {
      appointmentKind: 'Scheduled', status: 'Scheduled', patientUuid: patient, serviceUuid, locationUuid: outpatient, providers: [],
      startDateTime: start.toISOString(), endDateTime: new Date(start.getTime() + 20 * 60_000).toISOString(), comments: '',
    })).uuid as string;
  };
  const general = await appoint(services.general, -30);
  const nutrition = await appoint(services.nutrition, -5);
  fs.writeFileSync(patientsPath, JSON.stringify({ patient, general, nutrition }));
  save('prepared', await readCare(api, patient));
});

/** Opens the day of the appointments and says that somebody has arrived to one of them. */
async function registerArrival(page: Page, service: string, file: string, report: Entry) {
  await page.goto(`${spa}/home/appointments`);
  const row = page.getByRole('row').filter({ hasText: 'Doscitas' }).filter({ hasText: service }).first();
  if (!(await row.waitFor({ timeout: 90_000 }).then(() => true, () => false))) {
    report.appointments = clean(await page.locator('main').last().innerText());
    await shot(page, `${file}-appointments`, true);
  }
  await settle(page);
  await shot(page, `${file}-appointments`, true);
  await row.getByRole('button', { name: 'Registrar llegada' }).click();
  const send = dialog(page).getByRole('button', { name: 'Enviar a triaje' });
  await send.waitFor();
  report.arrival = clean(await dialog(page).innerText());
  await shot(page, `${file}-arrival`);
  // Pressed twice in the same instant, as an impatient hand does.
  await send.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await page.locator('form').filter({ visible: true }).last().waitFor();
  await settle(page);
  report.form = clean(await page.locator('form').filter({ visible: true }).last().innerText());
  await shot(page, `${file}-form`, true);
  // The fields of the queue load apart from the form, and nothing is saved until they are there.
  await expect(page.locator('form .cds--skeleton').filter({ visible: true })).toHaveCount(0, { timeout: 60_000 });
  const submit = page.locator('button[type=submit]').filter({ visible: true }).last();
  report.submit = clean(await submit.innerText());
  await submit.click();
  await notice(page, 'Llegada registrada').waitFor({ timeout: 90_000 });
  report.messages = await messages(page);
  await settle(page);
}

test('admission registers the first arrival, and it is only one', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'admision', 'first-arrival', async ({ page, admin, report }) => {
    await registerArrival(page, 'médico general', 'first-arrival', report);
    const { patient, general } = readPatients();
    const care = await readCare(admin, patient);
    report.care = care;
    expect(care.visits, 'one visit').toHaveLength(1);
    expect(care.links).toEqual([general]);
    expect(inQueues(care)).toEqual([queues.triage]);
    expect(care.statuses).toEqual({ general: 'CheckedIn', nutrition: 'Scheduled' });
  });
});

/** The queues of today, with the patient in sight. */
async function openQueues(page: Page, report: Entry) {
  await page.goto(`${spa}/home/service-queues`);
  const row = rowWith(page, 'Doscitas');
  if (!(await row.waitFor({ timeout: 90_000 }).then(() => true, () => false))) report.queues = clean(await page.locator('main').last().innerText());
  await settle(page);
  return row;
}

/** Fills the vital signs of a patient who waits for the triage, and saves them. */
async function measure(page: Page, row: Locator, temperature: string, file: string) {
  await row.getByRole('button', { name: 'Realizar triaje' }).click();
  const field = (name: string) => page.locator(`[id$="-${name}"]`).filter({ visible: true }).first();
  await field('temperature').waitFor({ timeout: 60_000 });
  await settle(page);
  const values = {
    temperature, systolicBloodPressure: '112', diastolicBloodPressure: '72', pulse: '78', respiratoryRate: '16', oxygenSaturation: '98',
    weight: '61', height: '157',
  };
  for (const [name, value] of Object.entries(values)) await field(name).fill(value);
  await shot(page, file, true);
  await page.getByRole('button', { name: 'Guardar y cerrar' }).click();
}

test('the nurse of triage measures the vital signs and the patient goes to the queue of the appointment', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'triaje', 'triage', async ({ page, admin, report }) => {
    const row = await openQueues(page, report);
    report.row = clean(await row.innerText());
    await checkLayout(page, 'queues', 'main');
    await measure(page, row, '36.8', 'triage-vitals');
    await notice(page, /Triaje realizado|Pase sin confirmar|Derivación detenida/).waitFor({ timeout: 90_000 });
    report.messages = await messages(page);
    await settle(page);
    await shot(page, 'triage-done', true);
    const care = await readCare(admin, readPatients().patient);
    report.care = care;
    expect(care.triages, 'one triage').toHaveLength(1);
    expect(inQueues(care), 'one place, in the queue of the doctor').toEqual([queues.general]);
  });
});

test('the second arrival of the day shares the visit', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'admision', 'second-arrival', async ({ page, admin, report }) => {
    const { patient, general, nutrition } = readPatients();
    // The doctor has finished: the patient leaves that queue and keeps the visit.
    const [{ uuid }] = (await readCare(admin, patient)).queueEntries;
    await json(admin, `queue-entry/${uuid}`, { endedAt: new Date().toISOString().replace('Z', '+0000') });
    await registerArrival(page, 'nutricionista', 'second-arrival', report);
    const care = await readCare(admin, patient);
    report.care = care;
    expect(care.visits, 'the same visit').toHaveLength(1);
    expect([...care.links].sort()).toEqual([general, nutrition].sort());
    expect(inQueues(care)).toEqual([queues.triage]);
    expect(care.statuses.nutrition).toBe('CheckedIn');
  });
});

test('the second arrival has its own triage, and goes to the queue of its appointment', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'triaje', 'second-triage', async ({ page, admin, report }) => {
    const row = await openQueues(page, report);
    report.row = clean(await row.innerText());
    await shot(page, 'second-triage-before', true);
    expect.soft(report.row, 'the triage of the first arrival does not count').toContain('Triaje pendiente');
    const sent: string[] = [];
    page.on('request', request => { if (/queue-entry\/transition/.test(request.url())) sent.push(request.url()); });
    await measure(page, row, '37.4', 'second-triage-vitals');
    await notice(page, /Triaje realizado|Pase sin confirmar|Derivación detenida/).waitFor({ timeout: 90_000 });
    report.messages = await messages(page);
    await settle(page);
    report.rowAfter = clean(await rowWith(page, 'Doscitas').innerText());
    await shot(page, 'second-triage-after', true);
    const care = await readCare(admin, readPatients().patient);
    report.care = care;
    report.sent = sent.length;
    expect(care.triages, 'one triage for each arrival').toHaveLength(2);
    expect(inQueues(care), 'the queue of nutrition').toEqual([queues.nutrition]);
    expect(sent.length, 'sent once').toBe(1);
    expect.soft(report.rowAfter, 'outside the queue of triage it is done').toContain('Triaje realizado');
  });
});

test('a past diagnosis is called so, and says where it stays', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'medico', 'past-diagnosis', async ({ page, report }) => {
    const { patient } = readPatients();
    await page.goto(`${spa}/patient/${patient}/chart/Antecedentes`);
    const add = page.getByRole('button', { name: /^(Agregar|Añadir|Registrar)/ }).filter({ visible: true });
    await add.first().waitFor({ timeout: 90_000 });
    await settle(page);
    const text = clean(await page.locator('main').last().innerText());
    report.page = text.slice(0, 1500);
    report.buttons = (await add.allInnerTexts()).map(clean);
    await shot(page, 'antecedents', true);
    expect.soft(text, 'the old name is gone').not.toMatch(/diagn[oó]sticos? definitivos?/i);
    const past = page.getByRole('radio', { name: 'Diagnóstico pasado' });
    for (let index = 0; index < await add.count(); index += 1) {
      await add.nth(index).click();
      if (await past.first().waitFor({ timeout: 8_000 }).then(() => true, () => false)) break;
    }
    await past.first().waitFor({ timeout: 5_000 });
    const form = page.locator('form').filter({ has: past }).last();
    report.form = clean(await form.innerText());
    if (!(await past.first().isChecked()) && (await past.first().isEnabled())) await form.locator('label').filter({ hasText: 'Diagnóstico pasado' }).click();
    const warning = form.getByText('Este registro quedará en Diagnósticos pasados');
    await form.locator('label').filter({ hasText: /^Activa$/ }).click();
    await expect.soft(warning).toBeVisible();
    report.formWithNotice = clean(await form.innerText());
    await checkLayout(page, 'past-diagnosis', 'form');
    // A diagnosis that is over is saved without the warning, and is read among the past ones.
    await form.locator('label').filter({ hasText: /^Inactiva$/ }).click();
    await expect.soft(warning).toHaveCount(0);
    await form.getByRole('combobox', { name: /^Antecedente/ }).fill('neumon');
    const option = page.getByRole('option').filter({ visible: true }).first();
    await option.waitFor({ timeout: 60_000 });
    const chosen = clean(await option.innerText());
    report.chosen = chosen;
    await option.click();
    await page.getByRole('button', { name: 'Guardar y cerrar' }).filter({ visible: true }).last().click();
    await notice(page, /Antecedente guardado|No se pudo guardar/).waitFor({ timeout: 60_000 });
    report.messages = await messages(page);
    await settle(page);
    await shot(page, 'past-diagnosis-saved', true);
    report.saved = clean(await page.locator('main').last().innerText()).slice(0, 1500);
    expect.soft(report.saved, 'the antecedent that was saved').toContain(chosen);
    await page.goto(`${spa}/patient/${patient}/chart/Patient Summary`);
    await page.getByText('Diagnósticos pasados').filter({ visible: true }).first().waitFor({ timeout: 60_000 }).catch(() => undefined);
    await settle(page);
    report.summary = clean(await page.locator('main').last().innerText()).slice(0, 2500);
    await shot(page, 'past-diagnosis-summary', true);
    expect(fixture.mode).toBe('local');
    expect(readState().users.medico).toBeTruthy();
  });
});
