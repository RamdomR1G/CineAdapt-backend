/**
 * Entrega 3 - notificaciones push. Pruebas unitarias (reglas de zona horaria) e integracion (API + PostgreSQL reales).
 * El servicio push externo se sustituye por un doble: no se envian avisos reales.
 */
process.env.VAPID_PUBLIC_KEY = 'clave-publica-de-prueba';
process.env.VAPID_PRIVATE_KEY = 'clave-privada-de-prueba';
jest.mock('web-push', () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }));
const webpush = require('web-push');
const request = require('supertest');
const app = require('../../src/app');
const push = require('../../src/services/push');
const { pool, prepararBD, limpiarBD, cerrarBD } = require('../helpers/db');

const U = (iso) => new Date(iso);

describe('Reglas de zona horaria (unitarias)', () => {
  test('zonaValida acepta zonas IANA y rechaza basura, vacios y nulos', () => {
    expect(push.zonaValida('America/Mexico_City')).toBe(true);
    expect(push.zonaValida('UTC')).toBe(true);
    for (const x of ['Marte/Olimpo', '', null, undefined, 123, 'a'.repeat(65)]) expect(push.zonaValida(x)).toBe(false);
  });
  test.each([
    ['2026-11-24T13:59:00Z', true],    // 07:59 en Ciudad de Mexico
    ['2026-11-24T14:00:00Z', false],   // 08:00
    ['2026-11-25T03:59:00Z', false],   // 21:59
    ['2026-11-25T04:00:00Z', true],    // 22:00
    ['2026-11-24T08:00:00Z', true],    // 02:00
  ])('Ciudad de Mexico %s -> horario silencioso=%s', (iso, esperado) => {
    expect(push.esHorarioSilencioso('America/Mexico_City', U(iso))).toBe(esperado);
  });
  test('en horario permitido el envio es inmediato', () => {
    const ahora = U('2026-11-24T16:00:00Z');
    expect(push.proximoEnvio('America/Mexico_City', ahora)).toEqual(ahora);
  });
  test('a las 23:30 locales el envio se programa para las 08:00 (8 h 30 min despues)', () => {
    expect(push.proximoEnvio('America/Mexico_City', U('2026-11-25T05:30:00Z'))).toEqual(U('2026-11-25T14:00:00Z'));
  });
  test('a las 03:15 locales el envio se programa para las 08:00 del mismo dia (4 h 45 min)', () => {
    expect(push.proximoEnvio('America/Mexico_City', U('2026-11-24T09:15:00Z'))).toEqual(U('2026-11-24T14:00:00Z'));
  });
  test('zona invalida cae a UTC sin lanzar excepcion', () => {
    expect(() => push.esHorarioSilencioso('basura', U('2026-11-24T12:00:00Z'))).not.toThrow();
    expect(push.esHorarioSilencioso('basura', U('2026-11-24T12:00:00Z'))).toBe(false);
  });
  test('el payload usa el formato del service worker de Angular y abre la pagina del titulo', () => {
    const p = push.armarPayload('CineAdapt', 'Nueva pelicula', '/detail/7');
    expect(p.notification.title).toBe('CineAdapt');
    expect(p.notification.data.onActionClick.default).toEqual({ operation: 'navigateLastFocusedOrOpen', url: '/detail/7' });
  });
});

const SUB = (n, extra = {}) => ({ subscription: { endpoint: `https://push.ejemplo.test/${n}`, keys: { p256dh: 'p'.repeat(20), auth: 'a'.repeat(10) } }, timezone: 'America/Mexico_City', ...extra });
let tokenUser, tokenAdmin, userId;
beforeAll(prepararBD); afterAll(cerrarBD);
beforeEach(async () => {
  await limpiarBD(); webpush.sendNotification.mockReset(); webpush.sendNotification.mockResolvedValue({});
  const reg = { name: 'Ana', email: 'ana@push.test', password: 'clave1234' };
  await request(app).post('/api/auth/register').send(reg);
  tokenUser = (await request(app).post('/api/auth/login').send(reg)).body.token;
  userId = (await pool.query("SELECT id FROM users WHERE email='ana@push.test'")).rows[0].id;
  const adm = { name: 'Admin', email: 'admin@push.test', password: 'clave1234' };
  await request(app).post('/api/auth/register').send(adm);
  await pool.query("UPDATE users SET role='admin' WHERE email=$1", [adm.email]);
  tokenAdmin = (await request(app).post('/api/auth/login').send(adm)).body.token;
});
const H = (t) => ({ Authorization: `Bearer ${t}` });

describe('API de suscripcion (integracion)', () => {
  test('GET /push/public-key sin token -> 401; con token -> 200 y la clave', async () => {
    expect((await request(app).get('/api/push/public-key')).status).toBe(401);
    const r = await request(app).get('/api/push/public-key').set(H(tokenUser));
    expect(r.status).toBe(200); expect(r.body.publicKey).toBe('clave-publica-de-prueba');
  });
  test('POST /push/subscribe guarda solo endpoint, llaves y zona horaria (201) y es idempotente', async () => {
    const r1 = await request(app).post('/api/push/subscribe').set(H(tokenUser)).send(SUB(1));
    const r2 = await request(app).post('/api/push/subscribe').set(H(tokenUser)).send(SUB(1, { timezone: 'Asia/Tokyo' }));
    expect(r1.status).toBe(201); expect(r2.status).toBe(201);
    const { rows } = await pool.query('SELECT * FROM push_subscriptions');
    expect(rows).toHaveLength(1);
    expect(rows[0].timezone).toBe('Asia/Tokyo');
    expect(Object.keys(rows[0]).join()).not.toMatch(/lat|lon|coord/i);   // privacidad: no hay columnas de ubicacion
  });
  test('sin token -> 401; suscripcion o zona invalidas -> 400 y nada se guarda', async () => {
    expect((await request(app).post('/api/push/subscribe').send(SUB(1))).status).toBe(401);
    expect((await request(app).post('/api/push/subscribe').set(H(tokenUser)).send({})).status).toBe(400);
    expect((await request(app).post('/api/push/subscribe').set(H(tokenUser)).send({ ...SUB(1), subscription: { endpoint: 'http://inseguro.test/1', keys: { p256dh: 'x', auth: 'y' } } })).status).toBe(400);
    expect((await request(app).post('/api/push/subscribe').set(H(tokenUser)).send(SUB(1, { timezone: 'Marte/Olimpo' }))).status).toBe(400);
    expect((await pool.query('SELECT 1 FROM push_subscriptions')).rowCount).toBe(0);
  });
  test('DELETE /push/subscribe da de baja solo la suscripcion propia', async () => {
    await request(app).post('/api/push/subscribe').set(H(tokenUser)).send(SUB(1));
    const ajeno = await request(app).delete('/api/push/subscribe').set(H(tokenAdmin)).send({ endpoint: SUB(1).subscription.endpoint });
    expect(ajeno.status).toBe(200);
    expect((await pool.query('SELECT 1 FROM push_subscriptions')).rowCount).toBe(1);
    await request(app).delete('/api/push/subscribe').set(H(tokenUser)).send({ endpoint: SUB(1).subscription.endpoint }).expect(200);
    expect((await pool.query('SELECT 1 FROM push_subscriptions')).rowCount).toBe(0);
    expect((await request(app).delete('/api/push/subscribe').set(H(tokenUser)).send({})).status).toBe(400);
  });
});

describe('Envio respetando la zona horaria (integracion)', () => {
  const dosZonas = async () => {
    await pool.query("INSERT INTO push_subscriptions (user_id,endpoint,p256dh,auth,timezone) VALUES ($1,'https://push.ejemplo.test/mx','p','a','America/Mexico_City'),($1,'https://push.ejemplo.test/jp','p','a','Asia/Tokyo')", [userId]);
  };
  test('a las 10:00 en Mexico se envia al instante; en Tokio (01:00) se encola hasta las 08:00 locales', async () => {
    await dosZonas();
    const r = await push.notificarTodos('CineAdapt', 'Nueva pelicula', '/detail/1', U('2026-11-24T16:00:00Z'));
    expect(r).toEqual({ enviados: 1, encolados: 1 });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(1);
    expect(webpush.sendNotification.mock.calls[0][0].endpoint).toMatch(/\/mx$/);
    expect(webpush.sendNotification.mock.calls[0][1]).toContain('Nueva pelicula');
    expect((await pool.query('SELECT 1 FROM push_queue')).rowCount).toBe(1);
  });
  test('la cola no envia antes de la hora y envia a las 08:00 de Tokio (23:00 UTC)', async () => {
    await dosZonas();
    await push.notificarTodos('CineAdapt', 'Nueva pelicula', '/detail/1', U('2026-11-24T16:00:00Z'));
    webpush.sendNotification.mockClear();
    expect(await push.procesarCola(U('2026-11-24T22:59:00Z'))).toBe(0);
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect(await push.procesarCola(U('2026-11-24T23:00:00Z'))).toBe(1);
    expect(webpush.sendNotification.mock.calls[0][0].endpoint).toMatch(/\/jp$/);
    expect((await pool.query('SELECT 1 FROM push_queue')).rowCount).toBe(0);
  });
  test('si el servicio push responde 410 la suscripcion se elimina (dispositivo dado de baja)', async () => {
    await dosZonas();
    webpush.sendNotification.mockRejectedValueOnce(Object.assign(new Error('gone'), { statusCode: 410 }));
    const r = await push.notificarTodos('CineAdapt', 'x', '/', U('2026-11-24T16:00:00Z'));
    expect(r.enviados).toBe(0);
    expect((await pool.query("SELECT 1 FROM push_subscriptions WHERE endpoint LIKE '%/mx'")).rowCount).toBe(0);
  });
  test('un error temporal (500) no borra la suscripcion', async () => {
    await dosZonas();
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    webpush.sendNotification.mockRejectedValueOnce(Object.assign(new Error('fallo'), { statusCode: 500 }));
    await push.notificarTodos('CineAdapt', 'x', '/', U('2026-11-24T16:00:00Z'));
    expect((await pool.query('SELECT 1 FROM push_subscriptions')).rowCount).toBe(2);
    log.mockRestore();
  });
});

describe('Al publicar contenido el administrador dispara el push', () => {
  const esperarEnvio = async () => { for (let i = 0; i < 40 && !webpush.sendNotification.mock.calls.length; i++) await new Promise((r) => setTimeout(r, 25)); };
  test('POST /admin/content con status published envia el aviso a los suscritos', async () => {
    await pool.query("INSERT INTO push_subscriptions (user_id,endpoint,p256dh,auth,timezone) VALUES ($1,'https://push.ejemplo.test/mx','p','a','UTC')", [userId]);
    const ahora = new Date(); const h = ahora.getUTCHours();
    const r = await request(app).post('/api/admin/content').set(H(tokenAdmin)).send({ title: 'Estreno', description: 'Sinopsis', type: 'movie', status: 'published' });
    expect(r.status).toBe(201);
    await esperarEnvio();
    const enHorario = h >= push.HORA_INICIO && h < push.HORA_FIN;   // la prueba usa UTC y la hora real del reloj
    expect(webpush.sendNotification.mock.calls.length).toBe(enHorario ? 1 : 0);
    if (!enHorario) expect((await pool.query('SELECT 1 FROM push_queue')).rowCount).toBe(1);
  });
  test('un borrador no envia ningun aviso', async () => {
    await pool.query("INSERT INTO push_subscriptions (user_id,endpoint,p256dh,auth,timezone) VALUES ($1,'https://push.ejemplo.test/mx','p','a','UTC')", [userId]);
    await request(app).post('/api/admin/content').set(H(tokenAdmin)).send({ title: 'Borrador', description: 'Sinopsis', type: 'movie', status: 'draft' }).expect(201);
    await new Promise((r) => setTimeout(r, 150));
    expect(webpush.sendNotification).not.toHaveBeenCalled();
    expect((await pool.query('SELECT 1 FROM push_queue')).rowCount).toBe(0);
  });
  async function episodio(status) {
    await pool.query("INSERT INTO push_subscriptions (user_id,endpoint,p256dh,auth,timezone) VALUES ($1,'https://push.ejemplo.test/mx','p','a','UTC')", [userId]);
    const c = await request(app).post('/api/admin/content').set(H(tokenAdmin)).send({ title: 'Serie', description: 'Sinopsis', type: 'series', status });
    const t = await request(app).post('/api/admin/seasons').set(H(tokenAdmin)).send({ content_id: c.body.id, season_number: 1 });
    await new Promise((r) => setTimeout(r, 150));
    webpush.sendNotification.mockClear(); await pool.query('DELETE FROM push_queue');
    const e = await request(app).post('/api/admin/episodes').set(H(tokenAdmin)).send({ season_id: t.body.id, episode_number: 2, title: 'Capitulo' });
    expect(e.status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    return webpush.sendNotification.mock.calls.length + (await pool.query('SELECT 1 FROM push_queue')).rowCount;
  }
  test('un episodio nuevo de una serie publicada genera un aviso (inmediato o en cola segun la hora)', async () => {
    expect(await episodio('published')).toBe(1);
  });
  test('un episodio nuevo de una serie en borrador no genera aviso', async () => {
    expect(await episodio('draft')).toBe(0);
  });
});
