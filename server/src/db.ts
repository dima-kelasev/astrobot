import { createHmac } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { env } from './env.js';
import type { Place } from './geo.js';
import type { DrawnCard } from './tarot.js';

mkdirSync(dirname(env.DB_PATH), { recursive: true });
const db = new DatabaseSync(env.DB_PATH);
db.exec('PRAGMA journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY,
    first_name TEXT NOT NULL DEFAULT '',
    birth_date TEXT,
    notify INTEGER NOT NULL DEFAULT 0,
    last_notified_day TEXT,
    credits INTEGER NOT NULL DEFAULT 0,
    subscribed_until TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS spreads (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    question TEXT NOT NULL,
    deck TEXT NOT NULL,
    picks TEXT NOT NULL DEFAULT '[]',
    paid INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS spreads_user_day ON spreads (user_id, day);
  CREATE TABLE IF NOT EXISTS readings (
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    key TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (user_id, kind, key)
  );
  CREATE TABLE IF NOT EXISTS day_cards (
    user_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    opened_at TEXT NOT NULL,
    PRIMARY KEY (user_id, day)
  );
  CREATE TABLE IF NOT EXISTS questions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    text TEXT NOT NULL,
    tool TEXT NOT NULL,
    cards TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS questions_user ON questions (user_id, created_at);
  CREATE TABLE IF NOT EXISTS partners (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    birth_date TEXT NOT NULL,
    birth_time TEXT,
    place_name TEXT,
    place_label TEXT,
    place_lat REAL,
    place_lon REAL,
    place_tz TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS partners_user ON partners (user_id, created_at);
  CREATE TABLE IF NOT EXISTS usage (
    user_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    feature TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (user_id, day, feature)
  );
  CREATE TABLE IF NOT EXISTS payments (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    product TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    amount INTEGER NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE INDEX IF NOT EXISTS payments_user ON payments (user_id, created_at);
  CREATE TABLE IF NOT EXISTS grants (
    user_id INTEGER NOT NULL,
    kind TEXT NOT NULL,
    ref TEXT NOT NULL DEFAULT '',
    until TEXT,
    payment_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS grants_user ON grants (user_id, kind);
  CREATE TABLE IF NOT EXISTS alerts (
    user_id INTEGER NOT NULL,
    key TEXT NOT NULL,
    sent_at TEXT NOT NULL,
    PRIMARY KEY (user_id, key)
  );
  CREATE TABLE IF NOT EXISTS promos (
    code TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    value INTEGER NOT NULL,
    max_uses INTEGER,
    active INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS promo_uses (
    code TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    payment_id TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (code, user_id)
  );
  CREATE TABLE IF NOT EXISTS mak_sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    question TEXT NOT NULL,
    card INTEGER NOT NULL,
    answers TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS mak_user ON mak_sessions (user_id, created_at);
  CREATE TABLE IF NOT EXISTS used_free (
    hash TEXT NOT NULL,
    feature TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (hash, feature)
  );
  CREATE TABLE IF NOT EXISTS broadcasts (
    day TEXT NOT NULL,
    slot TEXT NOT NULL,
    text TEXT NOT NULL,
    PRIMARY KEY (day, slot)
  );
  CREATE TABLE IF NOT EXISTS external_ids (
    platform TEXT NOT NULL,
    external_id TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    PRIMARY KEY (platform, external_id)
  );
  CREATE TABLE IF NOT EXISTS broadcast_posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS broadcast_messages (
    post_id INTEGER NOT NULL,
    platform TEXT NOT NULL,
    chat_id TEXT NOT NULL,
    message_id TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS broadcast_messages_post ON broadcast_messages (post_id);
`);

const columnRow = z.object({ name: z.string() });

const addColumns = (table: string, columns: [string, string][]) => {
  const existing = new Set(
    db
      .prepare(`PRAGMA table_info(${table})`)
      .all()
      .map((row) => columnRow.parse(row).name)
  );
  for (const [name, type] of columns) if (!existing.has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
};

addColumns('users', [
  ['birth_time', 'TEXT'],
  ['place_name', 'TEXT'],
  ['place_label', 'TEXT'],
  ['place_lat', 'REAL'],
  ['place_lon', 'REAL'],
  ['place_tz', 'TEXT'],
  ['consent_at', 'TEXT'],
  ['notify_morning', 'INTEGER NOT NULL DEFAULT 1'],
  ['notify_evening', 'INTEGER NOT NULL DEFAULT 1'],
  ['last_morning_day', 'TEXT'],
  ['last_evening_day', 'TEXT'],
  ['email', 'TEXT'],
  ['username', 'TEXT'],
  ['ref_promo', 'TEXT'],
  ['platform', "TEXT NOT NULL DEFAULT 'tg'"]
]);
addColumns('payments', [
  ['promo', 'TEXT'],
  // Сумма после комиссии ЮKassa в копейках (income_amount), от неё считается доля партнёров.
  ['income_kop', 'INTEGER']
]);

export const setPaymentIncome = (id: string, incomeKop: number) => {
  db.prepare('UPDATE payments SET income_kop = ? WHERE id = ? AND income_kop IS NULL').run(incomeKop, id);
};

// Для модуля партнёрской программы, который держит свои таблицы отдельно.
export const sharedDb = () => db;
addColumns('spreads', [
  ['theme', "TEXT NOT NULL DEFAULT 'general'"],
  ['size', 'INTEGER NOT NULL DEFAULT 9']
]);

const userRow = z.object({
  id: z.number(),
  first_name: z.string(),
  birth_date: z.string().nullable(),
  birth_time: z.string().nullable(),
  place_name: z.string().nullable(),
  place_label: z.string().nullable(),
  place_lat: z.number().nullable(),
  place_lon: z.number().nullable(),
  place_tz: z.string().nullable(),
  consent_at: z.string().nullable(),
  notify_morning: z.number(),
  notify_evening: z.number(),
  credits: z.number(),
  subscribed_until: z.string().nullable(),
  email: z.string().nullable(),
  platform: z.string().default('tg'),
  created_at: z.string()
});

const spreadRow = z.object({
  id: z.string(),
  user_id: z.number(),
  day: z.string(),
  question: z.string(),
  deck: z.string(),
  picks: z.string(),
  theme: z.string(),
  size: z.number(),
  created_at: z.string()
});

const questionRow = z.object({
  id: z.string(),
  user_id: z.number(),
  day: z.string(),
  text: z.string(),
  tool: z.string(),
  cards: z.string(),
  created_at: z.string()
});

const partnerRow = z.object({
  id: z.string(),
  user_id: z.number(),
  name: z.string(),
  birth_date: z.string(),
  birth_time: z.string().nullable(),
  place_name: z.string().nullable(),
  place_label: z.string().nullable(),
  place_lat: z.number().nullable(),
  place_lon: z.number().nullable(),
  place_tz: z.string().nullable(),
  created_at: z.string()
});

const readingRow = z.object({ kind: z.string(), key: z.string(), text: z.string(), created_at: z.string() });
const deckSchema = z.array(z.object({ i: z.number(), rev: z.boolean() }));
const picksSchema = z.array(z.number());
const countRow = z.object({ n: z.number() });
const textRow = z.object({ text: z.string() });

export type Platform = 'tg' | 'max';

export type User = {
  id: number;
  firstName: string;
  birthDate: string | null;
  birthTime: string | null;
  place: Place | null;
  consentAt: string | null;
  notifyMorning: boolean;
  notifyEvening: boolean;
  credits: number;
  subscribedUntil: string | null;
  email: string | null;
  platform: Platform;
};

export type Spread = {
  id: string;
  userId: number;
  day: string;
  theme: string;
  question: string;
  size: number;
  deck: DrawnCard[];
  picks: number[];
  createdAt: string;
};

export type Question = { id: string; userId: number; day: string; text: string; tool: string; cards: DrawnCard[]; createdAt: string };

export type Partner = {
  id: string;
  userId: number;
  name: string;
  birthDate: string;
  birthTime: string | null;
  place: Place | null;
  createdAt: string;
};

export type ReadingKind = 'sky' | 'day' | 'spread' | 'natal' | 'natalPart' | 'asc' | 'why' | 'compat' | 'question' | 'mak';

const placeOf = (r: {
  place_name: string | null;
  place_label: string | null;
  place_lat: number | null;
  place_lon: number | null;
  place_tz: string | null;
}): Place | null =>
  r.place_name !== null && r.place_lat !== null && r.place_lon !== null && r.place_tz !== null
    ? { name: r.place_name, label: r.place_label ?? '', lat: r.place_lat, lon: r.place_lon, tz: r.place_tz }
    : null;

const toUser = (row: unknown): User | null => {
  if (row === undefined) return null;
  const r = userRow.parse(row);
  return {
    id: r.id,
    firstName: r.first_name,
    birthDate: r.birth_date,
    birthTime: r.birth_time,
    place: placeOf(r),
    consentAt: r.consent_at,
    notifyMorning: r.notify_morning === 1,
    notifyEvening: r.notify_evening === 1,
    credits: r.credits,
    subscribedUntil: r.subscribed_until,
    email: r.email,
    platform: r.platform === 'max' ? 'max' : 'tg'
  };
};

const toSpread = (row: unknown): Spread | null => {
  if (row === undefined) return null;
  const r = spreadRow.parse(row);
  return {
    id: r.id,
    userId: r.user_id,
    day: r.day,
    theme: r.theme,
    question: r.question,
    size: r.size,
    deck: deckSchema.parse(JSON.parse(r.deck)),
    picks: picksSchema.parse(JSON.parse(r.picks)),
    createdAt: r.created_at
  };
};

const toQuestion = (row: unknown): Question | null => {
  if (row === undefined) return null;
  const r = questionRow.parse(row);
  return { id: r.id, userId: r.user_id, day: r.day, text: r.text, tool: r.tool, cards: deckSchema.parse(JSON.parse(r.cards)), createdAt: r.created_at };
};

const toPartner = (row: unknown): Partner | null => {
  if (row === undefined) return null;
  const r = partnerRow.parse(row);
  return { id: r.id, userId: r.user_id, name: r.name, birthDate: r.birth_date, birthTime: r.birth_time, place: placeOf(r), createdAt: r.created_at };
};

const now = () => new Date().toISOString();

export const getUser = (id: number) => toUser(db.prepare('SELECT * FROM users WHERE id = ?').get(id));

export const allUsers = (): User[] =>
  db
    .prepare('SELECT * FROM users')
    .all()
    .map(toUser)
    .filter((user): user is User => user !== null);

export const upsertUser = (id: number, firstName: string, username: string | null = null, platform: Platform = 'tg'): User => {
  db.prepare(
    `INSERT INTO users (id, first_name, username, created_at, platform) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET first_name = excluded.first_name, username = COALESCE(excluded.username, users.username)`
  ).run(id, firstName, username, now(), platform);
  const user = getUser(id);
  if (!user) throw new Error('user_not_saved');
  return user;
};

const SYNTHETIC_ID_BASE = 1_000_000_000_000_000;

const maxIdRow = z.object({ n: z.number().nullable() });

const nextSyntheticId = () => {
  const row = maxIdRow.parse(db.prepare('SELECT MAX(id) AS n FROM users').get());
  return Math.max(SYNTHETIC_ID_BASE, (row.n ?? 0) + 1);
};

const externalRow = z.object({ user_id: z.number() });

export const resolveExternalUser = (platform: Platform, externalId: string, firstName: string, username: string | null): User => {
  const found = externalRow.safeParse(db.prepare('SELECT user_id FROM external_ids WHERE platform = ? AND external_id = ?').get(platform, externalId));
  if (found.success) return upsertUser(found.data.user_id, firstName, username, platform);
  const id = nextSyntheticId();
  const user = upsertUser(id, firstName, username, platform);
  db.prepare('INSERT INTO external_ids (platform, external_id, user_id) VALUES (?, ?, ?)').run(platform, externalId, id);
  return user;
};

export const internalIdOf = (platform: Platform, externalId: string): number | null => {
  const row = externalRow.safeParse(db.prepare('SELECT user_id FROM external_ids WHERE platform = ? AND external_id = ?').get(platform, externalId));
  return row.success ? row.data.user_id : null;
};

export const externalIdOf = (userId: number): string | null => {
  const row = db.prepare("SELECT external_id FROM external_ids WHERE platform = 'max' AND user_id = ?").get(userId);
  const parsed = z.object({ external_id: z.string() }).safeParse(row);
  return parsed.success ? parsed.data.external_id : null;
};

export const createBroadcastPost = () => {
  const result = db.prepare('INSERT INTO broadcast_posts (created_at) VALUES (?)').run(now());
  return Number(result.lastInsertRowid);
};

export const addBroadcastMessage = (postId: number, platform: Platform, chatId: string, messageId: string) => {
  db.prepare('INSERT INTO broadcast_messages (post_id, platform, chat_id, message_id) VALUES (?, ?, ?, ?)').run(postId, platform, chatId, messageId);
};

export type BroadcastMessage = { platform: Platform; chatId: string; messageId: string };

const broadcastMessageRow = z.object({ platform: z.string(), chat_id: z.string(), message_id: z.string() });

const broadcastMessageParse = (row: unknown): BroadcastMessage => {
  const r = broadcastMessageRow.parse(row);
  return { platform: r.platform === 'max' ? 'max' : 'tg', chatId: r.chat_id, messageId: r.message_id };
};

export const lastBroadcastPost = (): { id: number; messages: BroadcastMessage[] } | null => {
  const post = z.object({ id: z.number() }).safeParse(db.prepare('SELECT id FROM broadcast_posts ORDER BY id DESC LIMIT 1').get());
  if (!post.success) return null;
  const messages = db
    .prepare('SELECT platform, chat_id, message_id FROM broadcast_messages WHERE post_id = ?')
    .all(post.data.id)
    .map((row) => broadcastMessageParse(row));
  return { id: post.data.id, messages };
};

export const deleteBroadcastPost = (postId: number) => {
  db.prepare('DELETE FROM broadcast_messages WHERE post_id = ?').run(postId);
  db.prepare('DELETE FROM broadcast_posts WHERE id = ?').run(postId);
};

export const setConsent = (id: number) => {
  db.prepare('UPDATE users SET consent_at = COALESCE(consent_at, ?) WHERE id = ?').run(now(), id);
};

export const setBirth = (id: number, birthDate: string, birthTime: string | null, place: Place | null) => {
  db.prepare('UPDATE users SET birth_date = ?, birth_time = ?, place_name = ?, place_label = ?, place_lat = ?, place_lon = ?, place_tz = ? WHERE id = ?').run(
    birthDate,
    birthTime,
    place?.name ?? null,
    place?.label ?? null,
    place?.lat ?? null,
    place?.lon ?? null,
    place?.tz ?? null,
    id
  );
};

export const setNotifications = (id: number, patch: { morning?: boolean; evening?: boolean }) => {
  if (patch.morning !== undefined) db.prepare('UPDATE users SET notify_morning = ? WHERE id = ?').run(patch.morning ? 1 : 0, id);
  if (patch.evening !== undefined) db.prepare('UPDATE users SET notify_evening = ? WHERE id = ?').run(patch.evening ? 1 : 0, id);
};

const usageHash = (id: number) =>
  createHmac('sha256', env.BOT_TOKEN || 'astrobot')
    .update(String(id))
    .digest('hex');

const usedRow = z.object({ feature: z.string(), n: z.number() });

const keepUsedFree = (id: number) => {
  const hash = usageHash(id);
  const rows = db
    .prepare('SELECT feature, SUM(n) AS n FROM usage WHERE user_id = ? GROUP BY feature')
    .all(id)
    .map((row) => usedRow.parse(row));
  for (const row of rows) {
    db.prepare('INSERT INTO used_free (hash, feature, n) VALUES (?, ?, ?) ON CONFLICT (hash, feature) DO UPDATE SET n = used_free.n + excluded.n').run(
      hash,
      row.feature,
      row.n
    );
  }
};

const usedBefore = (id: number, feature: string) => {
  const row = db.prepare('SELECT n FROM used_free WHERE hash = ? AND feature = ?').get(usageHash(id), feature);
  return row === undefined ? 0 : usedRow.pick({ n: true }).parse(row).n;
};

export const grantFree = (userId: number, kind: string, ref: string) => {
  db.prepare('INSERT INTO grants (user_id, kind, ref, until, payment_id, created_at) VALUES (?, ?, ?, NULL, ?, ?)').run(userId, kind, ref, 'free', now());
};

const grantFirstPartners = () => {
  db.prepare(
    `INSERT INTO grants (user_id, kind, ref, until, payment_id, created_at)
     SELECT p.user_id, 'compat', p.id, NULL, 'free', ?
     FROM partners p
     WHERE p.created_at = (SELECT MIN(created_at) FROM partners WHERE user_id = p.user_id)
       AND NOT EXISTS (SELECT 1 FROM grants g WHERE g.user_id = p.user_id AND g.kind = 'compat' AND g.payment_id = 'free')`
  ).run(now());
};

grantFirstPartners();

export const deleteUserData = (id: number) => {
  keepUsedFree(id);
  for (const table of ['readings', 'spreads', 'questions', 'partners', 'usage', 'day_cards', 'mak_sessions']) {
    db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).run(id);
  }
  db.prepare('DELETE FROM external_ids WHERE user_id = ?').run(id);
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
};

export const setEmail = (id: number, email: string) => {
  db.prepare('UPDATE users SET email = ? WHERE id = ?').run(email, id);
};

export const totalUsage = (userId: number, feature: string) => {
  const row = db.prepare('SELECT COALESCE(SUM(n), 0) AS n FROM usage WHERE user_id = ? AND feature = ?').get(userId, feature);
  return (row === undefined ? 0 : countRow.parse(row).n) + usedBefore(userId, feature);
};

export type PaymentStatus = 'pending' | 'succeeded' | 'canceled';

const paymentRow = z.object({
  id: z.string(),
  user_id: z.number(),
  product: z.string(),
  ref: z.string(),
  amount: z.number(),
  status: z.enum(['pending', 'succeeded', 'canceled']),
  created_at: z.string(),
  paid_at: z.string().nullable(),
  promo: z.string().nullable()
});

export type Payment = {
  id: string;
  userId: number;
  product: string;
  ref: string;
  amount: number;
  status: PaymentStatus;
  createdAt: string;
  paidAt: string | null;
  promo: string | null;
};

const toPayment = (row: unknown): Payment | null => {
  if (row === undefined) return null;
  const r = paymentRow.parse(row);
  return {
    id: r.id,
    userId: r.user_id,
    product: r.product,
    ref: r.ref,
    amount: r.amount,
    status: r.status,
    createdAt: r.created_at,
    paidAt: r.paid_at,
    promo: r.promo
  };
};

export const createPayment = (payment: { id: string; userId: number; product: string; ref: string; amount: number; promo: string | null }) => {
  db.prepare('INSERT INTO payments (id, user_id, product, ref, amount, status, created_at, promo) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    payment.id,
    payment.userId,
    payment.product,
    payment.ref,
    payment.amount,
    'pending',
    now(),
    payment.promo
  );
};

export const getPayment = (id: string) => toPayment(db.prepare('SELECT * FROM payments WHERE id = ?').get(id));

export const pendingPayments = (sinceIso: string) =>
  db
    .prepare("SELECT * FROM payments WHERE status = 'pending' AND created_at >= ? ORDER BY created_at")
    .all(sinceIso)
    .map((row) => toPayment(row))
    .filter((payment): payment is Payment => payment !== null);

export const markPaymentCanceled = (id: string) => {
  db.prepare("UPDATE payments SET status = 'canceled' WHERE id = ? AND status = 'pending'").run(id);
};

const untilRow = z.object({ until: z.string().nullable() });
const refRow = z.object({ ref: z.string() });

export const subscriptionUntil = (userId: number) => {
  const row = db.prepare("SELECT MAX(until) AS until FROM grants WHERE user_id = ? AND kind = 'sub'").get(userId);
  return row === undefined ? null : untilRow.parse(row).until;
};

export const grantRefs = (userId: number, kind: string) =>
  db
    .prepare('SELECT ref FROM grants WHERE user_id = ? AND kind = ?')
    .all(userId, kind)
    .map((row) => refRow.parse(row).ref);

const extendedUntil = (userId: number, days: number) => {
  const current = subscriptionUntil(userId);
  const start = current && current > now() ? new Date(current) : new Date();
  return new Date(start.getTime() + days * 86400000).toISOString();
};

export const completePayment = (id: string, grant: { kind: string; ref: string; days: number | null }) => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const changed = db.prepare("UPDATE payments SET status = 'succeeded', paid_at = ? WHERE id = ? AND status != 'succeeded'").run(now(), id);
    if (Number(changed.changes) === 0) {
      db.exec('COMMIT');
      return false;
    }
    const payment = getPayment(id);
    if (!payment) throw new Error('payment_missing');
    const until = grant.days === null ? null : extendedUntil(payment.userId, grant.days);
    db.prepare('INSERT INTO grants (user_id, kind, ref, until, payment_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      payment.userId,
      grant.kind,
      grant.ref,
      until,
      id,
      now()
    );
    if (payment.promo)
      db.prepare('UPDATE promo_uses SET payment_id = ? WHERE code = ? AND user_id = ? AND payment_id IS NULL').run(id, payment.promo, payment.userId);
    db.exec('COMMIT');
    return true;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};

export const usageOf = (userId: number, day: string, feature: string) => {
  const row = db.prepare('SELECT n FROM usage WHERE user_id = ? AND day = ? AND feature = ?').get(userId, day, feature);
  return row === undefined ? 0 : countRow.parse(row).n;
};

export const addUsage = (userId: number, day: string, feature: string) => {
  db.prepare(
    `INSERT INTO usage (user_id, day, feature, n) VALUES (?, ?, ?, 1)
     ON CONFLICT (user_id, day, feature) DO UPDATE SET n = n + 1`
  ).run(userId, day, feature);
};

export const createSpread = (spread: Spread) => {
  db.prepare('INSERT INTO spreads (id, user_id, day, question, deck, picks, paid, theme, size, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)').run(
    spread.id,
    spread.userId,
    spread.day,
    spread.question,
    JSON.stringify(spread.deck),
    JSON.stringify(spread.picks),
    spread.theme,
    spread.size,
    spread.createdAt
  );
};

export const getSpread = (id: string) => toSpread(db.prepare('SELECT * FROM spreads WHERE id = ?').get(id));

export const setPicks = (id: string, picks: number[]) => {
  db.prepare('UPDATE spreads SET picks = ? WHERE id = ?').run(JSON.stringify(picks), id);
};

export const createQuestion = (question: Question) => {
  db.prepare('INSERT INTO questions (id, user_id, day, text, tool, cards, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    question.id,
    question.userId,
    question.day,
    question.text,
    question.tool,
    JSON.stringify(question.cards),
    question.createdAt
  );
};

export const getQuestion = (id: string) => toQuestion(db.prepare('SELECT * FROM questions WHERE id = ?').get(id));

export const createPartner = (partner: Partner) => {
  db.prepare(
    `INSERT INTO partners (id, user_id, name, birth_date, birth_time, place_name, place_label, place_lat, place_lon, place_tz, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    partner.id,
    partner.userId,
    partner.name,
    partner.birthDate,
    partner.birthTime,
    partner.place?.name ?? null,
    partner.place?.label ?? null,
    partner.place?.lat ?? null,
    partner.place?.lon ?? null,
    partner.place?.tz ?? null,
    partner.createdAt
  );
};

export const getPartner = (id: string) => toPartner(db.prepare('SELECT * FROM partners WHERE id = ?').get(id));

export const listPartners = (userId: number) =>
  db
    .prepare('SELECT * FROM partners WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId)
    .map(toPartner)
    .filter((partner) => partner !== null);

export const deletePartner = (userId: number, id: string) => {
  db.prepare('DELETE FROM partners WHERE id = ? AND user_id = ?').run(id, userId);
  db.prepare("DELETE FROM readings WHERE user_id = ? AND kind = 'compat' AND key LIKE ?").run(userId, `${id}:%`);
};

export const getReading = (userId: number, kind: ReadingKind, key: string) => {
  const row = db.prepare('SELECT text FROM readings WHERE user_id = ? AND kind = ? AND key = ?').get(userId, kind, key);
  return row === undefined ? null : textRow.parse(row).text;
};

export const saveReading = (userId: number, kind: ReadingKind, key: string, text: string) => {
  db.prepare(
    `INSERT INTO readings (user_id, kind, key, text, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, kind, key) DO UPDATE SET text = excluded.text, created_at = excluded.created_at`
  ).run(userId, kind, key, text, now());
};

export const listReadings = (userId: number, limit: number) =>
  db
    .prepare("SELECT kind, key, text, created_at FROM readings WHERE user_id = ? AND kind != 'natalPart' ORDER BY created_at DESC LIMIT ?")
    .all(userId, limit)
    .map((row) => readingRow.parse(row));

export const isDayOpened = (userId: number, day: string) =>
  db.prepare('SELECT 1 AS n FROM day_cards WHERE user_id = ? AND day = ?').get(userId, day) !== undefined;

export const openDay = (userId: number, day: string) => {
  db.prepare('INSERT OR IGNORE INTO day_cards (user_id, day, opened_at) VALUES (?, ?, ?)').run(userId, day, now());
};

export type Slot = 'morning' | 'evening';

export const usersToNotify = (slot: Slot, day: string) => {
  const flag = slot === 'morning' ? 'notify_morning' : 'notify_evening';
  const last = slot === 'morning' ? 'last_morning_day' : 'last_evening_day';
  return db
    .prepare(`SELECT * FROM users WHERE ${flag} = 1 AND (${last} IS NULL OR ${last} <> ?)`)
    .all(day)
    .map(toUser)
    .filter((user) => user !== null);
};

const subscriberRow = z.object({ user_id: z.number(), until: z.string() });

export const activeSubscribers = () =>
  db
    .prepare("SELECT user_id, MAX(until) AS until FROM grants WHERE kind = 'sub' GROUP BY user_id HAVING MAX(until) > ?")
    .all(now())
    .map((row) => subscriberRow.parse(row))
    .map((row) => ({ user: getUser(row.user_id), until: row.until }))
    .filter((row): row is { user: User; until: string } => row.user !== null);

export const alertSent = (userId: number, key: string) => db.prepare('SELECT 1 AS n FROM alerts WHERE user_id = ? AND key = ?').get(userId, key) !== undefined;

const lastAlertRow = z.object({ sent_at: z.string().nullable() });

export const lastAlertAt = (userId: number, prefix: string) => {
  const row = db.prepare('SELECT MAX(sent_at) AS sent_at FROM alerts WHERE user_id = ? AND key LIKE ?').get(userId, `${prefix}%`);
  return row === undefined ? null : lastAlertRow.parse(row).sent_at;
};

export const markAlert = (userId: number, key: string) => {
  db.prepare('INSERT OR IGNORE INTO alerts (user_id, key, sent_at) VALUES (?, ?, ?)').run(userId, key, now());
};

export const markNotified = (id: number, slot: Slot, day: string) => {
  const last = slot === 'morning' ? 'last_morning_day' : 'last_evening_day';
  db.prepare(`UPDATE users SET ${last} = ? WHERE id = ?`).run(day, id);
};

export const disableNotifications = (id: number) => {
  db.prepare('UPDATE users SET notify_morning = 0, notify_evening = 0 WHERE id = ?').run(id);
};

export const getBroadcast = (day: string, slot: Slot) => {
  const row = db.prepare('SELECT text FROM broadcasts WHERE day = ? AND slot = ?').get(day, slot);
  return row === undefined ? null : textRow.parse(row).text;
};

export const saveBroadcast = (day: string, slot: Slot, text: string) => {
  db.prepare('INSERT OR REPLACE INTO broadcasts (day, slot, text) VALUES (?, ?, ?)').run(day, slot, text);
};

export const recentBroadcasts = (slot: Slot, limit: number) =>
  db
    .prepare('SELECT text FROM broadcasts WHERE slot = ? ORDER BY day DESC LIMIT ?')
    .all(slot, limit)
    .map((row) => textRow.parse(row).text);

const sumRow = z.object({ n: z.number(), sum: z.number().nullable() });

const countOf = (sql: string, ...params: (string | number)[]) => countRow.parse(db.prepare(sql).get(...params)).n;

export type SalesSum = { count: number; sum: number };

const salesSince = (sinceIso: string): SalesSum => {
  const row = sumRow.parse(db.prepare("SELECT COUNT(*) AS n, SUM(amount) AS sum FROM payments WHERE status = 'succeeded' AND paid_at >= ?").get(sinceIso));
  return { count: row.n, sum: row.sum ?? 0 };
};

export type AdminStats = {
  users: number;
  newToday: number;
  newWeek: number;
  newMonth: number;
  activeToday: number;
  activeWeek: number;
  withBirth: number;
  notified: number;
  subscribers: number;
  salesToday: SalesSum;
  salesWeek: SalesSum;
  salesMonth: SalesSum;
  salesAll: SalesSum;
};

const ACTIVE_SQL = `SELECT COUNT(DISTINCT user_id) AS n FROM (
  SELECT user_id FROM usage WHERE day >= ?
  UNION ALL SELECT user_id FROM readings WHERE created_at >= ?
  UNION ALL SELECT user_id FROM day_cards WHERE opened_at >= ?
  UNION ALL SELECT user_id FROM questions WHERE created_at >= ?
  UNION ALL SELECT user_id FROM spreads WHERE created_at >= ?
  UNION ALL SELECT user_id FROM payments WHERE created_at >= ?
)`;

const activeSince = (day: string, iso: string) => countOf(ACTIVE_SQL, day, iso, iso, iso, iso, iso);

export const adminStats = (since: { today: string; todayIso: string; weekDay: string; weekIso: string; monthIso: string }): AdminStats => ({
  users: countOf('SELECT COUNT(*) AS n FROM users'),
  newToday: countOf('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', since.todayIso),
  newWeek: countOf('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', since.weekIso),
  newMonth: countOf('SELECT COUNT(*) AS n FROM users WHERE created_at >= ?', since.monthIso),
  activeToday: activeSince(since.today, since.todayIso),
  activeWeek: activeSince(since.weekDay, since.weekIso),
  withBirth: countOf('SELECT COUNT(*) AS n FROM users WHERE birth_date IS NOT NULL'),
  notified: countOf('SELECT COUNT(*) AS n FROM users WHERE consent_at IS NOT NULL AND (notify_morning = 1 OR notify_evening = 1)'),
  subscribers: countOf("SELECT COUNT(DISTINCT user_id) AS n FROM grants WHERE kind = 'sub' AND until > ?", now()),
  salesToday: salesSince(since.todayIso),
  salesWeek: salesSince(since.weekIso),
  salesMonth: salesSince(since.monthIso),
  salesAll: salesSince('')
});

const saleRow = z.object({
  id: z.string(),
  user_id: z.number(),
  product: z.string(),
  amount: z.number(),
  paid_at: z.string(),
  first_name: z.string().nullable(),
  username: z.string().nullable()
});

export type Sale = { id: string; userId: number; product: string; amount: number; paidAt: string; firstName: string; username: string | null };

export const recentSales = (limit: number): Sale[] =>
  db
    .prepare(
      `SELECT p.id, p.user_id, p.product, p.amount, p.paid_at, u.first_name, u.username
       FROM payments p LEFT JOIN users u ON u.id = p.user_id
       WHERE p.status = 'succeeded' ORDER BY p.paid_at DESC LIMIT ?`
    )
    .all(limit)
    .map((row) => {
      const r = saleRow.parse(row);
      return { id: r.id, userId: r.user_id, product: r.product, amount: r.amount, paidAt: r.paid_at, firstName: r.first_name ?? '', username: r.username };
    });

export const buyerOf = (userId: number) => {
  const user = db.prepare('SELECT first_name, username, ref_promo FROM users WHERE id = ?').get(userId);
  const parsed = z.object({ first_name: z.string(), username: z.string().nullable(), ref_promo: z.string().nullable() }).safeParse(user);
  const totals = sumRow.parse(db.prepare("SELECT COUNT(*) AS n, SUM(amount) AS sum FROM payments WHERE status = 'succeeded' AND user_id = ?").get(userId));
  return {
    firstName: parsed.success ? parsed.data.first_name : '',
    username: parsed.success ? parsed.data.username : null,
    refPromo: parsed.success ? parsed.data.ref_promo : null,
    purchases: totals.n,
    spent: totals.sum ?? 0
  };
};

export type PromoKind = 'discount' | 'days';

const promoRow = z.object({
  code: z.string(),
  kind: z.enum(['discount', 'days']),
  value: z.number(),
  max_uses: z.number().nullable(),
  active: z.number(),
  created_at: z.string()
});

export type Promo = { code: string; kind: PromoKind; value: number; maxUses: number | null; active: boolean; createdAt: string };

const toPromo = (row: unknown): Promo | null => {
  if (row === undefined) return null;
  const r = promoRow.parse(row);
  return { code: r.code, kind: r.kind, value: r.value, maxUses: r.max_uses, active: r.active === 1, createdAt: r.created_at };
};

export const getPromo = (code: string) => toPromo(db.prepare('SELECT * FROM promos WHERE code = ?').get(code));

export const createPromo = (promo: { code: string; kind: PromoKind; value: number; maxUses: number | null }) => {
  if (getPromo(promo.code)) return false;
  db.prepare('INSERT INTO promos (code, kind, value, max_uses, active, created_at) VALUES (?, ?, ?, ?, 1, ?)').run(
    promo.code,
    promo.kind,
    promo.value,
    promo.maxUses,
    now()
  );
  return true;
};

export const setPromoActive = (code: string, active: boolean) =>
  Number(db.prepare('UPDATE promos SET active = ? WHERE code = ?').run(active ? 1 : 0, code).changes) > 0;

const promoUses = (code: string) => countOf('SELECT COUNT(*) AS n FROM promo_uses WHERE code = ?', code);

export type RedeemResult = { ok: true; promo: Promo; until: string | null } | { ok: false; reason: 'not_found' | 'used' | 'exhausted' | 'has_discount' };

export const redeemPromo = (userId: number, code: string): RedeemResult => {
  db.exec('BEGIN IMMEDIATE');
  try {
    const promo = getPromo(code);
    const fail = (reason: 'not_found' | 'used' | 'exhausted' | 'has_discount'): RedeemResult => {
      db.exec('COMMIT');
      return { ok: false, reason };
    };
    if (!promo || !promo.active) return fail('not_found');
    if (db.prepare('SELECT 1 AS n FROM promo_uses WHERE code = ? AND user_id = ?').get(code, userId) !== undefined) return fail('used');
    if (promo.maxUses !== null && promoUses(code) >= promo.maxUses) return fail('exhausted');
    const current = pendingDiscount(userId);
    if (promo.kind === 'discount' && current && current.percent >= promo.value) return fail('has_discount');
    db.prepare('INSERT INTO promo_uses (code, user_id, payment_id, created_at) VALUES (?, ?, NULL, ?)').run(code, userId, now());
    db.prepare('UPDATE users SET ref_promo = COALESCE(ref_promo, ?) WHERE id = ?').run(code, userId);
    let until: string | null = null;
    if (promo.kind === 'days') {
      until = extendedUntil(userId, promo.value);
      db.prepare('INSERT INTO grants (user_id, kind, ref, until, payment_id, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        userId,
        'sub',
        '',
        until,
        `promo:${code}`,
        now()
      );
    }
    db.exec('COMMIT');
    return { ok: true, promo, until };
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
};

const discountRow = z.object({ code: z.string(), value: z.number() });

export const pendingDiscount = (userId: number) => {
  const row = db
    .prepare(
      `SELECT p.code, p.value FROM promo_uses u JOIN promos p ON p.code = u.code
       WHERE u.user_id = ? AND u.payment_id IS NULL AND p.kind = 'discount'
       ORDER BY p.value DESC LIMIT 1`
    )
    .get(userId);
  if (row === undefined) return null;
  const r = discountRow.parse(row);
  return { code: r.code, percent: r.value };
};

export type PromoStat = Promo & { uses: number; buyers: number; revenue: number; discounted: number };

export const promoStats = (): PromoStat[] =>
  db
    .prepare('SELECT * FROM promos ORDER BY created_at DESC')
    .all()
    .map((row) => toPromo(row))
    .filter((promo): promo is Promo => promo !== null)
    .map((promo) => {
      const totals = sumRow.parse(
        db
          .prepare(
            `SELECT COUNT(DISTINCT p.user_id) AS n, SUM(p.amount) AS sum FROM payments p JOIN users u ON u.id = p.user_id
             WHERE p.status = 'succeeded' AND u.ref_promo = ?`
          )
          .get(promo.code)
      );
      return {
        ...promo,
        uses: promoUses(promo.code),
        buyers: totals.n,
        revenue: totals.sum ?? 0,
        discounted: countOf("SELECT COUNT(*) AS n FROM payments WHERE status = 'succeeded' AND promo = ?", promo.code)
      };
    });

const makRow = z.object({
  id: z.string(),
  user_id: z.number(),
  question: z.string(),
  card: z.number(),
  answers: z.string(),
  created_at: z.string()
});

const answersSchema = z.array(z.string());

export type MakSession = { id: string; userId: number; question: string; card: number; answers: string[]; createdAt: string };

const toMak = (row: unknown): MakSession | null => {
  if (row === undefined) return null;
  const r = makRow.parse(row);
  return { id: r.id, userId: r.user_id, question: r.question, card: r.card, answers: answersSchema.parse(JSON.parse(r.answers)), createdAt: r.created_at };
};

export const createMak = (session: { id: string; userId: number; question: string; card: number }) => {
  db.prepare('INSERT INTO mak_sessions (id, user_id, question, card, answers, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    session.id,
    session.userId,
    session.question,
    session.card,
    '[]',
    now()
  );
};

export const getMak = (id: string) => toMak(db.prepare('SELECT * FROM mak_sessions WHERE id = ?').get(id));

export const setMakAnswers = (id: string, answers: string[]) => {
  db.prepare('UPDATE mak_sessions SET answers = ? WHERE id = ?').run(JSON.stringify(answers), id);
};

const cardRow = z.object({ card: z.number() });

export const recentMakCards = (userId: number, limit: number) =>
  db
    .prepare('SELECT card FROM mak_sessions WHERE user_id = ? ORDER BY created_at DESC LIMIT ?')
    .all(userId, limit)
    .map((row) => cardRow.parse(row).card);

export const backupTo = (path: string) => {
  db.prepare('VACUUM INTO ?').run(path);
};

export const closeDb = () => db.close();
