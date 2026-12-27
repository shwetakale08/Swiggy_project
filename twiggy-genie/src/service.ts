import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { q, tx, type Q } from './db.ts';
import type { User } from './auth.ts';
import { dishes, isOpen, menus, normCity, restaurants, travelMinutes, type Dish, type Restaurant } from './catalog.ts';
import { AppError, HIGH_VALUE, dishViolations, type Constraints, type Diet } from './guard.ts';

export const bus = new EventEmitter().setMaxListeners(0);
type Item = { dish_id: string; quantity: number };
type Cart = { restaurant_id: string | null; items: Item[]; constraints: Constraints };
const CONFIRM_MINUTES = 10;

const merged = (u: User, c?: Partial<Constraints>): Constraints => ({
  diets: [u.diet, ...(c?.diets ?? [])], allergens: [...u.allergens, ...(c?.allergens ?? [])] });
const inArea = (u: User, r: Restaurant) => normCity(u.city) === normCity(r.city);
const dishOut = (d: Dish) => ({ dish_id: d.id, name: d.name, price: d.price, kind: d.kind,
  jain_friendly: d.jain, spice_level: d.spice, allergens: d.allergens, prep_minutes: d.prep });

export type SearchArgs = {
  query?: string; cuisine?: string; diet?: Diet; exclude_allergens?: string[]; max_price?: number;
  min_rating?: number; max_eta_minutes?: number; min_spice?: number; max_spice?: number;
  include_closed?: boolean; sort_by?: 'rating' | 'eta' | 'price'; limit?: number;
};
export function search(u: User, a: SearchArgs) {
  const c = merged(u, { diets: a.diet ? [a.diet] : [], allergens: a.exclude_allergens });
  const words = (a.query ?? '').toLowerCase().split(/\W+/).filter((w) => w.length > 1).map((w) => w.replace(/s$/, ''));
  const out = [];
  for (const r of restaurants.values()) {
    const open = isOpen(r);
    if (!inArea(u, r) || (!open && !a.include_closed) || r.rating < (a.min_rating ?? 0)) continue;
    const travel = travelMinutes(u, r);
    const hits = (menus.get(r.id) ?? []).filter((d) => {
      const cuisines = [d.cuisine, ...r.cuisines].join(' ').toLowerCase();
      const text = `${d.name} ${cuisines} ${r.name}`.toLowerCase();
      return d.available && words.every((w) => text.includes(w)) &&
        (!a.cuisine || cuisines.includes(a.cuisine.toLowerCase())) &&
        d.price <= (a.max_price ?? Infinity) && d.prep + travel <= (a.max_eta_minutes ?? Infinity) &&
        d.spice >= (a.min_spice ?? 0) && d.spice <= (a.max_spice ?? Infinity) && !dishViolations(d, c).length;
    }).sort((x, y) => (y.rating ?? 0) - (x.rating ?? 0) || x.price - y.price);
    if (hits.length) out.push({
      restaurant_id: r.id, name: r.name, cuisines: r.cuisines, rating: r.rating, is_open: open, travel_minutes: travel,
      matching_dishes: hits.slice(0, 5).map((d) => ({ ...dishOut(d), eta_minutes: d.prep + travel })),
    });
  }
  const best = (r: any, k: string) => Math.min(...r.matching_dishes.map((d: any) => d[k]));
  out.sort((x, y) => a.sort_by === 'eta' ? best(x, 'eta_minutes') - best(y, 'eta_minutes')
    : a.sort_by === 'price' ? best(x, 'price') - best(y, 'price') : y.rating - x.rating);
  return { total_matches: out.length, restaurants: out.slice(0, a.limit ?? 8) };
}

function mustRestaurant(id: string) {
  const r = restaurants.get(id);
  if (!r) throw new AppError('NOT_FOUND', `No restaurant with id ${id}`, 404);
  return r;
}
export function menu(u: User, a: { restaurant_id: string; query?: string; max_price?: number }) {
  const r = mustRestaurant(a.restaurant_id), travel = travelMinutes(u, r), c = merged(u);
  return {
    restaurant_id: r.id, name: r.name, is_open: isOpen(r), rating: r.rating,
    dishes: (menus.get(r.id) ?? [])
      .filter((d) => d.price <= (a.max_price ?? Infinity) && d.name.toLowerCase().includes((a.query ?? '').toLowerCase()))
      .map((d) => {
        const v = dishViolations(d, c).map((x) => x.message);
        if (!d.available) v.push('Currently unavailable');
        return { ...dishOut(d), eta_minutes: d.prep + travel, allowed: !v.length, blocked_reasons: v };
      }),
  };
}

async function loadCart(db: Q, userId: string, lock = false): Promise<Cart> {
  if (lock) await db('INSERT INTO carts(user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  const [c] = await db(`SELECT restaurant_id, items, constraints FROM carts WHERE user_id=$1 ${lock ? 'FOR UPDATE' : ''}`, [userId]);
  return c ?? { restaurant_id: null, items: [], constraints: { diets: [], allergens: [] } };
}
const saveCart = (db: Q, id: string, c: Cart) =>
  db('UPDATE carts SET restaurant_id=$2, items=$3, constraints=$4 WHERE user_id=$1',
    [id, c.restaurant_id, JSON.stringify(c.items), JSON.stringify(c.constraints)]);

function cartOut(u: User, c: Cart) {
  const r = c.restaurant_id ? restaurants.get(c.restaurant_id) : undefined;
  const items = c.items.flatMap((i) => {
    const d = dishes.get(i.dish_id);
    return d ? [{ dish_id: d.id, name: d.name, quantity: i.quantity, unit_price: d.price, line_total: d.price * i.quantity }] : [];
  });
  const total = items.reduce((s, i) => s + i.line_total, 0);
  return {
    restaurant_id: r?.id ?? null, restaurant_name: r?.name ?? null, items, total, budget: u.budget,
    over_budget: total > u.budget,
    eta_minutes: r && items.length ? travelMinutes(u, r) + Math.max(...items.map((i) => dishes.get(i.dish_id)!.prep)) : null,
  };
}
export const viewCart = async (u: User) => cartOut(u, await loadCart(q, u.id));

function assertDish(u: User, d: Dish, c: Constraints) {
  const r = mustRestaurant(d.restaurantId);
  if (!inArea(u, r)) throw new AppError('OUT_OF_AREA', `${r.name} does not deliver to ${u.city}`);
  if (!isOpen(r)) throw new AppError('RESTAURANT_CLOSED', `${r.name} is closed right now`);
  if (!d.available) throw new AppError('UNAVAILABLE', `${d.name} is unavailable`);
  const v = dishViolations(d, merged(u, c));
  if (v.length) throw new AppError(v[0].code === 'ALLERGEN' ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED', v.map((x) => x.message).join('; '));
}

export type AddArgs = { dish_id: string; quantity?: number; mode?: 'add' | 'set'; replace_cart?: boolean;
  diet?: Diet; exclude_allergens?: string[] };
export function addToCart(u: User, a: AddArgs) {
  return tx(async (db) => {
    let cart = await loadCart(db, u.id, true);
    const d = dishes.get(a.dish_id);
    if (!d) throw new AppError('NOT_FOUND', `No dish with id ${a.dish_id}`, 404);
    const old = cart.items.find((i) => i.dish_id === d.id)?.quantity ?? 0;
    const qty = a.mode === 'set' ? a.quantity ?? 1 : old + (a.quantity ?? 1);
    if (qty > 20) throw new AppError('TOO_MANY', 'Maximum 20 of one dish');
    if (qty > 0) {
      if (cart.items.length && cart.restaurant_id !== d.restaurantId) {
        if (!a.replace_cart) throw new AppError('DIFFERENT_RESTAURANT',
          'The cart has items from another restaurant. Ask the user, then retry with replace_cart=true');
        cart = { ...cart, items: [] };
      }
      // Constraints stated in chat can only tighten this cart, never loosen it.
      cart.constraints = {
        diets: [...new Set([...cart.constraints.diets, ...(a.diet ? [a.diet] : [])])],
        allergens: [...new Set([...cart.constraints.allergens, ...(a.exclude_allergens ?? [])])],
      };
      assertDish(u, d, cart.constraints);
      for (const i of cart.items) assertDish(u, dishes.get(i.dish_id)!, cart.constraints);
    }
    const idx = cart.items.findIndex((i) => i.dish_id === d.id);
    if (qty <= 0) cart.items = cart.items.filter((i) => i.dish_id !== d.id);
    else if (idx >= 0) cart.items[idx].quantity = qty;
    else cart.items.push({ dish_id: d.id, quantity: qty });
    if (!cart.items.length) { cart.restaurant_id = null; cart.constraints = { diets: [], allergens: [] }; }
    else if (qty > 0) cart.restaurant_id = d.restaurantId;
    await saveCart(db, u.id, cart);
    return cartOut(u, cart);
  });
}

// The hash covers prices, quantities and address, so any change voids the confirmation.
const hashCart = (u: User, c: Cart) => createHash('sha256').update(JSON.stringify([u.address, u.city, c.restaurant_id,
  c.items.map((i) => [i.dish_id, i.quantity, dishes.get(i.dish_id)?.price]).sort()])).digest('hex');
async function newConfirmation(db: Q, u: User, c: Cart, stage: number) {
  const id = 'cnf_' + randomBytes(18).toString('base64url');
  const expires = new Date(Date.now() + CONFIRM_MINUTES * 60e3);
  await db('INSERT INTO confirmations(id,user_id,cart_hash,stage,expires_at) VALUES ($1,$2,$3,$4,$5)',
    [id, u.id, hashCart(u, c), stage, expires]);
  return { id, expires_at: expires.toISOString() };
}
function warningsFor(u: User, total: number) {
  const w: string[] = [];
  if (total > u.budget) w.push(`Total ₹${total} is above your budget of ₹${u.budget}`);
  if (total > HIGH_VALUE) w.push(`Total ₹${total} is above ₹${HIGH_VALUE}`);
  return w;
}
function assertCart(u: User, c: Cart) {
  if (!c.items.length) throw new AppError('EMPTY_CART', 'The cart is empty');
  for (const i of c.items) {
    const d = dishes.get(i.dish_id);
    if (!d) throw new AppError('UNAVAILABLE', 'A dish in the cart no longer exists');
    assertDish(u, d, c.constraints);
  }
}

export function previewOrder(u: User) {
  return tx(async (db) => {
    const cart = await loadCart(db, u.id, true);
    assertCart(u, cart);
    const view = cartOut(u, cart), warnings = warningsFor(u, view.total);
    const c = await newConfirmation(db, u, cart, 1);
    return { confirmation_id: c.id, expires_at: c.expires_at, cart: view, address: u.address || u.city,
      warnings, needs_second_confirmation: warnings.length > 0 };
  });
}

export function placeOrder(u: User, confirmationId: string) {
  return tx(async (db) => {
    const cart = await loadCart(db, u.id, true);
    // Atomic single use: two parallel calls cannot both get a row.
    const [conf] = await db(`UPDATE confirmations SET used_at=now()
      WHERE id=$1 AND user_id=$2 AND used_at IS NULL AND expires_at > now() RETURNING *`, [confirmationId, u.id]);
    if (!conf) throw new AppError('INVALID_CONFIRMATION', 'Confirmation id is invalid, expired or already used. Call preview_order again');
    if (conf.cart_hash !== hashCart(u, cart)) throw new AppError('CART_CHANGED', 'The cart changed after the preview. Call preview_order again');
    assertCart(u, cart);
    const view = cartOut(u, cart), warnings = warningsFor(u, view.total);
    if (warnings.length && conf.stage === 1) {
      const next = await newConfirmation(db, u, cart, 2);
      return { status: 'NEEDS_RECONFIRMATION', order_id: null, confirmation_id: next.id, total: view.total,
        eta_minutes: view.eta_minutes, message: `NOT placed. ${warnings.join('. ')}. Ask the user again; only after a new yes, call place_order with this new confirmation_id.` };
    }
    const id = 'ord_' + randomUUID().slice(0, 13);
    await db(`INSERT INTO orders(id,user_id,restaurant_id,restaurant_name,items,total,status,eta_minutes,confirmation_id,next_at)
      VALUES ($1,$2,$3,$4,$5,$6,'PLACED',$7,$8,$9)`, [id, u.id, view.restaurant_id, view.restaurant_name,
      JSON.stringify(view.items), view.total, view.eta_minutes, confirmationId, new Date(Date.now() + stepMs())]);
    await saveCart(db, u.id, { restaurant_id: null, items: [], constraints: { diets: [], allergens: [] } });
    return { status: 'PLACED', order_id: id, confirmation_id: null, total: view.total, eta_minutes: view.eta_minutes, message: 'Order placed' };
  });
}

const FLOW = ['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'];
const stepMs = () => Number(process.env.SIM_STEP_SECONDS ?? 20) * 1000;
const orderOut = (o: any) => ({ order_id: o.id, restaurant_name: o.restaurant_name, status: o.status, items: o.items,
  total: o.total, eta_minutes: o.eta_minutes, created_at: new Date(o.created_at).toISOString(),
  can_cancel: ['PLACED', 'ACCEPTED'].includes(o.status) });
export async function trackOrder(u: User, id?: string) {
  const [o] = id ? await q('SELECT * FROM orders WHERE id=$1 AND user_id=$2', [id, u.id])
    : await q('SELECT * FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 1', [u.id]);
  if (!o) throw new AppError('NOT_FOUND', 'Order not found', 404);
  return orderOut(o);
}
export async function cancelOrder(u: User, id: string) {
  const [o] = await q(`UPDATE orders SET status='CANCELLED' WHERE id=$1 AND user_id=$2 AND status IN ('PLACED','ACCEPTED') RETURNING *`, [id, u.id]);
  if (!o) {
    const cur = await trackOrder(u, id);
    throw new AppError('CANNOT_CANCEL', `Order is ${cur.status} and can no longer be cancelled`);
  }
  bus.emit(u.id, orderOut(o));
  return orderOut(o);
}
export async function tick() {
  const due = await q(`SELECT id, status FROM orders WHERE next_at <= now() AND status NOT IN ('DELIVERED','CANCELLED') LIMIT 200`);
  for (const d of due) {
    const [o] = await q('UPDATE orders SET status=$3, next_at=$4 WHERE id=$1 AND status=$2 RETURNING *',
      [d.id, d.status, FLOW[FLOW.indexOf(d.status) + 1], new Date(Date.now() + stepMs())]);
    if (o) bus.emit(o.user_id, orderOut(o));
  }
}
export const listOrders = async (u: User) =>
  (await q('SELECT * FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 20', [u.id])).map(orderOut);
