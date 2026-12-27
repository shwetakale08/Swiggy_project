import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { q } from './db.ts';
import { AppError, type Diet } from './guard.ts';

export type User = {
  id: string; email: string | null; city: string; address: string;
  lat: number | null; lng: number | null; diet: Diet; allergens: string[]; budget: number;
};
export const Profile = z.object({
  diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']),
  allergens: z.array(z.string().max(40)).max(30).default([]),
  city: z.string().min(1).max(60),
  budget: z.number().int().positive().max(100000).default(500),
  address: z.string().max(300).default(''),
  lat: z.number().min(-90).max(90).nullish(), lng: z.number().min(-180).max(180).nullish(),
});
const Creds = z.object({ email: z.string().email().max(200).toLowerCase(), password: z.string().min(8).max(200) });
const COLS = 'id,email,city,address,lat,lng,diet,allergens,budget';
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export async function issueToken(userId: string, days = 30) {
  const token = 'twg_' + randomBytes(32).toString('base64url');
  await q('INSERT INTO sessions VALUES ($1,$2,$3)', [sha(token), userId, new Date(Date.now() + days * 864e5)]);
  return token;
}
export async function userFromToken(token?: string): Promise<User | null> {
  if (!token) return null;
  const [u] = await q(`SELECT ${COLS} FROM users WHERE id =
    (SELECT user_id FROM sessions WHERE hash=$1 AND expires_at > now())`, [sha(token)]);
  return u ?? null;
}
export const revoke = (token: string) => q('DELETE FROM sessions WHERE hash=$1', [sha(token)]);

export async function createUser(profile: unknown, creds?: unknown): Promise<string> {
  const p = Profile.parse(profile), id = randomUUID();
  let email = null, pass = null;
  if (creds) {
    const c = Creds.parse(creds), salt = randomBytes(16);
    email = c.email;
    pass = `${salt.toString('hex')}:${scryptSync(c.password, salt, 64).toString('hex')}`;
    if ((await q('SELECT 1 FROM users WHERE email=$1', [email])).length)
      throw new AppError('EMAIL_TAKEN', 'An account with this email already exists', 409);
  }
  await q('INSERT INTO users VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)',
    [id, email, pass, p.city, p.address, p.lat ?? null, p.lng ?? null, p.diet, JSON.stringify(p.allergens), p.budget]);
  return id;
}
export async function login(body: unknown): Promise<string> {
  const c = Creds.parse(body);
  const [u] = await q('SELECT id, pass FROM users WHERE email=$1', [c.email]);
  const [salt, hash] = (u?.pass ?? `${'00'.repeat(16)}:${'00'.repeat(64)}`).split(':');
  const ok = timingSafeEqual(scryptSync(c.password, Buffer.from(salt, 'hex'), 64), Buffer.from(hash, 'hex'));
  if (!u || !ok) throw new AppError('BAD_LOGIN', 'Wrong email or password', 401);
  return u.id;
}
export async function updateProfile(id: string, body: unknown) {
  const p = Profile.parse(body);
  await q('UPDATE users SET city=$2,address=$3,lat=$4,lng=$5,diet=$6,allergens=$7,budget=$8 WHERE id=$1',
    [id, p.city, p.address, p.lat ?? null, p.lng ?? null, p.diet, JSON.stringify(p.allergens), p.budget]);
}
