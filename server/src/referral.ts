import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { sharedDb } from './db.js';
import { env } from './env.js';

// Партнёрская программа: партнёры по приглашению, их ссылки на Фрею, закреплённые за ними
// новые пользователи и выплаты. Деньги хранятся в копейках.

const db = sharedDb();

db.exec(`
  CREATE TABLE IF NOT EXISTS ref_partners (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    max_user_id INTEGER NOT NULL UNIQUE,
    name TEXT NOT NULL,
    inn TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1,
    invite TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ref_invites (
    code TEXT PRIMARY KEY,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    used_by INTEGER,
    used_at TEXT
  );
  CREATE TABLE IF NOT EXISTS ref_links (
    code TEXT PRIMARY KEY,
    partner_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ref_links_partner ON ref_links (partner_id);
  CREATE TABLE IF NOT EXISTS ref_clicks (
    code TEXT NOT NULL,
    user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (code, user_id)
  );
  CREATE TABLE IF NOT EXISTS ref_users (
    user_id INTEGER PRIMARY KEY,
    code TEXT NOT NULL,
    partner_id INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ref_users_partner ON ref_users (partner_id);
  CREATE TABLE IF NOT EXISTS ref_payouts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    partner_id INTEGER NOT NULL,
    amount_kop INTEGER NOT NULL,
    details TEXT NOT NULL,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    done_at TEXT,
    receipt TEXT
  );
  CREATE INDEX IF NOT EXISTS ref_payouts_partner ON ref_payouts (partner_id, created_at);
`);

const now = () => new Date().toISOString();

const token = (length: number) => {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  const bytes = randomBytes(length);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
};

export const LINK_PREFIX = 'p_';
export const INVITE_PREFIX = 'inv_';
export const MAX_LINKS = 30;

// ИНН физлица: 12 цифр с двумя контрольными.
export const validInn = (raw: string) => {
  if (!/^\d{12}$/.test(raw)) return false;
  const d = raw.split('').map(Number);
  const check = (weights: number[]) => (weights.reduce((sum, w, i) => sum + w * d[i], 0) % 11) % 10;
  return check([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[10] && check([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === d[11];
};

const partnerRow = z.object({
  id: z.number(),
  max_user_id: z.number(),
  name: z.string(),
  inn: z.string(),
  active: z.number(),
  created_at: z.string()
});

export type RefPartner = { id: number; maxUserId: number; name: string; inn: string; active: boolean; createdAt: string };

const toPartner = (row: unknown): RefPartner | null => {
  if (row === undefined) return null;
  const r = partnerRow.parse(row);
  return { id: r.id, maxUserId: r.max_user_id, name: r.name, inn: r.inn, active: r.active === 1, createdAt: r.created_at };
};

export const partnerByMax = (maxUserId: number) => toPartner(db.prepare('SELECT * FROM ref_partners WHERE max_user_id = ?').get(maxUserId));

export const partnerById = (id: number) => toPartner(db.prepare('SELECT * FROM ref_partners WHERE id = ?').get(id));

export const listRefPartners = () =>
  db
    .prepare('SELECT * FROM ref_partners ORDER BY id')
    .all()
    .map((row) => toPartner(row))
    .filter((p): p is RefPartner => p !== null);

export const setPartnerActive = (id: number, active: boolean) => {
  db.prepare('UPDATE ref_partners SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
};

export const createInvite = (note: string) => {
  const code = token(10);
  db.prepare('INSERT INTO ref_invites (code, note, created_at) VALUES (?, ?, ?)').run(code, note.slice(0, 80), now());
  return code;
};

const inviteRow = z.object({ code: z.string(), note: z.string(), used_by: z.number().nullable() });

export const inviteState = (code: string): 'ok' | 'used' | 'missing' => {
  const row = db.prepare('SELECT code, note, used_by FROM ref_invites WHERE code = ?').get(code);
  if (row === undefined) return 'missing';
  return inviteRow.parse(row).used_by === null ? 'ok' : 'used';
};

export type RegisterResult = { ok: true; partner: RefPartner } | { ok: false; reason: 'invite' | 'exists' };

export const registerPartner = (input: { invite: string; maxUserId: number; name: string; inn: string }): RegisterResult => {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (partnerByMax(input.maxUserId)) {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'exists' };
    }
    const used = db.prepare('UPDATE ref_invites SET used_by = ?, used_at = ? WHERE code = ? AND used_by IS NULL').run(input.maxUserId, now(), input.invite);
    if (Number(used.changes) === 0) {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'invite' };
    }
    db.prepare('INSERT INTO ref_partners (max_user_id, name, inn, active, invite, created_at) VALUES (?, ?, ?, 1, ?, ?)').run(
      input.maxUserId,
      input.name.slice(0, 80) || 'Без имени',
      input.inn,
      input.invite,
      now()
    );
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  const partner = partnerByMax(input.maxUserId);
  if (!partner) throw new Error('partner_missing');
  return { ok: true, partner };
};

const linkRow = z.object({ code: z.string(), partner_id: z.number(), title: z.string(), created_at: z.string() });

export type RefLink = { code: string; partnerId: number; title: string; createdAt: string };

const toLink = (row: unknown): RefLink => {
  const r = linkRow.parse(row);
  return { code: r.code, partnerId: r.partner_id, title: r.title, createdAt: r.created_at };
};

export const listLinks = (partnerId: number) => db.prepare('SELECT * FROM ref_links WHERE partner_id = ? ORDER BY created_at').all(partnerId).map(toLink);

export const createLink = (partnerId: number, title: string): RefLink | null => {
  if (listLinks(partnerId).length >= MAX_LINKS) return null;
  const code = token(7);
  db.prepare('INSERT INTO ref_links (code, partner_id, title, created_at) VALUES (?, ?, ?, ?)').run(code, partnerId, title.slice(0, 40), now());
  return toLink(db.prepare('SELECT * FROM ref_links WHERE code = ?').get(code));
};

const activeLinkRow = z.object({ code: z.string(), partner_id: z.number(), max_user_id: z.number() });

/**
 * Вызывается на /start основного бота. Переход по ссылке партнёра засчитывается всегда,
 * а пользователь закрепляется за партнёром, только если он впервые открыл бота.
 * maxUserId передаётся для MAX, чтобы партнёр не закрепил сам себя.
 */
export const trackStart = (payload: string, userId: number, isNew: boolean, maxUserId: number | null = null) => {
  if (!payload.startsWith(LINK_PREFIX)) return false;
  const code = payload.slice(LINK_PREFIX.length).toLowerCase();
  const row = db
    .prepare('SELECT l.code, l.partner_id, p.max_user_id FROM ref_links l JOIN ref_partners p ON p.id = l.partner_id WHERE l.code = ? AND p.active = 1')
    .get(code);
  if (row === undefined) return false;
  const link = activeLinkRow.parse(row);
  db.prepare('INSERT OR IGNORE INTO ref_clicks (code, user_id, created_at) VALUES (?, ?, ?)').run(link.code, userId, now());
  if (!isNew || (maxUserId !== null && maxUserId === link.max_user_id)) return true;
  db.prepare('INSERT OR IGNORE INTO ref_users (user_id, code, partner_id, created_at) VALUES (?, ?, ?, ?)').run(userId, link.code, link.partner_id, now());
  return true;
};

const earningRow = z.object({ user_id: z.number(), code: z.string(), amount: z.number(), income_kop: z.number().nullable(), paid_at: z.string() });

const countRow = z.object({ code: z.string(), n: z.number() });

export type LinkStats = { link: RefLink; clicks: number; users: number; buyers: number; payments: number; grossKop: number; incomeKop: number; shareKop: number };

export type PartnerStats = {
  links: LinkStats[];
  users: number;
  buyers: number;
  payments: number;
  grossKop: number;
  incomeKop: number;
  earnedKop: number;
  maturedKop: number;
  paidKop: number;
  pendingKop: number;
  balanceKop: number;
  availableKop: number;
};

export const shareOf = (incomeKop: number) => Math.floor((incomeKop * env.PARTNER_SHARE) / 100);

export const partnerStats = (partnerId: number, at: Date = new Date()): PartnerStats => {
  const links = listLinks(partnerId);
  const byCode = new Map<string, LinkStats>(
    links.map((link) => [link.code, { link, clicks: 0, users: 0, buyers: 0, payments: 0, grossKop: 0, incomeKop: 0, shareKop: 0 }])
  );
  for (const row of db
    .prepare('SELECT c.code, COUNT(*) AS n FROM ref_clicks c JOIN ref_links l ON l.code = c.code WHERE l.partner_id = ? GROUP BY c.code')
    .all(partnerId)) {
    const r = countRow.parse(row);
    const item = byCode.get(r.code);
    if (item) item.clicks = r.n;
  }
  for (const row of db.prepare('SELECT code, COUNT(*) AS n FROM ref_users WHERE partner_id = ? GROUP BY code').all(partnerId)) {
    const r = countRow.parse(row);
    const item = byCode.get(r.code);
    if (item) item.users = r.n;
  }
  const rows = db
    .prepare(
      `SELECT r.user_id, r.code, p.amount, p.income_kop, p.paid_at FROM ref_users r
       JOIN payments p ON p.user_id = r.user_id
       WHERE r.partner_id = ? AND p.status = 'succeeded' AND p.paid_at IS NOT NULL AND p.paid_at >= r.created_at`
    )
    .all(partnerId)
    .map((row) => earningRow.parse(row));
  const holdEdge = new Date(at.getTime() - env.PARTNER_HOLD_DAYS * 86400000).toISOString();
  const buyers = new Set<number>();
  const buyersByCode = new Map<string, Set<number>>();
  let grossKop = 0;
  let incomeKop = 0;
  let earnedKop = 0;
  let maturedKop = 0;
  for (const row of rows) {
    const gross = row.amount * 100;
    const income = row.income_kop ?? gross;
    const share = shareOf(income);
    grossKop += gross;
    incomeKop += income;
    earnedKop += share;
    if (row.paid_at <= holdEdge) maturedKop += share;
    buyers.add(row.user_id);
    const item = byCode.get(row.code);
    if (item) {
      item.payments += 1;
      item.grossKop += gross;
      item.incomeKop += income;
      item.shareKop += share;
      const set = buyersByCode.get(row.code) ?? new Set<number>();
      set.add(row.user_id);
      buyersByCode.set(row.code, set);
    }
  }
  for (const [code, set] of buyersByCode) {
    const item = byCode.get(code);
    if (item) item.buyers = set.size;
  }
  const sums = payoutSums(partnerId);
  const users = [...byCode.values()].reduce((sum, item) => sum + item.users, 0);
  return {
    links: [...byCode.values()],
    users,
    buyers: buyers.size,
    payments: rows.length,
    grossKop,
    incomeKop,
    earnedKop,
    maturedKop,
    paidKop: sums.paid,
    pendingKop: sums.pending,
    balanceKop: Math.max(0, earnedKop - sums.paid - sums.pending),
    availableKop: Math.max(0, maturedKop - sums.paid - sums.pending)
  };
};

const sumRow = z.object({ status: z.string(), n: z.number() });

const payoutSums = (partnerId: number) => {
  const sums = { paid: 0, pending: 0 };
  for (const row of db.prepare('SELECT status, COALESCE(SUM(amount_kop), 0) AS n FROM ref_payouts WHERE partner_id = ? GROUP BY status').all(partnerId)) {
    const r = sumRow.parse(row);
    if (r.status === 'paid') sums.paid = r.n;
    if (r.status === 'pending') sums.pending = r.n;
  }
  return sums;
};

const payoutRow = z.object({
  id: z.number(),
  partner_id: z.number(),
  amount_kop: z.number(),
  details: z.string(),
  status: z.enum(['pending', 'paid', 'rejected']),
  created_at: z.string(),
  done_at: z.string().nullable(),
  receipt: z.string().nullable()
});

export type Payout = {
  id: number;
  partnerId: number;
  amountKop: number;
  details: string;
  status: 'pending' | 'paid' | 'rejected';
  createdAt: string;
  doneAt: string | null;
  receipt: string | null;
};

const toPayout = (row: unknown): Payout | null => {
  if (row === undefined) return null;
  const r = payoutRow.parse(row);
  return { id: r.id, partnerId: r.partner_id, amountKop: r.amount_kop, details: r.details, status: r.status, createdAt: r.created_at, doneAt: r.done_at, receipt: r.receipt };
};

const payoutList = (rows: unknown[]) => rows.map((row) => toPayout(row)).filter((p): p is Payout => p !== null);

export const getPayout = (id: number) => toPayout(db.prepare('SELECT * FROM ref_payouts WHERE id = ?').get(id));

export const listPayouts = (partnerId: number) => payoutList(db.prepare('SELECT * FROM ref_payouts WHERE partner_id = ? ORDER BY id DESC LIMIT 20').all(partnerId));

export const pendingPayouts = () => payoutList(db.prepare("SELECT * FROM ref_payouts WHERE status = 'pending' ORDER BY id").all());

/** Сумма к выплате: доступное, округлённое вниз до рублей. */
export const payoutAmountKop = (partnerId: number) => Math.floor(partnerStats(partnerId).availableKop / 100) * 100;

export type PayoutRequest = { ok: true; payout: Payout } | { ok: false; reason: 'pending' | 'too_small' };

export const requestPayout = (partnerId: number, details: string): PayoutRequest => {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (db.prepare("SELECT 1 AS n FROM ref_payouts WHERE partner_id = ? AND status = 'pending'").get(partnerId) !== undefined) {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'pending' };
    }
    const amount = payoutAmountKop(partnerId);
    if (amount < env.PARTNER_MIN_PAYOUT * 100) {
      db.exec('ROLLBACK');
      return { ok: false, reason: 'too_small' };
    }
    const result = db
      .prepare("INSERT INTO ref_payouts (partner_id, amount_kop, details, status, created_at) VALUES (?, ?, ?, 'pending', ?)")
      .run(partnerId, amount, details.slice(0, 200), now());
    db.exec('COMMIT');
    const payout = getPayout(Number(result.lastInsertRowid));
    if (!payout) throw new Error('payout_missing');
    return { ok: true, payout };
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
};

/** Отмечает заявку выплаченной или отклонённой. Возвращает null, если заявка уже обработана. */
export const settlePayout = (id: number, status: 'paid' | 'rejected') => {
  const changed = db.prepare("UPDATE ref_payouts SET status = ?, done_at = ? WHERE id = ? AND status = 'pending'").run(status, now(), id);
  return Number(changed.changes) === 0 ? null : getPayout(id);
};

/** Прикрепляет ссылку на чек к последней выплаченной заявке без чека. */
export const attachReceipt = (partnerId: number, receipt: string) => {
  const row = db.prepare("SELECT id FROM ref_payouts WHERE partner_id = ? AND status = 'paid' AND receipt IS NULL ORDER BY id DESC LIMIT 1").get(partnerId);
  if (row === undefined) return null;
  const id = z.object({ id: z.number() }).parse(row).id;
  db.prepare('UPDATE ref_payouts SET receipt = ? WHERE id = ?').run(receipt.slice(0, 300), id);
  return getPayout(id);
};
