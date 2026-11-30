require('dotenv').config();

const app = require('./app');
const { initDb } = require('./db/database');
const push = require('./services/push');

const PORT = process.env.PORT || 4000;

(async () => {
  await initDb();
  if (push.habilitado()) push.iniciarCola(); else console.log('Push desactivado: faltan VAPID_PUBLIC_KEY y VAPID_PRIVATE_KEY.');
  app.listen(PORT, () => console.log(`Backend corriendo en http://localhost:${PORT}`));
})();
