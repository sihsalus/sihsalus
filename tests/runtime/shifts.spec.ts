import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import path from 'node:path';
import fs from 'node:fs';

import {
  asWritten, clean, dialog, field, json, list, messages, openForm, readDone, readPrinted, rest, settle, spa, staffSuite, table, tick, viewports,
} from './staff';

// The shifts of the staff: the hours of the rooms, the month of each person, its publication and the sheet for the wall.
// Everybody is invented and the environment is destroyed afterwards.
const { asStaff, checkLayout, prepareStaff, readState, save, shot } = staffSuite('turnos', process.env.SHIFTS_OUTPUT!);
const statePath = path.join(process.env.SMOKE_STATE!, 'turnos-content.json');
const app = `${spa}/staff-scheduling`;
const settings = 'sihsalus.staffScheduling.';
const places = {
  emergency: { name: 'UPSS - EMERGENCIA', uuid: '35d2234e-129a-4c40-abb2-1ae0b2400003' },
  office: { name: 'UPSS - CONSULTA EXTERNA', uuid: '35d2234e-129a-4c40-abb2-1ae0b2400001' },
};
const people = { guard: 'Perfil lectora', nurse: 'Perfil enfermera' };
const notes = 'Reemplaza a R&M < 2 h';

// The next month, which is the one that is programmed.
const today = new Date();
const monthOf = (months: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + months, 1)).toISOString().slice(0, 7);
const month = monthOf(1);
const lastDay = (Date.parse(`${monthOf(2)}-01`) - Date.parse(`${month}-01`)) / 86_400_000;
const days = Array.from({ length: lastDay }, (_, index) => `${month}-${String(index + 1).padStart(2, '0')}`);
const weekdayOf = (day: string) => new Date(`${day}T00:00:00Z`).getUTCDay();
const workingDays = days.filter(day => ![0, 6].includes(weekdayOf(day)));
const saturday = days.find(day => weekdayOf(day) === 6)!;
const secondSaturday = days.filter(day => weekdayOf(day) === 6)[1];

interface Shift {
  capacityPerSlot: number; date: string; endTime: string; id: string; kind: string; locationUuid: string; notes?: string;
  providerUuid: string; serviceUuid?: string; startTime: string; status: string;
}
interface Setting { property: string; uuid: string; value: string }
const readContent = (): { service: { durationMins: number; name: string; uuid: string } } => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const readSettings = async (admin: APIRequestContext) =>
  (await json(admin, `systemsetting?q=${settings}&v=custom:(uuid,property,value)&limit=100`)).results as Setting[];
/** What the server keeps of somebody's month. */
async function readMonth(admin: APIRequestContext, profile: string) {
  const property = `${settings}${month}.${readState().users[profile].provider}`;
  const setting = (await readSettings(admin)).find(item => item.property === property);
  return { setting, shifts: (setting ? JSON.parse(asWritten(setting.value)).shifts : []) as Shift[] };
}

async function openPage(page: Page, address: string, title: string) {
  await page.goto(`${app}${address}`);
  await page.getByRole('heading', { name: title, exact: true }).filter({ visible: true }).first().waitFor({ timeout: 90_000 });
  await settle(page);
}
const roster = 'Rol del mes';
const openRoster = (page: Page) => openPage(page, `?month=${month}`, roster);
const rowOf = async (page: Page, name: string) =>
  (await table(page, roster).locator('tbody > tr').filter({ hasText: name }).locator('td').allInnerTexts()).map(clean);
/** How many shifts and hours the last two columns say. */
const totalsOf = async (page: Page, name: string) => (await rowOf(page, name)).slice(-2);
const press = (within: Locator | Page, name: string) => within.getByRole('button', { name, exact: true }).filter({ visible: true }).last().click();
const time = (form: Locator, label: string) => form.getByLabel(label, { exact: true });
const calendar = (form: Locator) => form.locator('fieldset').filter({ hasText: 'Días de' });
const pressDay = (form: Locator, day: string) => calendar(form).locator('label').nth(Number(day.slice(-2)) - 1).click();
const chosenDays = (form: Locator) => calendar(form).getByRole('checkbox', { checked: true }).count();
const isClosed = (page: Page) => expect(page.locator('form').filter({ visible: true }), 'the form is closed').toHaveCount(0);

async function chooseProfessional(page: Page, name: string) {
  await list(openForm(page), 'Profesional').fill(name);
  await page.getByRole('option').filter({ hasText: name, visible: true }).first().click();
  await page.waitForTimeout(800);
}

test('prepare who programs the shifts and who works in them', async ({ context }) => {
  test.setTimeout(420_000);
  const admin = context.request;
  await prepareStaff(admin, {
    enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera'], lectora: ['SIHSALUS Login', 'Provider', 'Enfermera'],
    soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'],
  }, { lectora: ['app:programacionTurnosRecursos', 'Get Global Properties'] });
  const services = await json(admin, 'appointmentService/all/default');
  const service = services.find((item: any) => /médico general/i.test(item.name)) ?? services[0];
  expect(service, 'a service that gives appointments').toBeTruthy();
  fs.writeFileSync(statePath, JSON.stringify({ service: { durationMins: service.durationMins, name: service.name, uuid: service.uuid } }));
  save('content', { days, month, service, settings: await readSettings(admin) });
});

test('whoever does not program shifts cannot open the page', async ({ browser }) => {
  await asStaff(browser, 'enfermera', 'no-access', async ({ page }) => {
    await page.goto(app);
    await expect.poll(async () => (await messages(page)).join(' · ') || page.locator('main').innerText(), { timeout: 90_000 }).toContain('Acceso restringido');
    await shot(page, 'no-access');
  });
});

test('the hours of a room are registered, and changed', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'rooms', async ({ page, report }) => {
    await openPage(page, '/rooms', 'Ambientes');
    await page.getByText('Aún no hay horarios de ambientes.').waitFor();
    await checkLayout(page, 'rooms-empty');
    await press(page, 'Agregar horario');
    await openForm(page).waitFor();
    await press(openForm(page), 'Guardar');
    await openForm(page).getByText('Requerido').first().waitFor();
    await list(openForm(page), 'Ambiente').selectOption({ label: places.office.name });
    await time(openForm(page), 'Abre').fill('08:00');
    await time(openForm(page), 'Cierra').fill('13:00');
    await checkLayout(page, 'room-form', 'body');
    await press(openForm(page), 'Guardar');
    await readDone(page, 'Horario guardado');
    await isClosed(page);
    const readRooms = async () => (await table(page, 'Ambientes').locator('tbody > tr').allInnerTexts()).map(clean);
    await expect.poll(readRooms).toEqual([expect.stringContaining('08:00 - 13:00')]);

    await press(page, places.office.name);
    await time(openForm(page), 'Cierra').fill('14:00');
    await press(openForm(page), 'Guardar');
    await isClosed(page);
    await expect.poll(readRooms).toEqual([expect.stringContaining('08:00 - 14:00')]);
    report.rooms = await readRooms();
    await checkLayout(page, 'rooms');
  });
});

test('a month is programmed at once, with its warnings, and the same person gets another kind of shift', async ({ browser }) => {
  test.setTimeout(600_000);
  await asStaff(browser, 'soporte', 'program', async ({ admin, page, report }) => {
    const { service } = readContent();
    await openRoster(page);
    await page.getByText('Aún no hay turnos programados en este mes.').waitFor();
    await checkLayout(page, 'roster-empty');

    await press(page, 'Programar turnos');
    await openForm(page).waitFor();
    await press(openForm(page), 'Guardar');
    await openForm(page).getByText('Elija a un profesional').waitFor();
    await openForm(page).getByText('Elija al menos un día').waitFor();
    await chooseProfessional(page, people.nurse);
    await list(openForm(page), 'Tipo de turno').selectOption({ label: 'Turno mañana' });
    await expect(time(openForm(page), 'Empieza')).toHaveValue('07:00');
    await expect(time(openForm(page), 'Termina')).toHaveValue('13:00');
    await list(openForm(page), 'Ambiente').selectOption({ label: places.office.name });
    await press(openForm(page), 'Lunes a viernes');
    expect(await chosenDays(openForm(page))).toBe(workingDays.length);
    await list(openForm(page), 'Servicio').selectOption({ label: service.name });
    report.proposedMinutes = await field(openForm(page), 'Minutos por cupo').inputValue();
    expect.soft(report.proposedMinutes, 'the minutes of the service').toBe(String(service.durationMins || 20));
    await field(openForm(page), 'Minutos por cupo').fill('20');
    report.warnings = await messages(page);
    // Six hours of consultation, and it starts before the room opens.
    expect.soft((report.warnings as string[]).join(' ')).toMatch(/Consulta de más de 4 horas.*Ambiente no disponible a esa hora/);
    await checkLayout(page, 'program-form', 'body');
    await time(openForm(page), 'Empieza').fill('08:00');
    await time(openForm(page), 'Termina').fill('12:00');
    await expect.poll(async () => (await messages(page)).join(' ')).not.toContain('Revise antes de publicar');
    await openForm(page).getByText(`Pacientes que podrán venir: ${workingDays.length * 12}`).waitFor();
    await field(openForm(page), 'Notas (opcional)').fill(notes);
    await press(openForm(page), 'Guardar');
    await readDone(page, 'Turnos guardados');
    const { setting, shifts } = await readMonth(admin, 'enfermera');
    report.size = setting!.value.length;
    expect(shifts.map(({ date }) => date)).toEqual(workingDays);
    expect(shifts[0]).toMatchObject({
      endTime: '12:00', kind: 'morning', locationUuid: places.office.uuid, notes, serviceUuid: service.uuid, startTime: '08:00', status: 'draft',
    });

    // The form stays, with the same person, for the next kind of shift.
    await expect.poll(() => chosenDays(openForm(page))).toBe(0);
    await list(openForm(page), 'Tipo de turno').selectOption({ label: 'Turno mañana' });
    await expect(calendar(openForm(page)).getByRole('checkbox', { disabled: true })).toHaveCount(workingDays.length);
    await list(openForm(page), 'Tipo de turno').selectOption({ label: 'Guardia nocturna' });
    await list(openForm(page), 'Ambiente').selectOption({ label: places.emergency.name });
    await list(openForm(page), 'Servicio').selectOption({ label: 'Sin cupos' });
    await pressDay(openForm(page), saturday);
    await openForm(page).getByText('Este turno: 12 horas en 1 día').waitFor();
    await shot(page, 'program-second');
    await press(openForm(page), 'Guardar');
    await expect.poll(async () => (await readMonth(admin, 'enfermera')).shifts.length, { timeout: 60_000 }).toBe(workingDays.length + 1);
    await expect.poll(() => totalsOf(page, people.nurse)).toEqual([String(workingDays.length + 1), String(workingDays.length * 4 + 12)]);
    await press(openForm(page), 'Cerrar');
    await isClosed(page);
    await checkLayout(page, 'roster');
  });
});

test('a month with too many hours is programmed from a phone, and it says so', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'phone', async ({ admin, page, report }) => {
    await page.setViewportSize(viewports.phone);
    await openRoster(page);
    await shot(page, 'phone-roster', true);
    await press(page, 'Programar turnos');
    await openForm(page).waitFor();
    await chooseProfessional(page, people.guard);
    await list(openForm(page), 'Tipo de turno').selectOption({ label: 'Guardia diurna' });
    await list(openForm(page), 'Ambiente').selectOption({ label: places.emergency.name });
    await press(openForm(page), 'Todos');
    await shot(page, 'phone-form');
    report.warnings = await messages(page);
    expect.soft((report.warnings as string[]).join(' ')).toContain(`Suma ${days.length * 12} horas y la jornada del mes es de 150.`);
    const button = openForm(page).getByRole('button', { name: 'Guardar', exact: true });
    const box = (await button.boundingBox())!;
    report.saveButton = box;
    expect.soft(box.x + box.width, 'the button fits').toBeLessThanOrEqual(viewports.phone.width);
    expect.soft(box.y + box.height, 'the button is in sight').toBeLessThanOrEqual(viewports.phone.height);
    await button.click();
    await expect.poll(async () => (await readMonth(admin, 'lectora')).shifts.length, { timeout: 60_000 }).toBe(days.length);
  });
});

test('nobody gets two shifts at the same time, even when two people program them at once', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'at-once', async ({ admin, page, report }) => {
    await openRoster(page);
    await press(page, 'Programar turnos');
    await openForm(page).waitFor();
    await chooseProfessional(page, people.nurse);
    await list(openForm(page), 'Tipo de turno').selectOption({ label: 'Turno tarde' });
    await list(openForm(page), 'Ambiente').selectOption({ label: places.emergency.name });
    await pressDay(openForm(page), secondSaturday);

    const { setting, shifts } = await readMonth(admin, 'enfermera');
    const other: Shift = { ...shifts[0], date: secondSaturday, endTime: '19:00', id: 'de-otra-persona', kind: 'afternoon', notes: undefined, serviceUuid: '', startTime: '13:00' };
    await json(admin, `systemsetting/${setting!.uuid}`, { value: JSON.stringify({ ...JSON.parse(asWritten(setting!.value)), shifts: [...shifts, other] }) });
    await press(openForm(page), 'Guardar');
    await expect.poll(async () => (await messages(page)).join(' '), { timeout: 60_000 }).toContain('Otra persona le dio un turno a esa hora');
    report.refusal = await messages(page);
    await shot(page, 'at-once');
    const after = (await readMonth(admin, 'enfermera')).shifts;
    expect(after.filter(({ date }) => date === secondSaturday).map(({ id }) => id)).toEqual([other.id]);
    expect(after).toHaveLength(shifts.length + 1);
  });
});

test('the month is published and printed without what is only for whoever programs it', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'publish', async ({ admin, page, report }) => {
    await openRoster(page);
    const total = workingDays.length + 2 + days.length;
    await expect(page.getByRole('button', { name: 'Imprimir', exact: true }), 'drafts are not printed').toHaveCount(0);
    await press(page, `Publicar borradores (${total})`);
    await dialog(page).getByRole('button', { name: 'Publicar', exact: true }).waitFor();
    report.question = clean(await dialog(page).innerText());
    expect.soft(report.question).toContain(`${total} turnos de 2 profesionales`);
    await shot(page, 'publish');
    await dialog(page).getByRole('button', { name: 'Publicar', exact: true }).click();
    await readDone(page, 'Rol publicado');
    for (const profile of ['enfermera', 'lectora']) {
      const { shifts } = await readMonth(admin, profile);
      expect(new Set(shifts.map(({ status }) => status)), profile).toEqual(new Set(['published']));
    }
    await expect(page.getByRole('button', { name: /Publicar borradores/ })).toHaveCount(0);

    await press(page, 'Imprimir');
    const printed = await readPrinted(page);
    report.printed = printed;
    expect(printed).toContain('Programación de turnos de');
    for (const name of Object.values(people)) expect(printed).toContain(name);
    for (const { username } of Object.values(readState().users)) expect(printed, 'no identifiers').not.toContain(username);
    expect(printed).not.toContain('Por revisar');
  });
});

test('the published shifts say how many patients can come', async ({ browser }) => {
  test.setTimeout(300_000);
  await asStaff(browser, 'soporte', 'slots', async ({ page, report }) => {
    await openPage(page, `/slots?month=${month}`, 'Cupos');
    await page.getByText(`Cupos de los turnos publicados: ${workingDays.length * 12}.`).waitFor();
    await page.getByRole('button', { name: new RegExp(`^Detalles de .*${people.nurse}`) }).first().click();
    report.times = (await table(page, 'Cupos').locator('li').allInnerTexts()).map(clean);
    expect(report.times).toEqual(Array.from({ length: 12 }, (_, index) => `${String(8 + Math.floor(index / 3)).padStart(2, '0')}:${String((index % 3) * 20).padStart(2, '0')}`));
    await checkLayout(page, 'slots');
  });
});

test('a shift is suspended, and another one is removed', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'soporte', 'change', async ({ admin, page, report }) => {
    const before = (await readMonth(admin, 'enfermera')).shifts;
    await openRoster(page);
    await press(page, people.nurse);
    const panel = page.locator('ul').filter({ hasText: places.office.name }).filter({ visible: true }).last();
    await panel.waitFor();
    await settle(page);
    report.panel = clean(await panel.innerText()).slice(0, 600);
    expect(report.panel, 'the notes as they were written').toContain(notes);
    await checkLayout(page, 'person', 'body');

    const order = [...before].sort((first, second) => `${first.date}${first.startTime}`.localeCompare(`${second.date}${second.startTime}`));
    const openShift = async (shift: Shift) => {
      await panel.locator('li').nth(order.findIndex(({ id }) => id === shift.id)).getByRole('button').click();
      await openForm(page).waitFor();
      await page.waitForTimeout(600);
    };
    const consultation = order.find(({ kind }) => kind === 'morning')!;
    await openShift(consultation);
    await tick(openForm(page), 'Suspendido');
    await shot(page, 'change-shift');
    await press(openForm(page), 'Guardar');
    await isClosed(page);
    await expect.poll(async () => (await readMonth(admin, 'enfermera')).shifts.find(({ id }) => id === consultation.id)?.status).toBe('suspended');

    await openShift(order.find(({ kind }) => kind === 'nightGuard')!);
    await press(openForm(page), 'Eliminar turno');
    await dialog(page).getByText('¿Eliminar el turno del').waitFor();
    await shot(page, 'remove-shift');
    await dialog(page).getByRole('button', { name: 'Eliminar', exact: true }).click();
    await isClosed(page);
    const after = (await readMonth(admin, 'enfermera')).shifts;
    expect(after.map(({ kind }) => kind)).not.toContain('nightGuard');
    expect(after).toHaveLength(before.length - 1);
    // What is suspended is not worked.
    await expect.poll(() => totalsOf(page, people.nurse)).toEqual([String(workingDays.length), String((workingDays.length - 1) * 4 + 6)]);
  });
});

test('whoever only consults the shifts sees them and changes nothing', async ({ browser }) => {
  test.setTimeout(420_000);
  await asStaff(browser, 'lectora', 'read-only', async ({ admin, api, page, report }) => {
    await openRoster(page);
    await expect.poll(() => totalsOf(page, people.guard)).toEqual([String(days.length), String(days.length * 12)]);
    for (const name of ['Programar turnos', /Publicar borradores/]) await expect(page.getByRole('button', { name })).toHaveCount(0);
    await press(page, people.nurse);
    const panel = page.locator('ul').filter({ hasText: places.office.name }).filter({ visible: true }).last();
    await panel.waitFor();
    await expect(panel.getByRole('button')).toHaveCount(0);
    await shot(page, 'read-only');
    await openPage(page, '/rooms', 'Ambientes');
    await page.getByText(places.office.name).first().waitFor();
    await expect(page.getByRole('button', { name: 'Agregar horario' })).toHaveCount(0);
    await expect(page.getByRole('button', { name: places.office.name })).toHaveCount(0);

    const { setting } = await readMonth(admin, 'enfermera');
    const answer = await api.post(`${rest}/systemsetting/${setting!.uuid}`, { data: { value: '{}' } });
    report.refusal = answer.status();
    expect(answer.status(), 'the server refuses it as well').toBe(403);
  });
});
