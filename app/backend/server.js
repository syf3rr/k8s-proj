const express = require('express');
const crypto = require('crypto');
const { promisify } = require('util');
const { Pool, types } = require('pg');

types.setTypeParser(20, Number); // BIGINT як число
const scrypt = promisify(crypto.scrypt);
const pool = new Pool(); // читає PGHOST, PGUSER, PGPASSWORD, PGDATABASE
pool.on('error', e => console.error('db', e.message));

const app = express();
app.use(express.json({ limit: '20kb' }));

const fail = (status, message) => Object.assign(new Error(message), { status });
const wrap = fn => (req, res, next) => fn(req, res).catch(next);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const getToken = req => /(?:^|;\s*)sid=([a-f0-9]{64})/.exec(req.headers.cookie || '')?.[1];
const whole = (v, min, max, name) => {
  if (!Number.isInteger(v) || v < min || v > max) throw fail(400, `${name}: ціле число від ${min} до ${max}`);
  return v;
};

async function startSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions VALUES ($1, $2, now() + interval '7 days')", [sha(token), userId]);
  res.cookie('sid', token, { httpOnly: true, sameSite: 'strict', maxAge: 7 * 864e5 });
}

const auth = wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT u.id, u.username, u.balance FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = $1 AND s.expires > now()`, [sha(getToken(req) || '')]);
  if (!rows[0]) throw fail(401, 'Увійдіть в акаунт');
  req.user = rows[0];
});
const requireAuth = (req, res, next) => auth(req, res, next).then(() => req.user && next());

function credentials(body) {
  const username = String(body.username || '').trim().toLowerCase();
  const password = String(body.password || '');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) throw fail(400, 'Логін: 3–20 латинських літер, цифр або _');
  if (password.length < 8 || password.length > 100) throw fail(400, 'Пароль: від 8 до 100 символів');
  return { username, password };
}
const hash = async (password, salt) => (await scrypt(password, salt, 64)).toString('hex');

app.get('/health', (req, res) => res.json({ status: 'ok' }));

app.post('/api/register', wrap(async (req, res) => {
  const { username, password } = credentials(req.body);
  const salt = crypto.randomBytes(16).toString('hex');
  const { rows } = await pool.query(
    'INSERT INTO users (username, password) VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING id',
    [username, `${salt}:${await hash(password, salt)}`]);
  if (!rows[0]) throw fail(409, 'Такий логін уже зайнятий');
  await startSession(res, rows[0].id);
  res.status(201).json({ ok: true });
}));

app.post('/api/login', wrap(async (req, res) => {
  const { username, password } = credentials(req.body);
  const { rows } = await pool.query('SELECT id, password FROM users WHERE username = $1', [username]);
  const [salt, saved] = rows[0]?.password.split(':') || [];
  const ok = saved && crypto.timingSafeEqual(Buffer.from(saved), Buffer.from(await hash(password, salt)));
  if (!ok) throw fail(401, 'Неправильний логін або пароль');
  await startSession(res, rows[0].id);
  res.json({ ok: true });
}));

app.post('/api/logout', wrap(async (req, res) => {
  await pool.query('DELETE FROM sessions WHERE token = $1', [sha(getToken(req) || '')]);
  res.clearCookie('sid').json({ ok: true });
}));

app.get('/api/me', requireAuth, (req, res) => res.json(req.user));

app.post('/api/balance', requireAuth, wrap(async (req, res) => {
  const amount = whole(req.body.amount, 1, 1000000, 'Сума');
  await pool.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [amount, req.user.id]);
  res.json({ ok: true });
}));

app.get('/api/cars', wrap(async (req, res) => {
  const { rows } = await pool.query(
    `SELECT c.id, c.make, c.model, c.year, c.mileage, c.price, c.image, c.seller_id, c.buyer_id, u.username AS seller
     FROM cars c JOIN users u ON u.id = c.seller_id ORDER BY c.id DESC LIMIT 200`);
  res.json(rows);
}));

app.post('/api/cars', requireAuth, wrap(async (req, res) => {
  const b = req.body;
  const make = String(b.make || '').trim();
  const model = String(b.model || '').trim();
  const image = String(b.image || '').trim();
  if (!make || !model || make.length > 40 || model.length > 40) throw fail(400, 'Вкажіть марку й модель (до 40 символів)');
  if (image && (!/^https:\/\/\S+$/.test(image) || image.length > 500)) throw fail(400, 'Фото: посилання, що починається з https://');
  await pool.query(
    'INSERT INTO cars (seller_id, make, model, year, mileage, price, image) VALUES ($1,$2,$3,$4,$5,$6,$7)',
    [req.user.id, make, model, whole(b.year, 1900, new Date().getFullYear() + 1, 'Рік'),
     whole(b.mileage, 0, 5000000, 'Пробіг'), whole(b.price, 1, 100000000, 'Ціна'), image]);
  res.status(201).json({ ok: true });
}));

// Купівля: усе в одній транзакції, щоб авто не купили двічі
app.post('/api/cars/:id/buy', requireAuth, wrap(async (req, res) => {
  const id = whole(Number(req.params.id), 1, 2147483647, 'ID');
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const car = (await db.query(
      `UPDATE cars SET buyer_id = $1 WHERE id = $2 AND buyer_id IS NULL AND seller_id <> $1
       RETURNING price, seller_id`, [req.user.id, id])).rows[0];
    if (!car) throw fail(409, 'Це авто вже продане або воно ваше');
    const paid = await db.query('UPDATE users SET balance = balance - $1 WHERE id = $2 AND balance >= $1',
      [car.price, req.user.id]);
    if (!paid.rowCount) throw fail(402, 'Недостатньо коштів. Поповніть баланс');
    await db.query('UPDATE users SET balance = balance + $1 WHERE id = $2', [car.price, car.seller_id]);
    await db.query('COMMIT');
    res.json({ ok: true });
  } catch (e) {
    await db.query('ROLLBACK');
    throw e;
  } finally {
    db.release();
  }
}));

// Зняти з продажу: авто з гаража повертається в гараж, нове оголошення видаляється
app.delete('/api/cars/:id', requireAuth, wrap(async (req, res) => {
  const args = [whole(Number(req.params.id), 1, 2147483647, 'ID'), req.user.id];
  const mine = 'id = $1 AND seller_id = $2 AND buyer_id IS NULL';
  const back = await pool.query(`UPDATE cars SET buyer_id = seller_id WHERE ${mine} AND resold`, args);
  const gone = back.rowCount || (await pool.query(`DELETE FROM cars WHERE ${mine} AND NOT resold`, args)).rowCount;
  if (!gone) throw fail(409, 'Оголошення вже недоступне');
  res.json({ ok: true });
}));

app.post('/api/cars/:id/resell', requireAuth, wrap(async (req, res) => {
  const id = whole(Number(req.params.id), 1, 2147483647, 'ID');
  const price = whole(req.body.price, 1, 100000000, 'Ціна');
  const { rowCount } = await pool.query(
    `UPDATE cars SET seller_id = $2, buyer_id = NULL, price = $3, resold = TRUE
     WHERE id = $1 AND buyer_id = $2`, [id, req.user.id, price]);
  if (!rowCount) throw fail(409, 'Цього авто немає у вашому гаражі');
  res.json({ ok: true });
}));

app.use((err, req, res, next) => {
  if (!err.status) console.error(err);
  res.status(err.status || 500).json({ error: err.status ? err.message : 'Помилка сервера. Спробуйте ще раз' });
});

async function init() {
  // один запит = одна транзакція; lock не дає двом реплікам створювати таблиці одночасно
  await pool.query(`
    SELECT pg_advisory_xact_lock(1);
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY, username TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
      balance BIGINT NOT NULL DEFAULT 0 CHECK (balance >= 0));
    CREATE TABLE IF NOT EXISTS sessions (
      token TEXT PRIMARY KEY, user_id INT NOT NULL REFERENCES users, expires TIMESTAMPTZ NOT NULL);
    CREATE TABLE IF NOT EXISTS cars (
      id SERIAL PRIMARY KEY, seller_id INT NOT NULL REFERENCES users, buyer_id INT REFERENCES users,
      make TEXT NOT NULL, model TEXT NOT NULL, year INT NOT NULL, mileage INT NOT NULL,
      price BIGINT NOT NULL CHECK (price > 0), image TEXT NOT NULL DEFAULT '');
    ALTER TABLE cars ADD COLUMN IF NOT EXISTS resold BOOLEAN NOT NULL DEFAULT FALSE;`);
}

init()
  .then(() => app.listen(3000, () => console.log('API на порту 3000')))
  .catch(e => { console.error('База недоступна:', e.message); process.exit(1); });
process.on('SIGTERM', () => process.exit(0));