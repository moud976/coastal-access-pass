import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

const dbPath = process.env.DB_PATH || './data/app.db';
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

export const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS passes (
    id TEXT PRIMARY KEY,
    customer_name TEXT NOT NULL,
    customer_email TEXT NOT NULL,
    stripe_session_id TEXT UNIQUE,
    amount_cents INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    pin_code TEXT,
    igloo_pin_id TEXT,
    valid_from TEXT NOT NULL,
    valid_until TEXT NOT NULL,
    attachment_path TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS tide_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    tide_date TEXT NOT NULL,
    tide_time TEXT NOT NULL,
    tide_type TEXT NOT NULL CHECK (tide_type IN ('high', 'low')),
    height_meters REAL,
    coefficient INTEGER,
    source TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event TEXT NOT NULL,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

export function addAuditLog(event, details = '') {
  const stmt = db.prepare('INSERT INTO audit_logs (event, details) VALUES (?, ?)');
  stmt.run(event, typeof details === 'string' ? details : JSON.stringify(details));
}

export function createPass({
  id,
  customerName,
  customerEmail,
  stripeSessionId,
  amountCents,
  status = 'pending',
  pinCode = null,
  iglooPinId = null,
  validFrom,
  validUntil,
  attachmentPath = null,
}) {
  const stmt = db.prepare(`
    INSERT INTO passes (
      id, customer_name, customer_email, stripe_session_id,
      amount_cents, status, pin_code, igloo_pin_id,
      valid_from, valid_until, attachment_path
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  stmt.run(
    id,
    customerName,
    customerEmail,
    stripeSessionId,
    amountCents,
    status,
    pinCode,
    iglooPinId,
    validFrom,
    validUntil,
    attachmentPath
  );
  return getPassById(id);
}

export function getPassById(id) {
  return db.prepare('SELECT * FROM passes WHERE id = ?').get(id);
}

export function getPassByStripeSession(sessionId) {
  return db.prepare('SELECT * FROM passes WHERE stripe_session_id = ?').get(sessionId);
}

export function activatePass(id, { pinCode, iglooPinId }) {
  db.prepare(`
    UPDATE passes
    SET status = 'active', pin_code = ?, igloo_pin_id = ?
    WHERE id = ?
  `).run(pinCode, iglooPinId, id);
  return getPassById(id);
}

export function revokePass(id) {
  db.prepare(`UPDATE passes SET status = 'revoked' WHERE id = ?`).run(id);
  return getPassById(id);
}

export function listPasses(limit = 50) {
  return db.prepare('SELECT * FROM passes ORDER BY created_at DESC LIMIT ?').all(limit);
}

export function listAuditLogs(limit = 50) {
  return db.prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?').all(limit);
}

export function getTideRecordsByDate(tideDate) {
  return db
    .prepare('SELECT * FROM tide_records WHERE tide_date = ? ORDER BY tide_time ASC')
    .all(tideDate);
}

export function insertTideRecord({ tideDate, tideTime, tideType, heightMeters, coefficient, source = 'csv' }) {
  db.prepare(`
    INSERT INTO tide_records (tide_date, tide_time, tide_type, height_meters, coefficient, source)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(tideDate, tideTime, tideType, heightMeters, coefficient, source);
}
