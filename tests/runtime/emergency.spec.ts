import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

import {
  clean, createPatient, dialog, hoursAgo, json, messages, notifications, readPatient, readRow, rest, rowWith, settle, spa, staffSuite,
  type Entry,
} from './staff';

// The emergency service, from the arrival of a patient to the exit, as the staff who work there.
// Everybody is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('emergencia', process.env.EMERGENCY_OUTPUT!);
const patientsPath = path.join(process.env.SMOKE_STATE!, 'emergencia-pacientes.json');
const readPatients = (): Record<string, string> => JSON.parse(fs.readFileSync(patientsPath, 'utf8'));
/** The number of the patient who arrived alone and went straight to the attention. */
const readNumberOfAlone = () => JSON.parse(fs.readFileSync(path.join(process.env.EMERGENCY_OUTPUT!, 'arrival-alone.json'), 'utf8')).number as string;

const emergencyLocation = '35d2234e-129a-4c40-abb2-1ae0b2400003';
const emergencyVisitType = 'c2a1d3e2-4b8f-4326-94d9-7f6c9a1b7c98';
const outpatientVisitType = 'b1f0e8a1-9c5d-4f0e-8892-81f3140fbc09';
const attentionEncounterType = '1b70fe57-92c1-4e35-87f7-13d0e04ff12f';
const queues = {
  general: 'b8c9d0e1-f2a3-44b5-c6d7-e8f9a0b1c2d3',
  triage: 'b1c5bb01-d78f-4f7e-b66d-b8bfe6887cf0',
  attention: 'ebd44a3d-9ecd-47a0-aa49-1279386b3ffe',
};
const waiting = '51ae5e4d-b72b-4912-bf31-a17efb690aeb';
const urgency = '89f8fab4-37ab-48bc-a84c-5da98a15b985';
const attributes = {
  identification: '787f1ea9-1792-45e5-9076-699b1a0638cb',
  communication: 'ee0fb3c8-0432-4035-97c1-e2315d347310',
  responsibleType: '0f2f2f40-c978-491f-8931-8febaafeec84',
};
const documentOfRosalia = '45678921';

/** The visits of a patient, the last one first, and what is open in the queues. */
async function readCare(admin: APIRequestContext, patient: string) {
  const visits = (await json(admin, `visit?patient=${patient}&includeInactive=true&v=custom:(uuid,startDatetime,stopDatetime,` +
    'visitType:(uuid,display),location:(uuid,display),attributes:(attributeType:(display),value))')).results;
  const queueEntries = (await json(admin, `queue-entry?patient=${patient}&isEnded=false&v=custom:(uuid,queue:(uuid,display),` +
    'status:(display),priority:(display),priorityComment,startedAt)')).results;
  const notes = (await json(admin, `encounter?patient=${patient}&encounterType=${attentionEncounterType}&v=custom:(uuid,encounterDatetime,visit:(uuid),` +
    'encounterProviders:(provider:(uuid)),obs:(concept:(uuid,display),value),' +
    'diagnoses:(rank,certainty,diagnosis:(coded:(uuid,display))))')).results;
  return { notes, queueEntries, visits };
}

/** A patient who is already waiting for the triage. */
async function addToQueue(api: APIRequestContext, patient: string, queue: string, priority: string) {
  const visit = await json(api, 'visit', { patient, visitType: emergencyVisitType, location: emergencyLocation, startDatetime: hoursAgo(0.5) });
  await json(api, 'visit-queue-entry', {
    visit: { uuid: visit.uuid },
    queueEntry: {
      status: { uuid: waiting }, priority: { uuid: priority }, queue: { uuid: queue }, patient: { uuid: patient }, startedAt: hoursAgo(0.4),
    },
  });
}

test('prepare the staff and the patients', async ({ context }) => {
  test.setTimeout(400_000);
  const api = context.request;
  const { location } = await prepareStaff(api, {
    emergencia: ['SIHSALUS Login', 'Provider', 'Personal de Emergencia'],
    medico: ['SIHSALUS Login', 'Provider', 'Personal de Emergencia', 'SIHSALUS Consulta Externa'],
  }, {
    // Without the first the server does not generate the medical record number and nobody can be registered.
    // Without the second it answers 500 when it reads the vital signs and without the third, when it makes the label.
    emergencia: ['Edit Patient Identifiers', 'Get Concept Sources', 'App: Can generate a Patient Identity Sticker'],
  });
  const eightMonthsAgo = new Date(Date.now() - 245 * 86_400_000).toISOString().slice(0, 10);
  const patients = {
    triage: await createPatient(api, location, { gender: 'F', birthdate: '1984-03-02' }, { givenName: 'Rosalia', familyName: 'Triaje', familyName2: 'Sintetica' }, documentOfRosalia),
    infant: await createPatient(api, location, { gender: 'M', birthdate: eightMonthsAgo }, { givenName: 'Mateo', familyName: 'Lactante', familyName2: 'Sintetico' }),
    direct: await createPatient(api, location, { gender: 'M', birthdate: '1966-05-20' }, { givenName: 'Julian', familyName: 'Directo', familyName2: 'Sintetico' }),
    elsewhere: await createPatient(api, location, { gender: 'F', birthdate: '1975-09-09' }, { givenName: 'Carmela', familyName: 'Consulta', familyName2: 'Sintetica' }),
    general: await createPatient(api, location, { gender: 'F', birthdate: '1999-12-01' }, { givenName: 'Noralia', familyName: 'General', familyName2: 'Sintetica' }),
  };
  fs.writeFileSync(patientsPath, JSON.stringify(patients));

  await addToQueue(api, patients.infant, queues.triage, urgency);
  await json(api, 'visit', { patient: patients.elsewhere, visitType: outpatientVisitType, location, startDatetime: hoursAgo(2) });
  // Some patients arrive through the general queue of the service, which has its own priorities.
  const general = await json(api, `queue/${queues.general}?v=custom:(uuid,display,allowedPriorities:(uuid,display),allowedStatuses:(uuid,display))`);
  await addToQueue(api, patients.general, queues.general, general.allowedPriorities[0].uuid);
  save('prepared', { general, patients });
});

// ---------- Arrival ----------
const openList = async (page: Page, where = 'emergency') => {
  await page.goto(`${spa}/${where}`);
  await page.getByRole('heading', { name: 'Pacientes', exact: true }).waitFor({ timeout: 90_000 });
  await settle(page);
};
/** The one of the page: the top bar has another button with the same name, which opens the form of Admission. */
const addPatient = (page: Page) => page.locator('main').getByRole('button', { name: 'Agregar paciente' }).first();
const openIntake = async (page: Page) => {
  await openList(page);
  await addPatient(page).click();
  await page.getByText('Registro rápido de emergencias').waitFor();
};
const notice = (page: Page, text: string | RegExp) => page.locator(notifications).filter({ hasText: text }).first();
/** The button of a patient in the list: what has to be done next. */
const nextStep = (page: Page, patient: string, step: string) => rowWith(page, patient).getByRole('button', { name: step, exact: true });
const chooseFromMenu = async (page: Page, patient: string, option: string) => {
  await rowWith(page, patient).getByRole('button', { name: /^Más acciones/ }).click();
  await page.getByRole('menuitem', { name: option, exact: true }).click();
};

const arrivals = {
  emergency: { option: 'Ingresa con Prioridad I.', send: 'Enviar a atención inmediata', result: 'Paciente enviado a atención inmediata' },
  urgency: { option: 'Su prioridad se asigna en el triaje.', send: 'Enviar a cola de triaje', result: 'Paciente agregado a la cola de triaje' },
};
/** The radio itself is hidden: people press its text. */
const chooseArrival = (page: Page, kind: keyof typeof arrivals) => page.locator('label').filter({ hasText: arrivals[kind].option }).click();
async function sendToQueue(page: Page, kind: keyof typeof arrivals) {
  await chooseArrival(page, kind);
  await page.getByRole('button', { name: arrivals[kind].send }).click();
}
/** What the staff read once the patient is in the list, which has to change by itself. */
async function readConfirmation(page: Page, file: string, kind: keyof typeof arrivals) {
  const confirmation = notice(page, arrivals[kind].result).locator('xpath=..');
  await confirmation.waitFor({ timeout: 60_000 });
  const text = clean(await confirmation.innerText());
  await shot(page, `${file}-confirmation`);
  await page.getByRole('button', { name: 'Cerrar y volver a la cola' }).click();
  return text;
}

test('emergency registers a patient nobody can identify with the mother', async ({ browser }) => {
  test.setTimeout(500_000);
  await asStaff(browser, 'emergencia', 'arrival-unidentified', async ({ page, admin, report }) => {
    await openIntake(page);
    await checkLayout(page, 'arrival-search', 'body');
    await page.getByRole('button', { name: 'Sin identificar o sin poder comunicarse' }).click();
    await page.locator('#gender-unknown').selectOption({ label: 'Masculino' });
    await page.locator('#yearsEstimated').fill('30');
    report.communicationOptions = (await page.locator('#communicationCondition option').allInnerTexts()).map(clean);
    report.responsibleOptions = (await page.locator('#responsibleType option').allInnerTexts()).map(clean);
    await page.locator('#communicationCondition').selectOption({ label: 'Inconsciente' });
    await page.locator('#responsibleType').selectOption({ label: 'Madre' });
    await page.locator('#companionName').fill('Delia Sintetica Ficticia');
    await page.locator('#companionAge').fill('55');
    await checkLayout(page, 'arrival-unidentified', 'body');
    await page.getByRole('button', { name: 'Registrar paciente', exact: true }).click();

    // Nobody decides the priority without a person choosing it.
    await page.getByRole('button', { name: 'Registrar ingreso', exact: true }).click({ timeout: 60_000 });
    await page.getByText('Elija una opción.', { exact: true }).filter({ visible: true }).first().waitFor();
    report.messagesAfterSaving = await messages(page);
    await checkLayout(page, 'arrival-priority', 'body');
    await sendToQueue(page, 'urgency');
    report.confirmation = await readConfirmation(page, 'arrival-unidentified', 'urgency');
    const number = /Historia Clínica\W+(\w+)/.exec(report.confirmation as string)?.[1] ?? '';
    report.number = number;
    report.row = await readRow(page, number);
    expect.soft(JSON.stringify(report.row)).toContain('Espera triaje');

    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.attribute(attributes.identification), 'identification status').toMatch(/no identificado/i);
    expect.soft(saved.attribute(attributes.communication), 'communication').toMatch(/inconsciente/i);
    expect.soft(saved.attribute(attributes.responsibleType), 'type of responsible person').toMatch(/madre/i);
    expect.soft(saved.patient.identifiers).toHaveLength(1);
    expect.soft(saved.patient.person.addresses ?? []).toEqual([]);
    const { visits } = await readCare(admin, saved.uuid);
    report.visits = visits;
    expect.soft(JSON.stringify(visits), 'without permission to link her, the visit keeps the mother').toContain('Delia Sintetica Ficticia');
  });
});

test('emergency registers someone who arrived alone and needs attention now', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'emergencia', 'arrival-alone', async ({ page, admin, report }) => {
    await openIntake(page);
    await page.getByRole('button', { name: 'Registrar nuevo paciente' }).click();
    await page.locator('#identifier').fill('45678914');
    await page.locator('#familyName').fill('Solitario');
    await page.locator('#givenName').fill('Efrain');
    await page.locator('#gender').selectOption({ label: 'Masculino' });
    await page.getByRole('tab', { name: 'No', exact: true }).first().click();
    await page.locator('#gender-unknown').selectOption({ label: 'Masculino' });
    await page.locator('#yearsEstimated').fill('60');
    await page.locator('#communicationCondition').selectOption({ index: 2 });
    await page.locator('#responsibleType').selectOption({ label: 'Llegó sin acompañante' });
    await expect.soft(page.locator('#companionName')).toHaveCount(0);
    await page.getByRole('button', { name: 'Registrar paciente', exact: true }).click();
    await page.getByRole('button', { name: 'Registrar ingreso', exact: true }).waitFor({ timeout: 60_000 });
    await sendToQueue(page, 'emergency');
    report.confirmation = await readConfirmation(page, 'arrival-alone', 'emergency');
    const number = /Historia Clínica\W+(\w+)/.exec(report.confirmation as string)?.[1] ?? '';
    report.number = number;
    report.row = await readRow(page, number);
    expect.soft(JSON.stringify(report.row)).toContain('En atención');
    expect.soft(JSON.stringify(report.row)).toContain('Prioridad I');
    const saved = await readPatient(admin, number);
    report.saved = saved;
    expect.soft(saved.patient.identifiers, 'the document typed before is not of this patient').toHaveLength(1);
    expect.soft(saved.attribute(attributes.responsibleType)).toBeTruthy();
    expect.soft(JSON.stringify(saved.patient)).not.toMatch(/Solitario|45678914/);
  });
});

test('emergency finds a patient with the keyboard', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'emergencia', 'arrival-keyboard', async ({ page, admin, report }) => {
    await openIntake(page);
    await page.locator('#patient-search').fill(documentOfRosalia);
    const result = page.locator('ul li button').filter({ hasText: /Rosalia/i }).first();
    await result.waitFor({ timeout: 60_000 });
    report.result = clean(await result.innerText());
    await checkLayout(page, 'arrival-results', 'body');
    await page.locator('#patient-search').focus();
    let reached = false;
    for (let step = 0; step < 12 && !reached; step += 1) {
      await page.keyboard.press('Tab');
      reached = await result.evaluate(button => document.activeElement === button);
    }
    expect.soft(reached, 'the result is reached with Tab').toBe(true);
    await shot(page, 'arrival-keyboard-focus');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Cambiar', exact: true }).first().waitFor();
    await sendToQueue(page, 'urgency');
    report.confirmation = await readConfirmation(page, 'arrival-keyboard', 'urgency');
    report.row = await readRow(page, 'Rosalia');
    expect.soft(JSON.stringify(report.row)).toContain('Espera triaje');
    report.care = await readCare(admin, readPatients().triage);
    expect.soft((report.care as any).queueEntries.map((entry: any) => entry.queue.uuid)).toEqual([queues.triage]);
  });
});

test('a patient with a visit open in another service', async ({ browser }) => {
  test.setTimeout(400_000);
  await asStaff(browser, 'emergencia', 'arrival-other-visit', async ({ page, admin, report }) => {
    const patient = readPatients().elsewhere;
    await openIntake(page);
    await page.locator('#patient-search').fill('Carmela Consulta');
    await page.locator('ul li button').filter({ hasText: /Carmela/i }).first().click({ timeout: 60_000 });
    await sendToQueue(page, 'urgency');
    const question = dialog(page).filter({ hasText: 'El paciente tiene otra visita abierta' });
    await question.waitFor({ timeout: 60_000 });
    report.question = clean(await question.innerText());
    expect.soft(report.question).toContain('Atención Ambulatoria');
    await checkLayout(page, 'arrival-other-visit', '.cds--modal-container');
    await question.getByRole('button', { name: 'Cancelar', exact: true }).click();
    await settle(page);
    const before = await readCare(admin, patient);
    expect.soft(before.visits.filter((visit: any) => !visit.stopDatetime).map((visit: any) => visit.visitType.uuid), 'nothing changes').toEqual([outpatientVisitType]);
    await page.getByRole('button', { name: arrivals.urgency.send }).click();
    await question.getByRole('button', { name: 'Cerrar visita y continuar' }).click();
    report.confirmation = await readConfirmation(page, 'arrival-other-visit', 'urgency');
    const after = await readCare(admin, patient);
    report.after = after;
    expect.soft(after.visits.filter((visit: any) => !visit.stopDatetime).map((visit: any) => visit.visitType.uuid)).toEqual([emergencyVisitType]);
    expect.soft(after.visits).toHaveLength(2);
    report.row = await readRow(page, 'Carmela');
  });
});

// ---------- Triage ----------
/** Fills in the vital signs of triage and saves them. */
async function recordTriage(page: Page, patient: string, values: Record<string, string>, file: string) {
  await nextStep(page, patient, 'Iniciar triaje').click();
  await dialog(page).getByRole('button', { name: 'Iniciar triaje' }).click();
  const field = (name: string) => page.locator(`[id$="-${name}"]`).filter({ visible: true }).first();
  await field('temperature').waitFor({ timeout: 60_000 });
  await settle(page);
  await checkLayout(page, `${file}-vitals`, 'body');
  for (const [name, value] of Object.entries(values)) await field(name).fill(value);
  for (const [name, label] of [['glasgowEyeOpening', /^4/], ['glasgowVerbalResponse', /^5/], ['glasgowMotorResponse', /^6/]] as const) {
    const options = await field(name).locator('option').allInnerTexts();
    await field(name).selectOption({ label: options.find(option => label.test(option)) });
  }
  await shot(page, `${file}-vitals-filled`, true);
  await page.getByRole('button', { name: 'Guardar y cerrar' }).click();
  await notice(page, 'Signos vitales').waitFor({ timeout: 60_000 });
  // The priority is asked for without looking for the patient again.
  await dialog(page).getByText('Asignar prioridad').first().waitFor();
  await settle(page);
}

test('triage measures the vital signs and gives a priority', async ({ browser }) => {
  test.setTimeout(700_000);
  await asStaff(browser, 'emergencia', 'triage', async ({ page, admin, report }) => {
    await openList(page);
    await recordTriage(page, 'Rosalia', {
      temperature: '38.4', systolicBloodPressure: '108', diastolicBloodPressure: '70', pulse: '104', respiratoryRate: '22', oxygenSaturation: '94',
      weight: '62', height: '158',
    }, 'triage');
    const priority = dialog(page);
    report.suggestion = clean(await priority.innerText());
    expect.soft(report.suggestion).toContain('Se sugiere Prioridad II');
    expect.soft(report.suggestion, 'and says why').toContain('NEWS2: 6');
    expect.soft(report.suggestion, 'next to the vital signs').toContain('Escala de Glasgow');
    await priority.getByRole('button', { name: 'Enviar a atención' }).click();
    await priority.getByText('Escriba el motivo de consulta.').waitFor();
    await checkLayout(page, 'triage-priority', '.cds--modal-container');

    const reason = priority.getByRole('textbox', { name: 'Motivo de consulta' });
    await reason.fill('dolor torac');
    const problems = priority.getByRole('list', { name: 'Problemas que coinciden' }).getByRole('button');
    report.problems = (await problems.allInnerTexts()).map(clean);
    await shot(page, 'triage-problems');
    await problems.filter({ hasText: 'de tipo muscular' }).click();
    // Less urgent than what the vital signs say: it needs a reason.
    await priority.locator('label').filter({ hasText: 'Prioridad III' }).click();
    const explanation = priority.getByRole('textbox', { name: '¿Por qué elige una prioridad menos urgente?' });
    await explanation.waitFor();
    await priority.locator('label').filter({ hasText: /Prioridad II(?!I)/ }).click();
    await expect.soft(explanation).toHaveCount(0);
    await priority.getByRole('button', { name: 'Enviar a atención' }).click();
    await notice(page, 'Paciente enviado a atención con prioridad II').waitFor();
    await expect.soft(rowWith(page, 'Rosalia')).toContainText('Prioridad II', { timeout: 10_000 });
    report.row = await readRow(page, 'Rosalia');
    for (const text of ['Espera atención', 'Prioridad II', 'Dolor torácico de tipo muscular, sin características anginosas']) {
      expect.soft(JSON.stringify(report.row), `the list says ${text}`).toContain(text);
    }
    report.care = await readCare(admin, readPatients().triage);
    expect.soft((report.care as any).queueEntries.map((entry: any) => entry.queue.uuid), 'one place in the queues').toEqual([queues.attention]);
  });
});

test('a healthy infant is not taken for a serious patient', async ({ browser }) => {
  test.setTimeout(500_000);
  await asStaff(browser, 'emergencia', 'triage-infant', async ({ page, report }) => {
    await openList(page);
    await recordTriage(page, 'Mateo', { temperature: '37.1', pulse: '130', respiratoryRate: '36', oxygenSaturation: '97', weight: '8.6', height: '70' }, 'triage-infant');
    const priority = dialog(page);
    report.suggestion = clean(await priority.innerText());
    expect.soft(report.suggestion, 'with the scale of adults it would be Prioridad I').toContain('Sin prioridad sugerida');
    await priority.getByRole('textbox', { name: 'Motivo de consulta' }).fill('Tos desde ayer');
    await priority.getByRole('button', { name: 'Enviar a atención' }).click();
    await priority.getByText('Elija una prioridad.').waitFor();
    await priority.locator('label').filter({ hasText: 'Prioridad V' }).click();
    await priority.getByRole('button', { name: 'Enviar a atención' }).click();
    await notice(page, 'Paciente enviado a atención con prioridad V').waitFor();
    // Long before the refresh of every 30 seconds.
    await expect.soft(rowWith(page, 'Mateo')).toContainText('Prioridad V', { timeout: 10_000 });
    report.row = await readRow(page, 'Mateo');
  });
});

// ---------- Attention ----------
const writeNote = async (page: Page, texts: Record<string, string>) => {
  for (const [name, text] of Object.entries(texts)) await page.locator(`#emergency-note-${name}`).fill(text);
};
const requirements = async (page: Page) =>
  (await page.locator('.cds--form-requirement').filter({ visible: true }).allInnerTexts()).map(clean).filter(Boolean);
const firstNote = {
  illnessDuration: 'Dos días', symptoms: 'Dolor en el pecho al respirar y fiebre', history: 'Niega',
  physicalExam: 'Crépitos en la base derecha. Sin edemas.', treatment: 'Paracetamol 1 g y oxígeno por cánula',
};
/** The person who wrote each note is who was signed in. */
const authorsOf = (notes: any[]) => [...new Set(notes.flatMap(note => note.encounterProviders.map((item: any) => item.provider.uuid)))];

test('the staff of emergency write the attention, an evolution and the exit', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'emergencia', 'attention', async ({ page, admin, report }) => {
    const patient = readPatients().triage;
    await openList(page);
    await nextStep(page, 'Rosalia', 'Atender').click();
    await dialog(page).getByRole('button', { name: 'Atender', exact: true }).click();
    const saveNote = page.getByRole('button', { name: 'Guardar nota', exact: true });
    await saveNote.waitFor({ timeout: 60_000 });
    await settle(page);
    report.form = clean(await page.locator('form').filter({ has: saveNote }).innerText());
    expect.soft(report.form, 'the vital signs of the triage are in sight').toContain('38.4');
    expect.soft(report.form).not.toContain('No se pudo mostrar esta información');
    report.reason = await page.locator('#emergency-note-visitReason').inputValue();
    expect.soft(report.reason, 'the reason of the triage comes with the patient').toContain('Dolor torácico de tipo muscular, sin características anginosas');
    await saveNote.click();
    await page.getByText('Escriba el tiempo de enfermedad.').waitFor();
    report.required = await requirements(page);
    await checkLayout(page, 'attention-first-note', 'body');
    await writeNote(page, { ...firstNote, diagnoses: 'Neumonía adquirida en la comunidad' });
    await saveNote.click();
    await notice(page, 'Nota guardada').waitFor();
    report.row = await readRow(page, 'Rosalia');
    expect.soft(JSON.stringify(report.row)).toContain('En atención');

    // The connection fails right after the server saves the evolution: it must not be saved twice.
    let isAnswerLost = false;
    await page.route(url => url.pathname === `${rest}/encounter`, async route => {
      if (route.request().method() !== 'POST' || isAnswerLost) return route.fallback();
      isAnswerLost = true;
      await route.fetch();
      return route.abort();
    });
    await nextStep(page, 'Rosalia', 'Evolución o salida').click();
    await page.locator('#emergency-note-subjective').waitFor();
    await settle(page);
    const previousNote = page.getByRole('region', { name: 'Notas anteriores' }).getByRole('button').first();
    await previousNote.click();
    await page.waitForTimeout(800);
    report.previousNote = clean(await page.getByRole('region', { name: 'Notas anteriores' }).innerText());
    expect.soft(report.previousNote).toContain('Perfil emergencia');
    expect.soft(report.previousNote).toContain(firstNote.physicalExam);
    await checkLayout(page, 'attention-evolution', 'body');
    await writeNote(page, { subjective: 'Refiere menos dolor' });
    await saveNote.click();
    await notice(page, 'Nota guardada').waitFor();
    expect.soft(isAnswerLost, 'the answer of the server was lost').toBe(true);
    const during = await readCare(admin, patient);
    expect.soft(during.notes, 'one attention and one evolution').toHaveLength(2);
    expect.soft(during.visits[0].stopDatetime, 'the patient is still in emergency').toBeNull();

    // The exit.
    await nextStep(page, 'Rosalia', 'Evolución o salida').click();
    await page.locator('#emergency-note-objective').waitFor();
    await writeNote(page, { objective: 'Saturación 97 %, sin fiebre' });
    await page.locator('label').filter({ hasText: 'Sale de emergencia' }).click();
    const recordExit = page.getByRole('button', { name: 'Guardar y dar salida' });
    await recordExit.click();
    await page.getByText('Elija el destino.').waitFor();
    report.destinations = (await page.locator('#emergency-note-destination option').allInnerTexts()).map(clean);
    await page.locator('#emergency-note-destination').selectOption({ label: 'Alta médica' });
    await page.locator('#emergency-note-condition').selectOption({ label: 'Mejorada' });
    await recordExit.click();
    await page.getByText('Escriba las indicaciones de alta.').waitFor();
    await checkLayout(page, 'attention-exit', 'body');
    await writeNote(page, { dischargeInstructions: 'Amoxicilina cada 8 horas por 7 días. Volver si hay falta de aire.' });
    await recordExit.click();
    await notice(page, 'Salida registrada').waitFor();
    await expect.soft(rowWith(page, 'Rosalia'), 'the patient leaves the list').toHaveCount(0);

    const care = await readCare(admin, patient);
    report.care = care;
    expect.soft(care.notes).toHaveLength(3);
    expect.soft(care.queueEntries).toEqual([]);
    expect.soft(care.visits[0].stopDatetime, 'the visit ends').toBeTruthy();
    expect.soft(authorsOf(care.notes)).toEqual([readState().users.emergencia.provider]);
    expect.soft(JSON.stringify(care.notes)).toContain('Neumonía adquirida en la comunidad');
    expect.soft(JSON.stringify(care.notes)).toContain('Alta médica');
  }, { serviceWorkers: 'block' });
});

test('a doctor attends an emergency and codes the diagnoses', async ({ browser }) => {
  test.setTimeout(900_000);
  await asStaff(browser, 'medico', 'attention-doctor', async ({ page, admin, report }) => {
    const patient = readPatients().direct;
    await openIntake(page);
    await page.locator('#patient-search').fill('Julian Directo');
    await page.locator('ul li button').filter({ hasText: /Julian/i }).first().click({ timeout: 60_000 });
    await sendToQueue(page, 'emergency');
    report.confirmation = await readConfirmation(page, 'attention-doctor', 'emergency');
    await nextStep(page, 'Julian', 'Registrar atención').click();
    const search = page.getByRole('textbox', { name: 'Buscar diagnóstico' });
    await search.waitFor({ timeout: 60_000 });
    await settle(page);
    const matches = page.getByRole('list', { name: 'Diagnósticos que coinciden' }).getByRole('button');
    const searches: Entry = {};
    report.searches = searches;
    for (const text of ['neumon', 'J18', 'hipertens']) {
      await search.fill(text);
      await matches.first().waitFor({ timeout: 60_000 });
      await page.waitForTimeout(1500);
      searches[text] = (await matches.allInnerTexts()).map(clean);
    }
    await checkLayout(page, 'attention-diagnosis-search', 'body');
    await matches.first().click();
    await search.fill('J18');
    await matches.filter({ hasText: /J18/ }).first().click();
    const chosen = page.getByRole('list', { name: 'Diagnósticos elegidos' });
    await chosen.getByRole('button', { name: /^Hacer principal/ }).click();
    await chosen.getByRole('combobox').first().selectOption({ label: 'Definitivo' });
    report.chosen = (await chosen.getByRole('listitem').allInnerTexts()).map(clean);
    expect.soft((report.chosen as string[])[0]).toContain('J18');
    await writeNote(page, { ...firstNote, visitReason: 'Falta de aire' });
    await checkLayout(page, 'attention-coded-diagnoses', 'body');

    // Another patient is opened by mistake: what is written stays with its patient.
    await nextStep(page, readNumberOfAlone(), 'Registrar atención').click();
    const question = dialog(page).filter({ hasText: 'Cerrar espacios de trabajo' });
    await question.waitFor();
    report.question = clean(await question.innerText());
    await question.getByRole('button', { name: 'Cancelar', exact: true }).click();
    expect.soft(await page.locator('#emergency-note-visitReason').inputValue()).toBe('Falta de aire');
    await page.getByRole('button', { name: 'Guardar nota', exact: true }).click();
    await notice(page, 'Nota guardada').waitFor();

    // The exit to a hospital bed, with the same diagnoses.
    await nextStep(page, 'Julian', 'Evolución o salida').click();
    await page.locator('#emergency-note-subjective').waitFor();
    await settle(page);
    report.offeredDiagnoses = (await chosen.getByRole('listitem').allInnerTexts()).map(clean);
    expect.soft(report.offeredDiagnoses, 'the diagnoses of the first note').toEqual(report.chosen);
    await writeNote(page, { subjective: 'Sigue con falta de aire', treatment: 'Ceftriaxona 2 g' });
    await page.locator('label').filter({ hasText: 'Sale de emergencia' }).click();
    await page.locator('#emergency-note-destination').selectOption({ label: 'Hospitalización' });
    await expect.soft(page.locator('#emergency-note-condition'), 'only a discharge has a condition').toHaveCount(0);
    await page.getByRole('button', { name: 'Guardar y dar salida' }).click();
    await notice(page, 'Salida registrada').waitFor();
    const care = await readCare(admin, patient);
    report.care = care;
    expect.soft(authorsOf(care.notes)).toEqual([readState().users.medico.provider]);
    const diagnoses = care.notes.flatMap((note: any) => note.diagnoses);
    expect.soft(diagnoses, 'two diagnoses, written once').toHaveLength(2);
    expect.soft(diagnoses.every((item: any) => item.diagnosis.coded?.uuid), 'both with their code').toBe(true);
    expect.soft(care.queueEntries).toEqual([]);

    await page.goto(`${spa}/patient/${patient}/chart/Visits`);
    await page.getByText('Falta de aire').first().waitFor({ timeout: 90_000 }).catch(() => undefined);
    await settle(page);
    report.chart = clean(await page.locator('main').first().innerText()).slice(0, 2500);
    await shot(page, 'attention-in-the-chart', true);
  });
});

// ---------- List ----------
async function countEntries(admin: APIRequestContext) {
  return (await json(admin, `queue-entry?location=${emergencyLocation}&isEnded=false&v=custom:(uuid)&limit=200`)).results.length;
}

test('the list has everybody and each patient can be found and moved', async ({ browser }) => {
  test.setTimeout(700_000);
  await asStaff(browser, 'emergencia', 'list', async ({ page, admin, report }) => {
    const patients = page.getByRole('row').filter({ has: page.getByRole('cell') });
    await page.goto(`${spa}/home`);
    // Somebody was looking at another service in Colas de servicio.
    await page.evaluate(location => {
      sessionStorage.setItem('queueLocationUuid', location);
      sessionStorage.setItem('queueLocationName', 'Otra UPSS');
      sessionStorage.setItem('queueServiceUuid', '00000000-0000-4000-8000-000000000000');
    }, readState().location);
    await openList(page, 'home/emergency');
    const expected = await countEntries(admin);
    report.expected = expected;
    await expect.soft(patients, 'the choices made in other pages do not hide anybody').toHaveCount(expected);
    report.rows = (await patients.allInnerTexts()).map(clean);
    report.summary = (await page.getByRole('list', { name: 'Pacientes por prioridad' }).allInnerTexts()).map(clean);
    report.tabs = (await page.getByRole('tab').allInnerTexts()).map(clean);
    report.general = await readRow(page, 'Noralia');
    await checkLayout(page, 'list');

    await addPatient(page).click();
    await page.locator('#patient-search').first().waitFor();
    await expect.soft(page.locator('#patient-search'), 'the form appears once').toHaveCount(1);
    await shot(page, 'list-intake');
    await openList(page);

    await page.getByRole('searchbox', { name: 'Buscar en la cola' }).fill('noralia');
    await expect.soft(patients).toHaveCount(1);
    await page.getByRole('searchbox', { name: 'Buscar en la cola' }).fill('nadie se llama asi');
    await expect.soft(page.getByText('Ningún paciente coincide con la búsqueda o los filtros.')).toBeVisible();
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();
    await expect.soft(patients).toHaveCount(expected);
    await page.getByRole('combobox', { name: 'Estado' }).selectOption({ label: 'En atención' });
    report.inAttention = (await patients.allInnerTexts()).map(clean);
    await expect.soft(patients.first()).toContainText('En atención');
    await page.getByRole('button', { name: 'Limpiar filtros' }).click();

    // The patient who arrived alone went in with Prioridad I.
    const number = readNumberOfAlone();
    await rowWith(page, number).getByRole('button', { name: /^Más acciones/ }).click();
    report.menu = (await page.getByRole('menuitem').filter({ visible: true }).allInnerTexts()).map(clean);
    await shot(page, 'list-menu');
    await page.keyboard.press('Escape');
    await chooseFromMenu(page, number, 'Cambiar prioridad');
    const priority = dialog(page);
    await priority.locator('label').filter({ hasText: /Prioridad II(?!I)/ }).click();
    await priority.getByRole('textbox', { name: 'Motivo de consulta' }).fill('Encontrado en la calle');
    await priority.getByRole('button', { name: 'Guardar prioridad' }).click();
    await priority.getByText('Escriba por qué.').waitFor();
    await priority.getByRole('textbox', { name: '¿Por qué elige una prioridad menos urgente?' }).fill('Responde y respira bien');
    await priority.getByRole('button', { name: 'Guardar prioridad' }).click();
    await notice(page, 'Prioridad II guardada').waitFor();
    report.lessUrgent = await readRow(page, number);
    expect.soft(JSON.stringify(report.lessUrgent), 'a new priority does not send the patient back').toContain('En atención');
    await chooseFromMenu(page, number, 'Devolver a espera');
    await notice(page, 'Paciente en espera').waitFor();
    await expect.soft(rowWith(page, number)).toContainText('Espera atención');

    await chooseFromMenu(page, 'Noralia', 'Retirar de la cola');
    await dialog(page).getByRole('button', { name: 'Retirar', exact: true }).waitFor();
    await checkLayout(page, 'list-removal', '.cds--modal-container');
    await dialog(page).getByRole('button', { name: 'Retirar', exact: true }).click();
    await notice(page, 'Paciente retirado de la cola').waitFor();
    await expect.soft(rowWith(page, 'Noralia')).toHaveCount(0);
    await expect.soft(patients).toHaveCount(expected - 1);

    // Headless Chromium has no printer: what counts is that the server makes the document for this profile.
    const answer = page.waitForResponse(response => response.url().includes('/patientdocuments/patientIdSticker'), { timeout: 60_000 });
    await chooseFromMenu(page, 'Mateo', 'Imprimir etiqueta');
    const print = dialog(page).getByRole('button', { name: 'Imprimir', exact: true });
    await expect.soft(print).toBeEnabled();
    await checkLayout(page, 'list-label', '.cds--modal-container');
    await print.click();
    const label = await answer;
    report.label = { status: label.status(), type: label.headers()['content-type'] };
    expect.soft(label.status(), 'the label of the patient can be printed').toBe(200);
  });
});
