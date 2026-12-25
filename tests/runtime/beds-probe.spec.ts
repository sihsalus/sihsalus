import { test, type APIRequestContext } from '@playwright/test';
import { clean, json, rest, staffSuite, type Entry } from './staff';

// It only asks the server. The answers say what the bed module accepts and what the other
// administration pages receive, before those pages are rebuilt. Everything in it is invented.
const { asStaff, prepareStaff, save } = staffSuite('beds-probe', process.env.BEDS_PROBE_OUTPUT!);

const wards = {
  men: 'c46622d7-f43a-4d70-b515-ae871cef08e1',
  women: '90e28b33-92b3-4b60-8364-f1e54f5444f4',
  children: 'f8775df7-2ff9-443e-93ee-0fde6184db72',
};
const layoutOf = 'custom:(ward:(uuid,display),totalBeds,occupiedBeds,bedLayouts:(rowNumber,columnNumber,bedNumber,bedId,bedUuid,' +
  'status,location,bedType:(uuid,name,displayName),bedTagMaps:(uuid,bedTag:(uuid,name))))';

/** Asks and keeps the answer, whatever it is. */
function asker(api: APIRequestContext, answers: Entry[]) {
  const shorten = (body: any) => {
    if (body?.error) {
      const { code, detail, fieldErrors, globalErrors, message } = body.error;
      return { code, fieldErrors, globalErrors, message, trace: String(detail ?? '').split('\n').slice(0, 3).map(clean) };
    }
    return JSON.stringify(body)?.slice(0, 2500);
  };
  return async (asked: string, method: 'DELETE' | 'GET' | 'POST', url: string, data?: unknown) => {
    const started = Date.now();
    const response = await api.fetch(`${rest}/${url}`, { data, method });
    const text = await response.text();
    let body: any = text.slice(0, 600);
    try { body = JSON.parse(text); } catch { /* It was not JSON. */ }
    answers.push({
      asked, body: shorten(body), bytes: text.length, method, milliseconds: Date.now() - started, sent: data, status: response.status(), url,
    });
    return { body, ok: response.ok() };
  };
}

const sizes = (body: any) => (Array.isArray(body?.results) ? body.results.length : undefined);

test('what the bed module accepts', async ({ context }) => {
  test.setTimeout(900_000);
  const admin = context.request;
  await prepareStaff(admin, { soporte: ['SIHSALUS Login', 'Provider', 'SIHSALUS Soporte'], triaje: ['SIHSALUS Login', 'Provider', 'Enfermera'] });
  const answers: Entry[] = [];
  const ask = asker(admin, answers);
  const readWards = async (asked: string) => {
    const { body } = await ask(`wards: ${asked}`, 'GET', `admissionLocation?v=${layoutOf}`);
    answers.push({
      asked: `beds in sight: ${asked}`,
      beds: (body.results ?? []).map((entry: any) => ({
        ward: entry.ward?.display, total: entry.totalBeds, occupied: entry.occupiedBeds,
        beds: (entry.bedLayouts ?? []).filter((bed: any) => bed.bedUuid).slice(0, 12)
          .map((bed: any) => `${bed.bedNumber} ${bed.rowNumber}/${bed.columnNumber} ${bed.status} ${bed.bedType?.name} [${(bed.bedTagMaps ?? []).map((map: any) => map.bedTag?.name)}]`),
        positions: entry.bedLayouts?.length,
      })),
    });
    return body.results as any[];
  };
  try {
    await readWards('nothing registered yet');
    await ask('types: none yet', 'GET', 'bedtype?v=default&limit=100');
    await ask('tags: none yet', 'GET', 'bedTag?v=default&limit=100');

    // Types
    const type = (await ask('type: short name of 8 letters', 'POST', 'bedtype', { description: 'Adultos', displayName: 'Estándar', name: 'Cama estándar' })).body;
    await ask('type: short name of 13 letters', 'POST', 'bedtype', { description: 'Adultos', displayName: 'Cama estándar', name: 'Cama clínica' });
    await ask('type: blank', 'POST', 'bedtype', { description: '', displayName: '', name: '' });
    await ask('type: repeated name', 'POST', 'bedtype', { description: 'Otra', displayName: 'Estándar', name: 'Cama estándar' });
    await ask('type: name of 256 letters', 'POST', 'bedtype', { description: 'Larga', displayName: 'Larga', name: 'L'.repeat(256) });
    await ask('type: without description', 'POST', 'bedtype', { displayName: 'Cuna', name: 'Cuna' });
    const unused = (await ask('type: to be deleted', 'POST', 'bedtype', { description: 'x', displayName: 'Sobra', name: 'Sobra' })).body;
    await ask('type: rename', 'POST', `bedtype/${unused.uuid}`, { description: 'y', displayName: 'Sobra 2', name: 'Sobra dos' });
    await ask('type: delete one without beds', 'DELETE', `bedtype/${unused.uuid}`);
    await ask('types: after that', 'GET', 'bedtype?v=default&limit=100');

    // Tags
    const oxygen = (await ask('tag: create', 'POST', 'bedTag', { name: 'Oxígeno' })).body;
    const window = (await ask('tag: another', 'POST', 'bedTag', { name: 'Ventana' })).body;
    await ask('tag: repeated', 'POST', 'bedTag', { name: 'Oxígeno' });
    await ask('tag: repeated with other capitals', 'POST', 'bedTag', { name: 'OXÍGENO' });
    await ask('tag: blank', 'POST', 'bedTag', { name: ' ' });
    await ask('tag: 256 letters', 'POST', 'bedTag', { name: 'T'.repeat(256) });
    await ask('tag: rename', 'POST', `bedTag/${window.uuid}`, { name: 'Junto a la ventana' });

    // Beds
    const place = (row: number, column: number, ward = wards.men) => ({ column, locationUuid: ward, row });
    const first = (await ask('bed: first', 'POST', 'bed', { bedNumber: 'V-01', bedType: type.name, ...place(1, 1) })).body;
    const second = (await ask('bed: second, in cleaning', 'POST', 'bed', { bedNumber: 'V-02', bedType: type.name, status: 'CLEANING', ...place(1, 2) })).body;
    await ask('bed: repeated number in another position', 'POST', 'bed', { bedNumber: 'V-02', bedType: type.name, ...place(1, 3) });
    await ask('bed: taken position', 'POST', 'bed', { bedNumber: 'V-99', bedType: type.name, ...place(1, 1) });
    await ask('bed: number of 51 letters', 'POST', 'bed', { bedNumber: 'N'.repeat(51), bedType: type.name, ...place(9, 1) });
    await ask('bed: number of 20 letters', 'POST', 'bed', { bedNumber: 'M'.repeat(20), bedType: type.name, ...place(9, 2) });
    await ask('bed: blank number', 'POST', 'bed', { bedNumber: '', bedType: type.name, ...place(9, 3) });
    await ask('bed: unknown type', 'POST', 'bed', { bedNumber: 'V-98', bedType: 'No existe', ...place(9, 4) });
    await ask('bed: unknown state', 'POST', 'bed', { bedNumber: 'V-97', bedType: type.name, status: 'BROKEN', ...place(9, 5) });
    await ask('bed: row and column 0', 'POST', 'bed', { bedNumber: 'V-00', bedType: type.name, ...place(0, 0) });
    await ask('bed: negative row', 'POST', 'bed', { bedNumber: 'V-96', bedType: type.name, ...place(-1, 1) });
    await ask('bed: without position', 'POST', 'bed', { bedNumber: 'V-95', bedType: type.name });
    await ask('beds of the ward', 'GET', `bed?locationUuid=${wards.men}&v=default`);
    await ask('beds of the server, also without a ward', 'GET', 'bed?v=default&limit=100');
    await readWards('after creating beds');

    // Changes
    await ask('change: number only', 'POST', `bed/${first.uuid}`, { bedNumber: 'V-01B' });
    await ask('change: type by name', 'POST', `bed/${first.uuid}`, { bedType: 'Cuna' });
    for (const status of ['CLEANING', 'MAINTENANCE', 'ISOLATION', 'cleaning', 'BROKEN', 'OCCUPIED', 'AVAILABLE']) {
      await ask(`change: state ${status}`, 'POST', `bed/${second.uuid}`, { status });
    }
    await ask('beds in cleaning', 'GET', `bed?locationUuid=${wards.men}&status=CLEANING`);
    await ask('move: to the same position, as the form of today', 'POST', `bed/${first.uuid}`, { bedNumber: 'V-01B', bedType: type.name, status: 'AVAILABLE', ...place(1, 1) });
    await readWards('after the same position');
    await ask('move: to a free position of the ward', 'POST', `bed/${first.uuid}`, place(2, 1));
    await readWards('after a free position');
    await ask('move: to another ward', 'POST', `bed/${first.uuid}`, place(1, 1, wards.women));
    await readWards('after another ward');
    await ask('move: to a taken position', 'POST', `bed/${second.uuid}`, place(1, 3));
    await readWards('after a taken position');
    await ask('move: a bed without a ward', 'POST', `bed/${first.uuid}`, place(3, 1));
    await readWards('after giving a ward back');

    // Tags of a bed
    const map = (await ask('tag of a bed: put', 'POST', 'bedTagMap', { bed: { uuid: second.uuid }, bedTag: { uuid: oxygen.uuid } })).body;
    await ask('tag of a bed: put with plain uuids', 'POST', 'bedTagMap', { bed: second.uuid, bedTag: window.uuid });
    await ask('tag of a bed: put twice', 'POST', 'bedTagMap', { bed: { uuid: second.uuid }, bedTag: { uuid: oxygen.uuid } });
    await readWards('with tags');
    await ask('tag of a bed: remove', 'DELETE', `bedTagMap/${map.uuid}`);
    await ask('tag of a bed: put again', 'POST', 'bedTagMap', { bed: { uuid: second.uuid }, bedTag: { uuid: oxygen.uuid } });
    await ask('tag: delete while a bed has it', 'DELETE', `bedTag/${window.uuid}?reason=Prueba`);
    await ask('tags: after that', 'GET', 'bedTag?v=default&limit=100');
    await ask('tag: create with the name of the deleted one', 'POST', 'bedTag', { name: 'Junto a la ventana' });
    await readWards('after deleting a tag in use');

    // Goodbyes
    await ask('type: delete while beds have it', 'DELETE', `bedtype/${type.uuid}`);
    await ask('type: retire while beds have it', 'POST', `bedtype/${type.uuid}`, { retired: true, retiredReason: 'Prueba' });
    await ask('types: with one retired', 'GET', 'bedtype?v=default&limit=100');
    await ask('bed: with a retired type', 'POST', 'bed', { bedNumber: 'V-94', bedType: type.name, ...place(5, 5) });
    await ask('type: back', 'POST', `bedtype/${type.uuid}`, { retired: false });
    await ask('state OCCUPIED by hand', 'POST', `bed/${second.uuid}`, { status: 'OCCUPIED' });
    await ask('delete: a bed marked as occupied', 'DELETE', `bed/${second.uuid}?reason=Prueba`);
    await ask('state AVAILABLE by hand', 'POST', `bed/${second.uuid}`, { status: 'AVAILABLE' });
    await ask('delete: without a reason', 'DELETE', `bed/${second.uuid}`);
    await readWards('after deleting a bed');
    await ask('bed: reuse the number and the position of the deleted one', 'POST', 'bed', { bedNumber: 'V-02', bedType: type.name, ...place(1, 2) });

    // A hospital
    for (let index = 0; index < 60; index++) {
      await admin.post(`${rest}/bed`, { data: { bedNumber: `P-${index + 1}`, bedType: type.name, ...place(Math.floor(index / 4) + 1, (index % 4) + 1, wards.children) } });
    }
    await readWards('with sixty more beds');
    await ask('wards: in full, as the map of today', 'GET', `admissionLocation/${wards.children}?v=full`);
    await ask('wards: one, only what is needed', 'GET', `admissionLocation/${wards.children}?v=${layoutOf}`);
  } finally {
    save('beds', answers);
  }
});

test('what the profiles can do with beds', async ({ browser }) => {
  for (const profile of ['soporte', 'triaje']) {
    await asStaff(browser, profile, `beds-${profile}`, async ({ api, report }) => {
      const answers: Entry[] = [];
      report.answers = answers;
      const ask = asker(api, answers);
      await ask('wards', 'GET', `admissionLocation?v=${layoutOf}`);
      await ask('types', 'GET', 'bedtype?v=default&limit=100');
      const { body: tags } = await ask('tags', 'GET', 'bedTag?v=default&limit=100');
      const { body: bed } = await ask('create a bed', 'POST', 'bed', { bedNumber: `S-${profile}`, bedType: 'Cuna', column: 1, locationUuid: wards.women, row: 7 });
      await ask('change its state', 'POST', `bed/${bed.uuid}`, { status: 'CLEANING' });
      await ask('put a tag on it', 'POST', 'bedTagMap', { bed: { uuid: bed.uuid }, bedTag: { uuid: tags.results?.[0]?.uuid } });
      await ask('delete it', 'DELETE', `bed/${bed.uuid}?reason=Prueba`);
    });
  }
});

test('what the other administration pages receive', async ({ context }) => {
  test.setTimeout(600_000);
  const admin = context.request;
  await prepareStaff(admin, {}).catch(() => undefined);
  const answers: Entry[] = [];
  const ask = asker(admin, answers);
  const addresses = [
    'billing/billableService?v=custom:(uuid,name,shortName,serviceStatus,serviceType:(display),servicePrices:(uuid,name,price,paymentMode:(uuid,name)))',
    'billing/cashPoint?v=full', 'billing/paymentMode', 'billing/paymentMode?v=full', 'billing/bill?v=custom:(uuid,status)&pageSize=10',
    'cohort', 'cohort?v=full', 'cohortm/cohort', 'cohortm/cohort?v=custom:(uuid,name)&totalCount=true', 'o3/forms', 'form?v=custom:(uuid,name,display,version,published,retired,encounterType:(uuid,name))&includeAll=true',
    'reportingrest/reportDefinition?v=full', 'reportingrest/reportDefinition?v=default', 'reportingrest/reportDefinitionsWithScheduledRequests',
    'reportingrest/reportRequest?status=SAVED,COMPLETED&startIndex=0&limit=10&totalCount=true', 'reportingrest/reportRequest?status=', 'reportingrest/dataSetDefinition?v=full',
    'reportingrest/adhocdataset', 'reportingrest/adhocquery?v=full', 'systemsetting?q=sihsalus.staffScheduling.roster&v=default',
    'appointmentService/all/full', 'appointmentService/all/default', 'bloodbank/dashboard', 'bloodbank/donors', 'bloodbank/inventory', 'bloodbank',
    'openconceptlab/subscription?v=full', 'openconceptlab/import?v=full', 'program?v=default', 'caresetting', 'encountertype?v=default&limit=5',
    'provider?v=custom:(uuid,display,person:(uuid,display))&limit=5', 'module?v=custom:(uuid,name,version,started)&limit=100',
  ];
  try {
    for (const address of addresses) {
      const { body } = await ask(address.split('?')[0], 'GET', address);
      answers.at(-1)!.rows = sizes(body) ?? (Array.isArray(body) ? body.length : undefined);
      answers.at(-1)!.firstKeys = Object.keys((body?.results ?? (Array.isArray(body) ? body : []))[0] ?? {});
    }
    await json(admin, 'session');
  } finally {
    save('administration', answers);
  }
});
