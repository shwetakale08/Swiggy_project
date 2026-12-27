import { readFileSync } from 'node:fs';
import { canonAllergens, cleanName } from './guard.ts';

export type Restaurant = {
  id: string; name: string; city: string; cuisines: string[]; rating: number;
  lat?: number; lng?: number; open?: boolean; opens?: string; closes?: string;
};
export type Dish = {
  id: string; restaurantId: string; name: string; cuisine: string; price: number;
  kind: 'veg' | 'egg' | 'nonveg'; jain: boolean; spice: number;
  allergens: string[]; rawAllergens: string[]; prep: number; rating?: number; available: boolean;
};

export const restaurants = new Map<string, Restaurant>();
export const dishes = new Map<string, Dish>();
export const menus = new Map<string, Dish[]>();
const centres = new Map<string, { lat: number; lng: number }>();
export let maxSpice = 0;

const get = (o: any, ...names: string[]) => {
  for (const n of names) if (o[n] !== undefined && o[n] !== null && o[n] !== '') return o[n];
};
const need = (o: any, what: string, ...names: string[]) => {
  const v = get(o, ...names);
  if (v === undefined) throw new Error(`Dataset: no "${what}" (tried ${names}). Keys present: ${Object.keys(o)}`);
  return v;
};
const list = (v: any): string[] =>
  Array.isArray(v) ? v.map(String) : v ? String(v).split(/[,;|]/).map((s) => s.trim()).filter(Boolean) : [];
const bool = (v: any) => v === true || v === 1 || /^(true|yes|1|open)$/i.test(String(v));
const num = (v: any) => (v === undefined || v === '' || isNaN(Number(v)) ? undefined : Number(v));

export function normCity(c: string) {
  const s = c.trim().toLowerCase();
  return ({ bangalore: 'bengaluru', bombay: 'mumbai', 'new delhi': 'delhi', madras: 'chennai', calcutta: 'kolkata', poona: 'pune' } as any)[s] ?? s;
}

function kindOf(o: any): Dish['kind'] {
  const v = need(o, 'veg/non-veg', 'veg', 'is_veg', 'isVeg', 'diet', 'type', 'veg_type', 'food_type', 'veg_or_nonveg');
  const s = String(v).toLowerCase().replace(/[^a-z0-9]/g, '');
  let kind: Dish['kind'] =
    /^(true|1|yes|veg|vegetarian|vegan|jain)$/.test(s) ? 'veg' : /^egg/.test(s) ? 'egg' : 'nonveg'; // unknown = most restricted
  if (kind === 'veg' && /chicken|mutton|lamb|\bfish\b|prawn|beef|pork|keema/i.test(o.name ?? '') &&
      !/mock|soya|vegan|\bveg\b/i.test(o.name)) kind = 'nonveg';
  return kind;
}
function spiceOf(v: any): number {
  const n = num(v);
  if (n !== undefined) return n;
  const s = String(v ?? '').toLowerCase();
  return /extra|very/.test(s) ? 4 : /hot|spicy|high/.test(s) ? 3 : /med/.test(s) ? 2 : /mild|low/.test(s) ? 1 : 0;
}

export function loadCatalog(rs: any[], ds: any[]) {
  restaurants.clear(); dishes.clear(); menus.clear(); centres.clear(); maxSpice = 0;
  for (const o of rs) {
    const id = String(need(o, 'restaurant id', 'id', 'restaurant_id', 'restaurantId'));
    const loc = typeof o.location === 'object' && o.location ? o.location : {};
    const open = get(o, 'is_open', 'isOpen', 'open', 'open_now');
    restaurants.set(id, {
      id, name: cleanName(need(o, 'name', 'name', 'restaurant_name'), `Restaurant ${id}`),
      city: String(get(o, 'city') ?? need(loc, 'city', 'city')),
      cuisines: list(need(o, 'cuisine', 'cuisine', 'cuisines')),
      rating: num(get(o, 'rating', 'avg_rating')) ?? 0,
      lat: num(get(o, 'lat', 'latitude') ?? get(loc, 'lat', 'latitude')),
      lng: num(get(o, 'lng', 'lon', 'longitude') ?? get(loc, 'lng', 'lon', 'longitude')),
      open: open === undefined ? undefined : bool(open),
      opens: get(o, 'opens_at', 'open_time', 'opening_time', 'opens'),
      closes: get(o, 'closes_at', 'close_time', 'closing_time', 'closes'),
    });
  }
  for (const o of ds) {
    const id = String(need(o, 'dish id', 'id', 'dish_id', 'dishId'));
    const restaurantId = String(need(o, 'restaurant id', 'restaurant_id', 'restaurantId'));
    const r = restaurants.get(restaurantId);
    if (!r) throw new Error(`Dish ${id} points to unknown restaurant ${restaurantId}`);
    if (!('allergens' in o)) throw new Error(`Dish ${id} has no allergens field`);
    const avail = get(o, 'available', 'is_available', 'in_stock');
    const raw = list(o.allergens);
    const d: Dish = {
      id, restaurantId, name: cleanName(need(o, 'name', 'name', 'dish_name'), `Dish ${id}`),
      cuisine: String(get(o, 'cuisine') ?? r.cuisines[0] ?? ''),
      price: Math.round(Number(need(o, 'price', 'price', 'price_inr'))),
      kind: kindOf(o), jain: bool(get(o, 'jain_friendly', 'jainFriendly', 'is_jain', 'jain') ?? false),
      spice: spiceOf(get(o, 'spice_level', 'spiceLevel', 'spice')),
      rawAllergens: raw, allergens: canonAllergens(raw),
      prep: Number(need(o, 'prep time', 'prep_time', 'prep_time_min', 'prep_time_mins', 'prep_time_minutes', 'prep_minutes', 'prepTime')),
      rating: num(get(o, 'rating')), available: avail === undefined ? true : bool(avail),
    };
    if (!Number.isFinite(d.price) || !Number.isFinite(d.prep)) throw new Error(`Dish ${id}: price or prep time is not a number`);
    dishes.set(id, d);
    maxSpice = Math.max(maxSpice, d.spice);
    (menus.get(restaurantId) ?? menus.set(restaurantId, []).get(restaurantId)!).push(d);
  }
  const groups = new Map<string, Restaurant[]>();
  for (const r of restaurants.values()) if (r.lat !== undefined && r.lng !== undefined) {
    const c = normCity(r.city);
    groups.set(c, [...(groups.get(c) ?? []), r]);
  }
  for (const [c, g] of groups) centres.set(c, {
    lat: g.reduce((s, r) => s + r.lat!, 0) / g.length, lng: g.reduce((s, r) => s + r.lng!, 0) / g.length });
}

export function loadFromDisk(dir = 'data') {
  const read = (f: string, key: string) => {
    const j = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8'));
    return Array.isArray(j) ? j : j[key];
  };
  loadCatalog(read('restaurants.json', 'restaurants'), read('dishes.json', 'dishes'));
}

export function isOpen(r: Restaurant, now = new Date()): boolean {
  if (r.open === false) return false;
  if (!r.opens || !r.closes) return r.open ?? true;
  const [h, m] = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .format(now).split(':').map(Number);
  const mins = (s: string) => { const [a, b = 0] = String(s).split(':').map(Number); return a * 60 + b; };
  const t = h * 60 + m, o = mins(r.opens), c = mins(r.closes);
  return o === c ? true : o < c ? t >= o && t < c : t >= o || t < c; // handles past-midnight closing
}

/** Straight-line km x 1.3 road factor, at 20 km/h. */
export function travelMinutes(u: { city: string; lat?: number | null; lng?: number | null }, r: Restaurant): number {
  const from = u.lat != null && u.lng != null ? { lat: u.lat, lng: u.lng } : centres.get(normCity(u.city));
  if (!from || r.lat === undefined || r.lng === undefined) return 12;
  const rad = Math.PI / 180, dLat = (r.lat - from.lat) * rad, dLng = (r.lng - from.lng) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(from.lat * rad) * Math.cos(r.lat * rad) * Math.sin(dLng / 2) ** 2;
  return Math.ceil(2 * 6371 * Math.asin(Math.sqrt(a)) * 1.3 * 3);
}
