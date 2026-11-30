/** Entrega 3 - comportamiento cuando el servidor NO tiene claves VAPID (push desactivado) y arranque de la cola. */
jest.mock('web-push', () => ({ setVapidDetails: jest.fn(), sendNotification: jest.fn() }));
const request = require('supertest');

describe('Sin claves VAPID', () => {
  let app, push, pool, token;
  beforeAll(async () => {
    delete process.env.VAPID_PUBLIC_KEY; delete process.env.VAPID_PRIVATE_KEY;
    jest.isolateModules(() => { app = require('../../src/app'); push = require('../../src/services/push'); pool = require('../../src/db/database').pool; });
    await require('../../src/db/database').initDb();
    await pool.query('TRUNCATE users CASCADE');
    const u = { name: 'Ana', email: 'ana@sinvapid.test', password: 'clave1234' };
    await request(app).post('/api/auth/register').send(u);
    token = (await request(app).post('/api/auth/login').send(u)).body.token;
  });
  afterAll(() => pool.end());

  test('habilitado() es false y la clave publica responde 503 con mensaje claro', async () => {
    expect(push.habilitado()).toBe(false);
    const r = await request(app).get('/api/push/public-key').set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(503); expect(r.body.message).toMatch(/no estan configuradas/);
  });
  test('notificarTodos y procesarCola no hacen nada ni lanzan errores', async () => {
    expect(await push.notificarTodos('t', 'c', '/')).toEqual({ enviados: 0, encolados: 0 });
    expect(await push.procesarCola()).toBe(0);
  });
  test('iniciarCola no arranca temporizador sin configuracion', () => {
    jest.useFakeTimers(); push.iniciarCola(10); expect(jest.getTimerCount()).toBe(0); jest.useRealTimers();
  });
});

describe('Claves VAPID mal escritas', () => {
  test('el servidor no se cae: push desactivado y mensaje en el registro', () => {
    process.env.VAPID_PUBLIC_KEY = 'mal'; process.env.VAPID_PRIVATE_KEY = 'mal';
    const log = jest.spyOn(console, 'error').mockImplementation(() => {});
    let push;
    jest.isolateModules(() => {
      require('web-push').setVapidDetails.mockImplementationOnce(() => { throw new Error('Vapid private key should be 32 bytes long when decoded.'); });
      push = require('../../src/services/push');
    });
    let resultado; expect(() => { resultado = push.habilitado(); }).not.toThrow();
    expect(resultado).toBe(false);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('claves VAPID invalidas'), expect.any(String));
    log.mockRestore();
  });
});

describe('Cola con claves VAPID', () => {
  test('iniciarCola programa un temporizador que no impide cerrar el proceso', () => {
    process.env.VAPID_PUBLIC_KEY = 'pub'; process.env.VAPID_PRIVATE_KEY = 'priv';
    let push; jest.isolateModules(() => { push = require('../../src/services/push'); });
    jest.useFakeTimers(); push.iniciarCola(10); push.iniciarCola(10);   // segunda llamada: no duplica
    expect(jest.getTimerCount()).toBe(1);
    jest.clearAllTimers(); jest.useRealTimers();
  });
});
