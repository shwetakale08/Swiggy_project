import pg from 'pg';
import { PGlite } from '@electric-sql/pglite';

export type Q = (sql: string, params?: any[]) => Promise<any[]>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY, email text UNIQUE, pass text,
  city text NOT NULL, address text NOT NULL DEFAULT '',
  lat double precision, lng double precision,
  diet text NOT NULL CHECK (diet IN ('veg','jain','eggetarian','nonveg')),
  allergens jsonb NOT NULL DEFAULT '[]', budget int NOT NULL DEFAULT 500);
CREATE TABLE IF NOT EXISTS sessions (
  hash text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL);
CREATE TABLE IF NOT EXISTS carts (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text, items jsonb NOT NULL DEFAULT '[]',
  constraints jsonb NOT NULL DEFAULT '{"diets":[],"allergens":[]}');
CREATE TABLE IF NOT EXISTS confirmations (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  cart_hash text NOT NULL, stage int NOT NULL,
  expires_at timestamptz NOT NULL, used_at timestamptz);
CREATE TABLE IF NOT EXISTS orders (
  id text PRIMARY KEY, user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  restaurant_id text NOT NULL, restaurant_name text NOT NULL,
  items jsonb NOT NULL, total int NOT NULL, status text NOT NULL,
  eta_minutes int NOT NULL, confirmation_id text UNIQUE NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), next_at timestamptz NOT NULL);
CREATE INDEX IF NOT EXISTS orders_user ON orders(user_id, created_at DESC);
CREATE TABLE IF NOT EXISTS chats (
  user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  messages jsonb NOT NULL DEFAULT '[]', pending jsonb);
`;

export let q: Q;
export let tx: <T>(fn: (q: Q) => Promise<T>) => Promise<T>;

export async function initDb() {
  if (process.env.DATABASE_URL) {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    await pool.query(SCHEMA);
    q = async (s, p) => (await pool.query(s, p)).rows;
    tx = async (fn) => {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const out = await fn(async (s, p) => (await c.query(s, p)).rows);
        await c.query('COMMIT');
        return out;
      } catch (e) { await c.query('ROLLBACK'); throw e; }
      finally { c.release(); }
    };
  } else {
    const db = new PGlite(process.env.PGLITE_DIR ?? './.pglite');
    await db.exec(SCHEMA);
    q = async (s, p) => (await db.query(s, p)).rows as any[];
    tx = (fn) => db.transaction((t) =>
      fn(async (s, p) => (await t.query(s, p)).rows as any[])) as Promise<any>;
  }
}
