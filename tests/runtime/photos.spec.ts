import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

// Every way of adding a photo or a file, in a real browser against the real server.
// The camera is the fake device of Chromium and all files are drawn here.
const fixture = JSON.parse(fs.readFileSync(path.join(process.env.SMOKE_STATE!, 'fixture.json'), 'utf8'));
if (fixture.baseURL !== 'http://127.0.0.1' || fixture.mode !== 'local') {
  throw new Error('The photo pass accepts only the isolated local loopback fixture');
}
const output = process.env.PHOTOS_OUTPUT!;
const statePath = path.join(process.env.SMOKE_STATE!, 'photos.json');
const passwords = [process.env.SMOKE_REPLACEMENT_PASSWORD!, process.env.SMOKE_INITIAL_PASSWORD!];
const rest = '/openmrs/ws/rest/v1';
const viewports = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 820, height: 1180 },
  phone: { width: 390, height: 844 },
  narrow: { width: 320, height: 700 },
};
const insuranceTypeAttribute = '56188294-b42c-481d-a987-4b495116c580';
const selfFinancedConcept = 'cc72568e-d0d9-46a8-a618-91f0d679f518';

// The reduced browser that Playwright uses by default answers every camera request with "Not supported".
test.use({ channel: 'chromium', launchOptions: { args: ['--use-fake-device-for-media-stream=device-count=2'] } });

interface State {
  child: string;
  adult: string;
  location: string;
  photoConcept?: string;
  users: Record<string, { username: string; password: string }>;
}
type Entry = Record<string, unknown>;

async function json(api: APIRequestContext, url: string, data?: unknown) {
  const response = data ? await api.post(`${rest}/${url}`, { data }) : await api.get(`${rest}/${url}`);
  const body = await response.text();
  expect(response.ok(), `${url.split('?')[0]} -> ${response.status()} ${body.slice(0, 600)}`).toBeTruthy();
  return JSON.parse(body);
}

async function openAdminSession(api: APIRequestContext) {
  for (const password of passwords) {
    const basic = Buffer.from(`admin:${password}`).toString('base64');
    const response = await api.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
    if (response.ok() && (await response.json()).authenticated) return;
  }
  throw new Error('The synthetic administrator could not open a session');
}

const readState = (): State => JSON.parse(fs.readFileSync(statePath, 'utf8'));
const save = (name: string, value: unknown) =>
  fs.writeFileSync(path.join(output, `${name}.json`), JSON.stringify(value, null, 2));

/** A session of staff, never the administrator: an administrator bypasses every privilege. */
async function openAs(browser: Browser, profile: string, { camera = true, serviceWorkers = 'allow' as 'allow' | 'block' } = {}) {
  const state = readState();
  const context = await browser.newContext({ baseURL: fixture.baseURL, viewport: viewports.desktop, serviceWorkers });
  // Granting a list refuses everything that is not in it, so nobody has to answer a question.
  await context.grantPermissions(camera ? ['camera'] : [], { origin: fixture.baseURL });
  const { username, password } = state.users[profile];
  const basic = Buffer.from(`${username}:${password}`).toString('base64');
  const session = await context.request.get(`${rest}/session`, { headers: { Authorization: `Basic ${basic}` } });
  expect((await session.json()).authenticated, `${profile} must be able to open a session`).toBeTruthy();
  await json(context.request, 'session', { sessionLocation: state.location, locale: 'es' });
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);
  const problems: string[] = [];
  page.on('pageerror', error => problems.push(error.message.slice(0, 300)));
  page.on('response', response => {
    if (response.status() >= 400 && response.url().includes('/openmrs/')) {
      problems.push(`${response.request().method()} ${response.status()} ${new URL(response.url()).pathname}`);
    }
  });
  return { state, context, page, problems, api: context.request };
}

const shot = (page: Page, name: string) => page.screenshot({ path: path.join(output, `${name}.png`) });
const modal = (page: Page) => page.locator('.cds--modal, [class*=modal i]').filter({ has: page.locator('.cds--modal-header') }).last();
const openAttachments = async (page: Page, patient: string) => {
  await page.goto(`/openmrs/spa/patient/${patient}/chart/Attachments`);
  await page.getByRole('button', { name: /^(Agregar$|Registrar archivos adjuntos)/ }).first().waitFor({ timeout: 90_000 });
};
const openUploader = async (page: Page) => {
  await page.getByRole('button', { name: /^(Agregar$|Registrar archivos adjuntos)/ }).first().click();
  await page.getByRole('tab', { name: 'Subir archivos' }).waitFor();
};
const chooseFiles = async (page: Page, files: Array<{ name: string; mimeType: string; buffer: Buffer }>) => {
  await page.locator('input[type=file]:not([capture])').last().setInputFiles(files);
};

/** Nothing may leave the screen at any width, and every button needs a name. */
async function checkLayout(page: Page, name: string, layout: Entry[]) {
  for (const [device, viewport] of Object.entries(viewports)) {
    await page.setViewportSize(viewport);
    await page.waitForTimeout(700);
    const entry = await page.evaluate(() => {
      const isInsideScroller = (element: Element) => {
        for (let node = element.parentElement; node; node = node.parentElement) {
          if (['auto', 'scroll', 'hidden', 'clip'].includes(getComputedStyle(node).overflowX)) return true;
        }
        return false;
      };
      const visible = (element: Element) => (element as HTMLElement).checkVisibility({ visibilityProperty: true });
      const root = document.querySelector('dialog[open]') ??
        [...document.querySelectorAll('.cds--modal-header')].filter(visible).at(-1)?.parentElement ??
        document.querySelector('main') ?? document.body;
      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        outside: [...root.querySelectorAll('*')]
          .filter(node => visible(node) && node.getBoundingClientRect().right > innerWidth + 1 && !isInsideScroller(node))
          .map(node => `${node.tagName} ${node.className} ${node.textContent?.trim().slice(0, 40)}`).slice(0, 10),
        unnamedButtons: [...root.querySelectorAll('button')]
          // Carbon keeps a hidden dismiss button beside each tab.
          .filter(button => visible(button) && !button.closest('[aria-hidden=true]') && !(button.innerText.trim() || button.getAttribute('aria-label') || button.getAttribute('aria-labelledby')))
          .map(button => button.className).slice(0, 10),
        smallTargets: [...root.querySelectorAll('button, a[href], input:not([type=hidden])')]
          .filter(visible)
          .map(node => ({ box: node.getBoundingClientRect(), text: (node as HTMLElement).innerText?.trim() || node.getAttribute('aria-label') }))
          .filter(({ box }) => box.width > 0 && (box.width < 24 || box.height < 24))
          .map(({ box, text }) => `${text} ${Math.round(box.width)}x${Math.round(box.height)}`).slice(0, 10),
      };
    });
    layout.push({ name, device, ...entry });
    await shot(page, `${name}-${device}`);
    expect.soft(entry.overflow, `${name} ${device}: page overflow`).toBeLessThanOrEqual(1);
    expect.soft(entry.outside, `${name} ${device}: content outside the page`).toEqual([]);
    expect.soft(entry.unnamedButtons, `${name} ${device}: buttons without a name`).toEqual([]);
  }
  await page.setViewportSize(viewports.desktop);
  save(`layout-${name}`, layout.filter(entry => entry.name === name));
}

/**
 * A heavy phone photo stored on its side: 4032x3024 with the EXIF mark that turns it.
 * Shown upright, the top half is red and the bottom half is blue.
 */
async function drawPhonePhoto(page: Page) {
  const base64 = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(4032, 3024);
    const context = canvas.getContext('2d')!;
    const image = context.createImageData(4032, 3024);
    for (let index = 0; index < image.data.length; index += 4) {
      const isLeft = (index / 4) % 4032 < 2016;
      const noise = Math.random() * 60;
      image.data.set([isLeft ? 180 + noise : noise, noise, isLeft ? noise : 180 + noise, 255], index);
    }
    context.putImageData(image, 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.95 });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let start = 0; start < bytes.length; start += 32_768) binary += String.fromCharCode(...bytes.subarray(start, start + 32_768));
    return btoa(binary);
  });
  const jpeg = Buffer.from(base64, 'base64');
  // Orientation 6: the photo has to be turned 90 degrees clockwise to be seen upright.
  const exif = Buffer.from([
    'ffe10022', '457869660000', '4d4d002a00000008', // APP1, "Exif", TIFF header
    '0001', '0112000300000001', '00060000', '00000000', // one entry: orientation = 6
  ].join(''), 'hex');
  return Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
}

const drawImage = async (page: Page, type: 'image/png' | 'image/jpeg', transparent = false) =>
  Buffer.from(await page.evaluate(async ([type, transparent]) => {
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 480;
    const context = canvas.getContext('2d')!;
    if (!transparent) {
      context.fillStyle = '#e0f0e0';
      context.fillRect(0, 0, 640, 480);
    }
    context.fillStyle = '#207040';
    context.fillRect(160, 120, 320, 240);
    return canvas.toDataURL(type as string, 0.9).split(',')[1];
  }, [type, transparent] as const), 'base64');

/** A valid one-page PDF with a sentence, padded when a heavier file is needed. */
function makePdf(padding = 0) {
  const content = 'BT /F1 18 Tf 40 100 Td (Documento de prueba) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let text = `%PDF-1.4\n%${'x'.repeat(padding)}\n`;
  const offsets = objects.map((object, index) => {
    const offset = text.length;
    text += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const start = text.length;
  text += `xref\n0 6\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  return Buffer.from(`${text}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`, 'latin1');
}

/** What the server kept: size, whether it is upright, and the colors at the top and the bottom. */
async function readStored(page: Page, uuid: string) {
  return page.evaluate(async url => {
    const response = await fetch(url);
    const blob = await response.blob();
    const result: Record<string, unknown> = { status: response.status, type: response.headers.get('content-type'), bytes: blob.size };
    if (blob.type.startsWith('image/')) {
      const bitmap = await createImageBitmap(blob);
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d')!;
      context.drawImage(bitmap, 0, 0);
      const colorAt = (x: number, y: number) => [...context.getImageData(Math.floor(bitmap.width * x), Math.floor(bitmap.height * y), 1, 1).data];
      Object.assign(result, { width: bitmap.width, height: bitmap.height, top: colorAt(0.5, 0.1), bottom: colorAt(0.5, 0.9), corner: colorAt(0.02, 0.02) });
    }
    return result;
  }, `${rest}/attachment/${uuid}/bytes`);
}
const listStored = async (api: APIRequestContext, patient: string) =>
  (await json(api, `attachment?patient=${patient}&includeEncounterless=true&v=full`)).results as Array<{ uuid: string; filename: string; comment: string }>;

const messages = async (page: Page) =>
  (await page.locator('.cds--inline-notification, .cds--toast-notification, .cds--actionable-notification').allInnerTexts())
    .map(text => text.replace(/\s+/g, ' ').trim()).filter(Boolean);

test('prepare the synthetic patients and staff', async ({ context }) => {
  test.setTimeout(300_000);
  fs.mkdirSync(output, { recursive: true });
  const api = context.request;
  await openAdminSession(api);
  const location = (await json(api, 'location?tag=Login%20Location&v=default')).results[0]?.uuid ??
    (await json(api, 'location?v=default&limit=1')).results[0].uuid;
  await json(api, 'session', { sessionLocation: location, locale: 'es' });

  const createPatient = async (person: Record<string, unknown>) => {
    const { identifier } = await json(api, 'idgen/identifiersource/8549f706-7e85-4c1d-9424-217d50a2988b/identifier', {});
    return (await json(api, 'patient', {
      identifiers: [{ identifier, identifierType: '05a29f94-c0ed-11e2-94be-8c13b969e334', location, preferred: true }],
      person,
    })).uuid as string;
  };
  const child = await createPatient({
    gender: 'F', birthdate: '2026-06-20', names: [{ givenName: 'Fotografia', familyName: 'Prueba', familyName2: 'Sintetica', preferred: true }],
  });
  const adult = await createPatient({
    gender: 'M', birthdate: '1990-05-14', names: [{ givenName: 'Retrato', familyName: 'Prueba', familyName2: 'Sintetica', preferred: true }],
    attributes: [{ attributeType: insuranceTypeAttribute, value: selfFinancedConcept }],
  });

  const all = async (resource: string) => {
    const found = new Map<string, string>();
    for (let start = 0; ; start += 50) {
      const page = (await json(api, `${resource}?v=custom:(uuid,name,display)&limit=50&startIndex=${start}`)).results;
      page.forEach((item: any) => found.set(item.name ?? item.display, item.uuid));
      if (page.length < 50) return found;
    }
  };
  const roles = await all('role');
  const privileges = await all('privilege');
  const chart: string[] = JSON.parse(fs.readFileSync(new URL('./cred-profile.json', import.meta.url), 'utf8'))
    .filter((name: string) => !['Create Attachments', 'Edit Observations', 'Delete Observations', 'app:hoja.clinica.adjuntos.editar'].includes(name));
  const known = chart.filter(name => privileges.has(name));
  const chartRole = await json(api, 'role', {
    name: 'Prueba hoja clinica', description: 'Synthetic photo runtime check', privileges: known.map(name => ({ uuid: privileges.get(name) })),
  });
  roles.set('Prueba hoja clinica', chartRole.uuid);

  const profiles: Record<string, string[]> = {
    enfermera: ['SIHSALUS Login', 'Provider', 'Enfermera', 'Admision'],
    lectura: ['SIHSALUS Login', 'Provider', 'Prueba hoja clinica', 'SIH SALUS Hoja Clinica Adjuntos'],
    adjuntos: ['SIHSALUS Login', 'Provider', 'Prueba hoja clinica', 'SIH SALUS Hoja Clinica Adjuntos', 'SIH SALUS Hoja Clinica Adjuntos editar'],
    admision: ['SIHSALUS Login', 'Provider', 'Admision'],
  };
  const users: State['users'] = {};
  for (const [profile, names] of Object.entries(profiles)) {
    expect(names.filter(name => !roles.has(name)), `roles of ${profile}`).toEqual([]);
    const username = `prueba.${profile}`;
    const password = `Sintetica-${Date.now()}aA1`;
    const user = await json(api, 'user', {
      username, password, person: { gender: 'F', names: [{ givenName: 'Prueba', familyName: 'Perfil' }] },
      roles: names.map(name => ({ uuid: roles.get(name) })),
    });
    await json(api, 'provider', { person: user.person.uuid, identifier: username });
    users[profile] = { username, password };
  }

  const visitTypes = (await json(api, 'visittype?v=default')).results;
  const startDatetime = new Date(Date.now() - 2 * 3600 * 1000).toISOString().replace('Z', '+0000');
  await json(api, 'visit', { patient: child, visitType: visitTypes[0].uuid, location, startDatetime });
  const settings = (await json(api, 'systemsetting?q=attachments&v=custom:(property,value)&limit=50')).results;
  save('server', { settings, visitTypes: visitTypes.map((type: any) => type.display) });
  fs.writeFileSync(statePath, JSON.stringify({ child, adult, location, users } satisfies State));
});

test('files are refused with a reason, reviewed, sent and shown', async ({ browser }) => {
  test.setTimeout(900_000);
  const { api, context, page, problems, state } = await openAs(browser, 'enfermera');
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    await openAttachments(page, state.child);
    await checkLayout(page, 'empty-list', layout);
    await openUploader(page);
    await page.getByRole('tab', { name: 'Subir archivos' }).click();
    await checkLayout(page, 'choose-files', layout);

    const photo = await drawPhonePhoto(page);
    const png = await drawImage(page, 'image/png', true);
    const small = await drawImage(page, 'image/jpeg');
    report.sent = { photo: photo.length, png: png.length, small: small.length };
    expect(photo.length, 'the test photo must weigh more than the server accepts').toBeGreaterThan(5 * 1024 * 1024);

    const refusals: Record<string, [RegExp, Array<{ name: string; mimeType: string; buffer: Buffer }>]> = {
      heic: [/HEIC/, [{ name: 'iphone.heic', mimeType: 'image/heic', buffer: small }]],
      text: [/notas\.txt/, [{ name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('nota') }]],
      empty: [/vac[ií]o/, [{ name: 'vacia.jpg', mimeType: 'image/jpeg', buffer: Buffer.alloc(0) }]],
      broken: [/./, [{ name: 'rota.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('no es una foto') }]],
      heavyPdf: [/pesado\.pdf/, [{ name: 'pesado.pdf', mimeType: 'application/pdf', buffer: makePdf(6 * 1024 * 1024) }]],
      oneOfTwo: [/notas\.txt/, [
        { name: 'buena.jpg', mimeType: 'image/jpeg', buffer: small }, { name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('nota') },
      ]],
    };
    const refused: Entry = (report.refused = {} as Entry);
    for (const [name, [expected, files]] of Object.entries(refusals)) {
      await chooseFiles(page, files);
      const notice = page.locator('.cds--inline-notification--error').last();
      await notice.waitFor();
      refused[name] = (await notice.innerText()).replace(/\s+/g, ' ');
      expect.soft(refused[name], name).toMatch(expected);
      await shot(page, `refused-${name}`);
      await notice.getByRole('button').click();
    }

    await chooseFiles(page, [
      { name: 'herida brazo.jpg', mimeType: 'image/jpeg', buffer: photo },
      { name: 'sobra.jpg', mimeType: 'image/jpeg', buffer: small },
      { name: 'transparente.png', mimeType: 'image/png', buffer: png },
      { name: 'informe.pdf', mimeType: 'application/pdf', buffer: makePdf() },
    ]);
    const name = page.getByLabel(/Nombre de (imagen|archivo)/);
    await name.waitFor({ timeout: 60_000 });
    await expect(page.getByText('(Archivo 1 de 4)')).toBeVisible();
    await expect(name).toHaveValue('herida brazo');
    await checkLayout(page, 'review-photo', layout);
    await page.getByLabel(/Descripción/).fill('Antebrazo izquierdo');

    // Escape asks first, and keeping returns to what was written.
    await page.keyboard.press('Escape');
    await expect(page.getByText(/Tiene un archivo adjunto sin guardar/)).toBeVisible();
    await checkLayout(page, 'ask-discard', layout);
    await page.getByRole('button', { name: 'Mantener archivo adjunto' }).click();
    await expect(page.getByLabel(/Descripción/)).toHaveValue('Antebrazo izquierdo');
    await page.getByRole('button', { name: 'Agregar adjunto' }).click();

    await expect(name).toHaveValue('sobra');
    await page.getByRole('button', { name: 'Quitar este archivo' }).click();
    await expect(name).toHaveValue('transparente');
    await expect(page.getByText('(Archivo 2 de 3)')).toBeVisible();
    await page.getByRole('button', { name: 'Agregar adjunto' }).click();
    await expect(name).toHaveValue('informe');
    await checkLayout(page, 'review-pdf', layout);
    await page.getByRole('button', { name: 'Agregar adjunto' }).click();
    await expect(page.getByRole('button', { name: 'Agregar más adjuntos' })).toBeEnabled({ timeout: 60_000 });
    report.afterUpload = await messages(page);
    await checkLayout(page, 'upload-finished', layout);
    await page.getByRole('button', { name: 'Cerrar', exact: true }).last().click();

    await expect(page.getByRole('button', { name: 'herida brazo' })).toBeVisible();
    await page.waitForTimeout(4000);
    report.thumbnails = await page.locator('main li img').evaluateAll(images =>
      images.map(image => ({ src: new URL((image as HTMLImageElement).src).pathname, width: (image as HTMLImageElement).naturalWidth })));
    expect.soft(report.thumbnails, 'both photos must show their small copy')
      .toEqual([expect.objectContaining({ width: expect.any(Number) }), expect.objectContaining({ width: expect.any(Number) })]);
    await checkLayout(page, 'gallery', layout);

    const stored = await listStored(api, state.child);
    const details: Entry = (report.stored = {} as Entry);
    for (const { comment, filename, uuid } of stored) details[filename ?? comment] = { comment, ...(await readStored(page, uuid)) };
    save('upload', report);
    const phonePhoto = Object.entries(details).find(([key]) => key.startsWith('herida brazo'))?.[1] as Record<string, any>;
    expect(stored).toHaveLength(3);
    expect.soft(phonePhoto.height, 'the phone photo must be stored upright').toBeGreaterThan(phonePhoto.width);
    expect.soft(phonePhoto.top[0], 'red at the top').toBeGreaterThan(150);
    expect.soft(phonePhoto.bottom[2], 'blue at the bottom').toBeGreaterThan(150);
    const drawing = Object.entries(details).find(([key]) => key.startsWith('transparente'))?.[1] as Record<string, any>;
    expect.soft(drawing.corner[3], 'a transparent drawing stays transparent').toBe(0);

    // Preview: a real dialog, Escape returns to the photo, and the PDF opens as its own page.
    const thumbnail = page.getByRole('button', { name: 'herida brazo' });
    await thumbnail.click();
    const preview = page.getByRole('dialog', { name: 'Vista previa del archivo adjunto' }).or(page.locator('dialog[open]'));
    await expect(preview.first()).toBeVisible();
    await expect(preview.first().getByText('Antebrazo izquierdo')).toBeVisible();
    await checkLayout(page, 'preview-photo', layout);
    await page.keyboard.press('Escape');
    await expect(preview).toHaveCount(0);
    report.focusAfterPreview = await page.evaluate(() => document.activeElement?.getAttribute('aria-label'));
    expect.soft(report.focusAfterPreview, 'the focus returns to the photo').toBe('herida brazo');

    await page.getByRole('button', { name: 'informe' }).click();
    await checkLayout(page, 'preview-pdf', layout);
    const pdfLink = page.getByRole('link', { name: 'Abrir el PDF en otra pestaña' });
    const pdfResponse = await api.get((await pdfLink.getAttribute('href'))!);
    report.pdf = { status: pdfResponse.status(), type: pdfResponse.headers()['content-type'], policy: pdfResponse.headers()['content-security-policy'] };
    expect.soft(report.pdf).toMatchObject({ status: 200, type: expect.stringContaining('application/pdf') });
    const opened = Promise.race([context.waitForEvent('page', { timeout: 20_000 }), page.waitForEvent('download', { timeout: 20_000 })]);
    await pdfLink.click();
    report.pdfOpened = await opened.then(result => ('suggestedFilename' in result ? `download ${result.suggestedFilename()}` : 'tab'), String);
    await page.bringToFront();
    const download = page.waitForEvent('download', { timeout: 20_000 });
    await page.getByRole('link', { name: 'Descargar' }).click();
    report.downloadName = await download.then(file => file.suggestedFilename(), String);
    expect.soft(report.downloadName).toBe('informe.pdf');
    await page.getByRole('button', { name: 'Cerrar vista previa' }).click();

    // Table: sorted by date, and each file has its own named action.
    await page.getByRole('tab', { name: 'Vista de tabla' }).or(page.getByRole('button', { name: 'Vista de tabla' })).first().click();
    await checkLayout(page, 'table', layout);
    await page.getByRole('button', { name: 'Eliminar: transparente' }).click();
    await checkLayout(page, 'ask-delete', layout);
    await page.getByRole('button', { name: 'Eliminar', exact: true }).last().click();
    await expect(page.getByRole('button', { name: 'transparente', exact: true })).toHaveCount(0);
    report.afterDelete = await messages(page);
    expect(await listStored(api, state.child)).toHaveLength(2);
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'upload-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('upload', report);
    save('upload-layout', layout);
    await context.close();
  }
});

test('the camera takes, repeats and sends a photo', async ({ browser }) => {
  test.setTimeout(600_000);
  const { api, context, page, problems, state } = await openAs(browser, 'enfermera');
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    const before = (await listStored(api, state.child)).length;
    await openAttachments(page, state.child);
    await openUploader(page);
    await page.getByRole('tab', { name: 'Cámara' }).click();
    const take = page.getByRole('button', { name: 'Tomar foto' });
    await expect(take).toBeEnabled();
    report.video = await page.locator('video').evaluate((video: HTMLVideoElement) => ({ width: video.videoWidth, height: video.videoHeight }));
    await checkLayout(page, 'camera', layout);
    const cameraOf = () => page.locator('video').evaluate((video: HTMLVideoElement) => (video.srcObject as MediaStream).getVideoTracks()[0].label);
    const first = await cameraOf();
    await page.getByRole('button', { name: 'Cambiar de cámara' }).click();
    await expect.poll(cameraOf).not.toBe(first);
    report.cameras = [first, await cameraOf()];
    await expect(take).toBeEnabled();
    await take.click();
    await expect(page.getByRole('img', { name: 'Vista previa de la imagen' }).or(page.locator('.cds--modal-content img')).first()).toBeVisible();
    await shot(page, 'camera-review');
    await page.getByRole('button', { name: 'Tomar otra vez' }).click();
    await expect(take).toBeEnabled();
    await take.click();
    const name = page.getByLabel('Nombre de imagen');
    await expect(name).toHaveValue(/^Foto \d{4}-\d{2}-\d{2} \d{2}-\d{2}$/);
    await name.fill('Lunar de control');
    await page.getByRole('button', { name: 'Agregar adjunto' }).click();
    await expect(page.getByRole('button', { name: 'Agregar más adjuntos' })).toBeEnabled({ timeout: 60_000 });
    await page.getByRole('button', { name: 'Cerrar', exact: true }).last().click();
    await expect(page.getByRole('button', { name: 'Lunar de control' })).toBeVisible();
    const stored = await listStored(api, state.child);
    expect(stored).toHaveLength(before + 1);
    const photo = stored.find(({ filename }) => filename?.startsWith('Lunar de control'));
    report.stored = { ...photo, ...(await readStored(page, photo!.uuid)) };
    // Nothing keeps the camera on once the window is closed.
    report.camerasLeftOn = await page.locator('video').count();
    expect.soft(report.camerasLeftOn).toBe(0);
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'camera-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('camera', report);
    save('camera-layout', layout);
    await context.close();
  }
});

test('without permission the camera explains it and offers the device', async ({ browser }) => {
  test.setTimeout(300_000);
  const { context, page, problems, state } = await openAs(browser, 'enfermera', { camera: false });
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    await openAttachments(page, state.child);
    await openUploader(page);
    await page.getByRole('tab', { name: 'Cámara' }).click();
    await expect(page.getByText('La cámara no está disponible')).toBeVisible();
    report.messages = await messages(page);
    expect.soft((report.messages as string[]).join(' '), 'it says what to do').toMatch(/Permita/i);
    await checkLayout(page, 'camera-denied', layout);
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Tomar o elegir una foto' }).click();
    await (await chooser).setFiles({ name: 'celular.jpg', mimeType: 'image/jpeg', buffer: await drawImage(page, 'image/jpeg') });
    await expect(page.getByLabel('Nombre de imagen')).toHaveValue('celular');
    await page.getByRole('button', { name: 'Cancelar' }).click();
    await page.getByRole('button', { name: 'Descartar' }).click();
    await expect(page.getByLabel('Nombre de imagen')).toHaveCount(0);
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'camera-denied-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('camera-denied', report);
    save('camera-denied-layout', layout);
    await context.close();
  }
});

test('a failed upload says why and is sent again only when it is safe', async ({ browser }) => {
  test.setTimeout(600_000);
  // The answers below cannot be replaced while the offline worker makes the requests.
  const { api, context, page, problems, state } = await openAs(browser, 'enfermera', { serviceWorkers: 'block' });
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    const small = await (async () => { await openAttachments(page, state.child); return drawImage(page, 'image/jpeg'); })();
    const before = (await listStored(api, state.child)).length;
    const send = async (name: string) => {
      await openUploader(page);
      await page.getByRole('tab', { name: 'Subir archivos' }).click();
      await chooseFiles(page, [{ name: `${name}.jpg`, mimeType: 'image/jpeg', buffer: small }]);
      await page.getByRole('button', { name: 'Agregar adjunto' }).click();
      await page.locator('.cds--modal-content .cds--inline-notification--error, li .cds--inline-notification--error').first().waitFor();
    };
    const answers: Record<string, (route: any) => Promise<void>> = {
      sinPermiso: route => route.fulfill({ status: 403, json: { error: { message: 'detalle interno' } } }),
      error500: route => route.fulfill({ status: 500, json: { error: { message: 'detalle interno' } } }),
      sinRespuesta: route => route.abort('connectionreset'),
    };
    for (const [name, answer] of Object.entries(answers)) {
      await page.route('**/ws/rest/v1/attachment', route => (route.request().method() === 'POST' ? answer(route) : route.continue()));
      await send(name);
      report[name] = { messages: await messages(page), canRetry: await page.getByRole('button', { name: /Volver a intentar/ }).count() };
      expect.soft(JSON.stringify(report[name])).not.toContain('detalle interno');
      await checkLayout(page, `failed-${name}`, layout);
      await page.unroute('**/ws/rest/v1/attachment');
      if (name === 'error500') {
        await page.getByRole('button', { name: `Volver a intentar: ${name}.jpg` }).click();
        await expect(page.getByRole('button', { name: /Volver a intentar/ })).toHaveCount(0);
        await expect(page.getByRole('button', { name: 'Agregar más adjuntos' })).toBeEnabled({ timeout: 60_000 });
      }
      await page.getByRole('button', { name: 'Cerrar', exact: true }).last().click();
    }
    expect.soft(report.sinPermiso).toMatchObject({ canRetry: 0 });
    expect.soft(report.error500).toMatchObject({ canRetry: 1 });
    expect.soft(report.sinRespuesta).toMatchObject({ canRetry: 0 });
    expect(await listStored(api, state.child), 'only the retried file is stored, once').toHaveLength(before + 1);
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'retry-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('retry', report);
    save('retry-layout', layout);
    await context.close();
  }
});

test('staff who only read cannot add or delete', async ({ browser }) => {
  test.setTimeout(300_000);
  const { context, page, problems, state } = await openAs(browser, 'lectura');
  const report: Entry = {};
  try {
    await page.goto(`/openmrs/spa/patient/${state.child}/chart/Attachments`);
    await page.getByRole('button', { name: 'herida brazo' }).waitFor({ timeout: 90_000 });
    await shot(page, 'reader-gallery');
    await expect.soft(page.getByRole('button', { name: 'Agregar', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'herida brazo' }).click();
    await expect.soft(page.locator('dialog[open]').getByRole('button', { name: 'Eliminar' })).toHaveCount(0);
    await shot(page, 'reader-preview');
    await page.keyboard.press('Escape');
    await page.getByRole('tab', { name: 'Vista de tabla' }).or(page.getByRole('button', { name: 'Vista de tabla' })).first().click();
    await expect.soft(page.getByRole('button', { name: /^Eliminar/ })).toHaveCount(0);
    await shot(page, 'reader-table');
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'reader-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('reader', report);
    await context.close();
  }
});

test('the attachments role adds files and learns why it cannot delete', async ({ browser }) => {
  test.setTimeout(300_000);
  const { api, context, page, problems, state } = await openAs(browser, 'adjuntos');
  const report: Entry = {};
  try {
    await openAttachments(page, state.child);
    const before = (await listStored(api, state.child)).length;
    await openUploader(page);
    await page.getByRole('tab', { name: 'Subir archivos' }).click();
    await chooseFiles(page, [{ name: 'del rol.jpg', mimeType: 'image/jpeg', buffer: await drawImage(page, 'image/jpeg') }]);
    await page.getByRole('button', { name: 'Agregar adjunto' }).click();
    await expect(page.getByRole('button', { name: 'Agregar más adjuntos' })).toBeEnabled({ timeout: 60_000 });
    report.upload = await messages(page);
    await shot(page, 'role-upload');
    await page.getByRole('button', { name: 'Cerrar', exact: true }).last().click();
    expect.soft(await listStored(api, state.child)).toHaveLength(before + 1);
    await page.getByRole('button', { name: 'del rol' }).click();
    await page.locator('dialog[open]').getByRole('button', { name: 'Eliminar' }).click();
    await page.getByRole('button', { name: 'Eliminar', exact: true }).last().click();
    await page.locator('.cds--toast-notification, .cds--actionable-notification, .cds--inline-notification').first().waitFor();
    report.delete = await messages(page);
    await shot(page, 'role-delete');
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'role-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('role', report);
    await context.close();
  }
});

test('the visit note keeps and saves its images', async ({ browser }) => {
  test.setTimeout(600_000);
  const { api, context, page, problems, state } = await openAs(browser, 'enfermera');
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    await page.goto(`/openmrs/spa/patient/${state.child}/chart/Patient%20Summary`);
    await page.getByRole('button', { name: 'Resumen de consulta' }).first().click({ timeout: 90_000 });
    const add = page.getByRole('button', { name: 'Agregar imagen' });
    await add.waitFor();
    const saveNote = page.getByRole('button', { name: 'Guardar y cerrar' });
    await expect.soft(saveNote).toBeDisabled();
    const addImages = async (...names: string[]) => {
      const buffer = await drawImage(page, 'image/jpeg');
      await add.click();
      await page.getByRole('tab', { name: 'Subir archivos' }).click();
      await chooseFiles(page, names.map(name => ({ name, mimeType: 'image/jpeg', buffer })));
      for (let index = 0; index < names.length; index += 1) await page.getByRole('button', { name: 'Usar foto' }).click();
    };
    await addImages('uno.jpg', 'dos.jpg');
    await addImages('tres.jpg');
    await page.getByRole('button', { name: 'Quitar imagen: dos.jpg' }).click();
    report.images = await page.getByRole('button', { name: /^Quitar imagen/ }).evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')));
    expect.soft(report.images).toEqual(['Quitar imagen: uno.jpg', 'Quitar imagen: tres.jpg']);
    await expect(saveNote).toBeEnabled();
    await page.getByRole('button', { name: /^Quitar imagen/ }).first().scrollIntoViewIfNeeded();
    await checkLayout(page, 'note-images', layout);

    // Closing with images that were not saved must ask first.
    await page.getByRole('button', { name: 'Descartar' }).first().click();
    await page.waitForTimeout(1500);
    report.closeQuestion = (await page.locator('.cds--modal-container, [class*=modal i]').filter({ visible: true }).allInnerTexts()).join(' ').replace(/\s+/g, ' ').slice(0, 300);
    expect.soft(report.closeQuestion, 'closing asks about the images').toMatch(/guard|descart/i);
    await shot(page, 'note-close-question');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: /^Quitar imagen/ })).toHaveCount(2);

    const before = (await listStored(api, state.child)).length;
    const pick = async (id: string, text: string) => {
      const box = page.locator(`#${id}`);
      await box.scrollIntoViewIfNeeded();
      await box.fill(text);
      // The buttons of the images are also in a list, but they only have an icon.
      const option = page.locator('form li button').filter({ visible: true, hasNot: page.locator('svg') }).first();
      await option.waitFor();
      const label = (await option.innerText()).replace(/\s+/g, ' ');
      await option.click();
      return label;
    };
    report.diagnosis = await pick('primaryDiagnosisSearch', 'anemia');
    await page.locator('label[for="tipo-primary-0-p"]').click().catch(() => undefined);
    report.service = await pick('codigoPrestacionalSearch', 'consulta');
    await shot(page, 'note-filled');
    await saveNote.click();
    await page.waitForTimeout(8000);
    report.messages = await messages(page);
    await shot(page, 'note-saved');
    report.addedAttachments = (await listStored(api, state.child)).length - before;
    expect.soft(report.addedAttachments, 'both images are stored with the note').toBe(2);
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'note-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('note', report);
    save('note-layout', layout);
    await context.close();
  }
});

test('the photo of the patient is taken at registration and shown in the chart', async ({ browser }) => {
  test.setTimeout(600_000);
  const { context, page, problems, state } = await openAs(browser, 'enfermera');
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    await page.goto(`/openmrs/spa/patient/${state.adult}/edit`);
    const take = page.getByRole('button', { name: 'Tomar foto' });
    await take.click({ timeout: 90_000 });
    // The same words name the button of the page and the one of the window.
    const shutter = page.locator('.cds--modal-content').getByRole('button', { name: 'Tomar foto' });
    await expect(shutter).toBeEnabled();
    await checkLayout(page, 'registration-camera', layout);
    await shutter.click();
    await expect(page.getByLabel('Nombre de imagen')).toHaveCount(0);
    await checkLayout(page, 'registration-review', layout);
    await page.getByRole('button', { name: 'Usar foto' }).click();
    await expect(page.getByRole('button', { name: 'Quitar', exact: true })).toBeVisible();
    await checkLayout(page, 'registration-photo', layout);
    await page.getByRole('button', { name: /Actualizar paciente/i }).first().click();
    await page.waitForTimeout(6000);
    report.messages = await messages(page);
    await shot(page, 'registration-saved');
    await page.waitForURL(/\/chart/, { timeout: 60_000 });
    const avatar = page.getByRole('img', { name: /Foto de perfil/i }).or(page.locator('img[title]')).first();
    await avatar.waitFor({ timeout: 60_000 });
    report.avatar = await avatar.evaluate((image: HTMLImageElement) => ({ src: new URL(image.src).pathname.replace(/[\w-]{36}/g, ':uuid'), sameOrigin: new URL(image.src).origin === location.origin, width: image.naturalWidth, alt: image.alt }));
    expect.soft(report.avatar).toMatchObject({ sameOrigin: true });
    expect.soft((report.avatar as any).width).toBeGreaterThan(0);
    await shot(page, 'registration-chart');
    // Editing again shows the stored photo in the form.
    await page.goto(`/openmrs/spa/patient/${state.adult}/edit`);
    await take.waitFor({ timeout: 90_000 });
    await page.waitForTimeout(4000);
    report.photoInForm = await page.locator('img[alt="Vista previa de la imagen"], form img').evaluateAll(images =>
      images.map(image => ({ src: (image as HTMLImageElement).src.slice(0, 60), width: (image as HTMLImageElement).naturalWidth })));
    await shot(page, 'registration-edit-again');
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'registration-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('registration', report);
    save('registration-layout', layout);
    await context.close();
  }
});

test('admission staff do not see a photo field they cannot save', async ({ browser }) => {
  test.setTimeout(300_000);
  const { context, page, problems } = await openAs(browser, 'admision');
  const report: Entry = {};
  const layout: Entry[] = [];
  try {
    await page.goto('/openmrs/spa/patient-registration');
    await page.locator('#givenName').waitFor({ timeout: 90_000 });
    await page.waitForTimeout(3000);
    await expect.soft(page.getByRole('button', { name: 'Tomar foto' })).toHaveCount(0);
    await checkLayout(page, 'admission-registration', layout);
  } catch (error) {
    report.failed = String(error).slice(0, 800);
    await shot(page, 'admission-failed');
    throw error;
  } finally {
    report.problems = [...new Set(problems)];
    save('admission', report);
    save('admission-layout', layout);
    await context.close();
  }
});
