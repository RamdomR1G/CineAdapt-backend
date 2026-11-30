/**
 * Entrega 3 - Notificaciones push (Web Push + VAPID).
 * Regla de zona horaria: el aviso se entrega al instante si la hora local del usuario esta entre
 * 08:00 y 21:59; si no, se guarda en la cola y se envia a las 08:00 locales. La zona horaria es el unico
 * dato derivado del GPS que llega al servidor (texto, por ejemplo America/Mexico_City).
 */
const webpush = require('web-push');
const { pool } = require('../db/database');

const HORA_INICIO = 8;    // primera hora local en la que se permite avisar
const HORA_FIN    = 22;   // desde esta hora local ya no se avisa

let configurado = false;
function configurar() {
  if (configurado) return true;
  const { VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY } = process.env;
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return false;
  try {
    webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:soporte@cineadapt.app', VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
  } catch (e) {
    // Una clave mal escrita no debe tumbar el servidor: se desactiva el push y se avisa en el registro
    console.error('[PUSH] claves VAPID invalidas, push desactivado:', e.message);
    return false;
  }
  configurado = true;
  return true;
}
const habilitado = () => configurar();
const clavePublica = () => process.env.VAPID_PUBLIC_KEY || null;

/** true si el texto es una zona horaria IANA valida (America/Mexico_City, UTC...). */
function zonaValida(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
}

/** Hora y minuto locales de una fecha en una zona horaria. */
function horaLocal(tz, fecha = new Date()) {
  const p = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(fecha);
  return { h: Number(p.find((x) => x.type === 'hour').value), m: Number(p.find((x) => x.type === 'minute').value) };
}

/** true si en esa zona es horario de descanso (antes de las 08:00 o desde las 22:00). */
function esHorarioSilencioso(tz, fecha = new Date()) {
  const { h } = horaLocal(zonaValida(tz) ? tz : 'UTC', fecha);
  return h < HORA_INICIO || h >= HORA_FIN;
}

/** Momento (Date) en que sera la proxima 08:00 local; si ya es horario permitido devuelve la misma fecha. */
function proximoEnvio(tz, fecha = new Date()) {
  const zona = zonaValida(tz) ? tz : 'UTC';
  if (!esHorarioSilencioso(zona, fecha)) return fecha;
  const { h, m } = horaLocal(zona, fecha);
  const minutos = (((HORA_INICIO - h) * 60 - m) + 1440) % 1440;
  return new Date(fecha.getTime() + minutos * 60000);
}

/** Envia un aviso a una suscripcion. Devuelve true si se entrego; borra la suscripcion si el servicio push la dio de baja. */
async function enviar(sub, payload) {
  if (!configurar()) return false;
  try {
    await webpush.sendNotification(
      { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
      JSON.stringify(payload),
      { TTL: 86400 }
    );
    return true;
  } catch (e) {
    if (e.statusCode === 404 || e.statusCode === 410) await pool.query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]);
    else console.error('[PUSH] no se pudo enviar:', e.statusCode || e.message);
    return false;
  }
}

/** Formato que entiende el service worker de Angular (muestra la notificacion y abre la URL al tocarla). */
function armarPayload(titulo, cuerpo, url) {
  return { notification: {
    title: titulo, body: cuerpo, icon: 'icons/icon-192x192.png', badge: 'icons/icon-192x192.png', tag: 'cineadapt',
    data: { onActionClick: { default: { operation: 'navigateLastFocusedOrOpen', url: url || '/' } } },
  } };
}

/**
 * Avisa a todas las suscripciones: ahora si es horario permitido, en la cola si no.
 * Devuelve { enviados, encolados }.
 */
async function notificarTodos(titulo, cuerpo, url, ahora = new Date()) {
  const r = { enviados: 0, encolados: 0 };
  if (!configurar()) return r;
  const { rows: subs } = await pool.query('SELECT * FROM push_subscriptions');
  const payload = armarPayload(titulo, cuerpo, url);
  for (const s of subs) {
    if (!esHorarioSilencioso(s.timezone, ahora)) {
      if (await enviar(s, payload)) r.enviados++;
    } else {
      await pool.query('INSERT INTO push_queue (subscription_id, payload, send_at) VALUES ($1,$2,$3)', [s.id, payload, proximoEnvio(s.timezone, ahora)]);
      r.encolados++;
    }
  }
  return r;
}

/** Envia lo que ya toca de la cola. Se ejecuta cada minuto. Devuelve cuantos avisos salieron. */
async function procesarCola(ahora = new Date()) {
  if (!configurar()) return 0;
  const { rows } = await pool.query(
    `DELETE FROM push_queue q USING push_subscriptions s
      WHERE q.subscription_id = s.id AND q.send_at <= $1
      RETURNING q.payload, s.id, s.endpoint, s.p256dh, s.auth`, [ahora]);
  let n = 0;
  for (const f of rows) if (await enviar(f, f.payload)) n++;
  return n;
}

let temporizador = null;
function iniciarCola(cadaMs = 60000) {
  if (temporizador || !configurar()) return;
  temporizador = setInterval(() => procesarCola().catch((e) => console.error('[PUSH] cola:', e.message)), cadaMs);
  temporizador.unref();
}

module.exports = { habilitado, clavePublica, zonaValida, esHorarioSilencioso, proximoEnvio, armarPayload, notificarTodos, procesarCola, iniciarCola, enviar, HORA_INICIO, HORA_FIN };
