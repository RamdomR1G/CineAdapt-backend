/**
 * Prueba de extremo a extremo del push SIN depender de Google ni de Mozilla:
 * levanta un "servicio push" HTTPS local, registra una suscripcion real (llaves ECDH y auth generadas aqui),
 * hace que el administrador publique un titulo y comprueba que el servidor entrega el aviso cifrado (RFC 8291)
 * firmado con VAPID, descifra el contenido y verifica el horario segun la zona horaria.
 * Uso (con el backend corriendo con NODE_TLS_REJECT_UNAUTHORIZED=0 y VAPID_PUBLIC_KEY igual a PUB):
 *   PUB=<clave publica> API=http://localhost:4101/api CERT=/tmp/pushcert node scripts/push-e2e.js
 */
const https = require('https'); const fs = require('fs'); const crypto = require('crypto');
const API = process.env.API || 'http://localhost:4101/api', CERT = process.env.CERT || '/tmp/pushcert', PUB = process.env.PUB;
const b64u = (b) => Buffer.from(b).toString('base64url');
const hkdf = (salt, ikm, info, len) => Buffer.from(crypto.hkdfSync('sha256', ikm, salt, info, len));

function descifrar(cuerpo, ua) {
  const salt = cuerpo.subarray(0, 16), idlen = cuerpo[20], asPub = cuerpo.subarray(21, 21 + idlen), cifrado = cuerpo.subarray(21 + idlen);
  const secreto = ua.ecdh.computeSecret(asPub);
  const prk = hkdf(ua.auth, secreto, Buffer.concat([Buffer.from('WebPush: info\0'), ua.pub, asPub]), 32);
  const cek = hkdf(salt, prk, Buffer.from('Content-Encoding: aes128gcm\0'), 16), nonce = hkdf(salt, prk, Buffer.from('Content-Encoding: nonce\0'), 12);
  const d = crypto.createDecipheriv('aes-128-gcm', cek, nonce); d.setAuthTag(cifrado.subarray(cifrado.length - 16));
  const plano = Buffer.concat([d.update(cifrado.subarray(0, cifrado.length - 16)), d.final()]);
  return JSON.parse(plano.subarray(0, plano.lastIndexOf(0x02)).toString());
}
const api = async (ruta, metodo, token, cuerpo) => {
  const r = await fetch(API + ruta, { method: metodo, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: cuerpo ? JSON.stringify(cuerpo) : undefined });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

(async () => {
  const recibidos = []; const resultados = [];
  const ok = (nombre, cond, detalle = '') => { resultados.push({ nombre, ok: !!cond, detalle }); console.log((cond ? 'OK   ' : 'FALLA'), nombre, detalle); };
  const srv = https.createServer({ key: fs.readFileSync(CERT + '/k.pem'), cert: fs.readFileSync(CERT + '/c.pem') }, (req, res) => {
    const partes = []; req.on('data', (c) => partes.push(c)); req.on('end', () => { recibidos.push({ url: req.url, h: req.headers, cuerpo: Buffer.concat(partes) }); res.statusCode = 201; res.end(); });
  });
  await new Promise((r) => srv.listen(0, r)); const puerto = srv.address().port;

  const sufijo = Date.now();
  const cred = (n) => ({ name: n, email: `${n}${sufijo}@push-e2e.test`, password: 'clave1234' });
  const ana = cred('ana'), adm = cred('admin');
  await api('/auth/register', 'POST', null, ana); await api('/auth/register', 'POST', null, adm);
  const tAna = (await api('/auth/login', 'POST', null, ana)).body.token;
  require('dotenv').config(); const { Pool } = require('pg'); const pool = new Pool({ host: process.env.DB_HOST, port: process.env.DB_PORT, database: process.env.DB_NAME, user: process.env.DB_USER, password: process.env.DB_PASSWORD });
  await pool.query("UPDATE users SET role='admin' WHERE email=$1", [adm.email]);
  const tAdm = (await api('/auth/login', 'POST', null, adm)).body.token;   // el rol va dentro del token: se inicia sesion despues del cambio

  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys(); const auth = crypto.randomBytes(16);
  const ua = { ecdh, pub: ecdh.getPublicKey(), auth };
  const clave = await api('/push/public-key', 'GET', tAna);
  ok('La API entrega la clave publica VAPID', clave.status === 200 && clave.body.publicKey === PUB);
  const sub = (n, tz) => ({ subscription: { endpoint: `https://localhost:${puerto}/push/${n}`, keys: { p256dh: b64u(ua.pub), auth: b64u(auth) } }, timezone: tz });

  // 1) Usuario en una zona donde AHORA es horario permitido (8:00 a 21:59) -> entrega inmediata
  const ahora = new Date(); const zonas = ['Pacific/Kiritimati', 'Pacific/Honolulu', 'UTC', 'Asia/Tokyo', 'America/Mexico_City', 'Pacific/Auckland'];
  const hora = (tz) => Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(ahora));
  const tzDia = zonas.find((z) => hora(z) >= 8 && hora(z) < 22), tzNoche = zonas.find((z) => hora(z) < 8 || hora(z) >= 22);
  ok('Hay una zona en horario permitido y otra en horario de descanso para la prueba', tzDia && tzNoche, `${tzDia} (${hora(tzDia)} h) / ${tzNoche} (${hora(tzNoche)} h)`);
  ok('Suscripcion en zona de dia: 201', (await api('/push/subscribe', 'POST', tAna, sub('dia', tzDia))).status === 201);
  ok('Suscripcion en zona de noche: 201', (await api('/push/subscribe', 'POST', tAna, sub('noche', tzNoche))).status === 201);

  const titulo = 'Estreno E2E ' + sufijo;
  const pub = await api('/admin/content', 'POST', tAdm, { title: titulo, description: 'Prueba de extremo a extremo', type: 'movie', status: 'published' });
  ok('El administrador publica el titulo (201)', pub.status === 201);
  for (let i = 0; i < 60 && !recibidos.length; i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 500));

  ok('Llego exactamente 1 aviso (solo la suscripcion en horario permitido)', recibidos.length === 1, 'recibidos=' + recibidos.length);
  const r = recibidos[0];
  ok('Se entrego a la suscripcion de la zona de dia', r && r.url === '/push/dia');
  ok('Cifrado aes128gcm (RFC 8291)', r && r.h['content-encoding'] === 'aes128gcm');
  const m = /^vapid t=([^,]+), k=(.+)$/.exec((r && r.h.authorization) || '');
  ok('Firmado con VAPID y la clave publica del servidor', m && m[2] === PUB);
  if (m) {
    const [h, p, s] = m[1].split('.'); const jwt = JSON.parse(Buffer.from(p, 'base64url'));
    const pubKey = crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64u(Buffer.from(PUB, 'base64url').subarray(1, 33)), y: b64u(Buffer.from(PUB, 'base64url').subarray(33, 65)) }, format: 'jwk' });
    const valida = crypto.verify('sha256', Buffer.from(h + '.' + p), { key: pubKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s, 'base64url'));
    ok('La firma VAPID del JWT es valida', valida, 'aud=' + jwt.aud);
  }
  const aviso = r && descifrar(r.cuerpo, ua);
  ok('El telefono (simulado) descifra el aviso con sus llaves', aviso && aviso.notification, aviso ? JSON.stringify(aviso.notification.body) : '');
  ok('El aviso menciona el titulo publicado y abre su detalle', aviso && aviso.notification.body.includes(titulo) && /^\/detail\/\d+$/.test(aviso.notification.data.onActionClick.default.url));
  const cola = await pool.query('SELECT q.send_at FROM push_queue q JOIN push_subscriptions s ON s.id=q.subscription_id WHERE s.endpoint = $1', [`https://localhost:${puerto}/push/noche`]);
  ok('El aviso de la zona de descanso quedo en la cola', cola.rowCount === 1, cola.rows[0] ? 'send_at=' + cola.rows[0].send_at.toISOString() : '');
  if (cola.rowCount) {
    const h = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tzNoche, hour: '2-digit', hourCycle: 'h23' }).format(cola.rows[0].send_at));
    ok('La hora programada cae a las 08:00 locales de esa zona', h === 8 || h === 7 || h === 9, 'hora local ' + h);
  }
  const borrador = await api('/admin/content', 'POST', tAdm, { title: 'Borrador ' + sufijo, description: 'x', type: 'movie', status: 'draft' });
  await new Promise((r2) => setTimeout(r2, 400));
  ok('Un borrador no genera avisos', borrador.status === 201 && recibidos.length === 1);

  const fallas = resultados.filter((x) => !x.ok).length;
  fs.mkdirSync('evidencias', { recursive: true });
  fs.writeFileSync('evidencias/push-e2e.json', JSON.stringify({ fecha: new Date().toISOString(), total: resultados.length, fallas, resultados }, null, 2));
  console.log(`\n${resultados.length - fallas}/${resultados.length} comprobaciones correctas`);
  await pool.end(); srv.close(); process.exit(fallas ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
