const { pool } = require('../db/database');
const push = require('../services/push');

// GET /api/push/public-key — la clave publica VAPID que necesita el navegador para suscribirse
function publicKey(req, res) {
  const key = push.clavePublica();
  if (!key) return res.status(503).json({ message: 'Las notificaciones push no estan configuradas en el servidor.' });
  res.json({ publicKey: key });
}

// POST /api/push/subscribe — registra o actualiza la suscripcion del usuario y su zona horaria (solo texto)
async function subscribe(req, res) {
  const { subscription, timezone } = req.body || {};
  const keys = subscription?.keys;
  if (typeof subscription?.endpoint !== 'string' || !/^https:\/\//.test(subscription.endpoint) || subscription.endpoint.length > 2000
      || typeof keys?.p256dh !== 'string' || typeof keys?.auth !== 'string')
    return res.status(400).json({ message: 'Suscripcion invalida.' });
  if (!push.zonaValida(timezone))
    return res.status(400).json({ message: 'Zona horaria invalida.' });

  const { rows } = await pool.query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth, timezone)
     VALUES ($1,$2,$3,$4,$5)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, p256dh = EXCLUDED.p256dh, auth = EXCLUDED.auth, timezone = EXCLUDED.timezone
     RETURNING id, timezone`,
    [req.user.id, subscription.endpoint, keys.p256dh, keys.auth, timezone]);
  res.status(201).json({ message: 'Suscripcion guardada.', id: rows[0].id, timezone: rows[0].timezone });
}

// DELETE /api/push/subscribe — da de baja la suscripcion de este dispositivo
async function unsubscribe(req, res) {
  const endpoint = req.body?.endpoint ?? req.query.endpoint;
  if (typeof endpoint !== 'string' || !endpoint) return res.status(400).json({ message: 'endpoint requerido.' });
  await pool.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [endpoint, req.user.id]);
  res.json({ message: 'Suscripcion eliminada.' });
}

module.exports = { publicKey, subscribe, unsubscribe };
