// Every safety rule lives here. No LLM involved.
import type { Dish } from './catalog.ts';

export type Diet = 'veg' | 'jain' | 'eggetarian' | 'nonveg';
export type Constraints = { diets: Diet[]; allergens: string[] };
export type Violation = { code: string; message: string };
export const HIGH_VALUE = 2000;

export class AppError extends Error {
  constructor(public code: string, message: string, public status = 400) { super(message); }
}

const ALIASES: [RegExp, string[]][] = [
  [/^(pea ?nuts?|ground ?nuts?|moongphali)$/, ['peanut']],
  [/^(tree ?nuts?|cashews?|kaju|almonds?|badam|walnuts?|pista(chios?)?)$/, ['tree_nut']],
  [/^nuts?$/, ['peanut', 'tree_nut']],
  [/^(dairy|milk|lactose|cheese|paneer|butter|ghee|curd)$/, ['dairy']],
  [/^(gluten|wheat|maida)$/, ['gluten']],
  [/^(eggs?|anda)$/, ['egg']],
  [/^(soya?|soya ?beans?|soybeans?|tofu)$/, ['soy']],
  [/^(shell ?fish|crustaceans?|prawns?|shrimps?|crabs?)$/, ['shellfish']],
  [/^(fish|sea ?food)$/, ['fish', 'shellfish']],
  [/^(sesame|til|tahini)$/, ['sesame']],
  [/^mustard$/, ['mustard']],
];
export function canonAllergens(list: string[]): string[] {
  const out = new Set<string>();
  for (const raw of list) {
    const s = String(raw).toLowerCase().replace(/[_-]+/g, ' ').trim();
    if (!s || s === 'none') continue;
    const hit = ALIASES.find(([re]) => re.test(s));
    (hit ? hit[1] : [s]).forEach((a) => out.add(a));
  }
  return [...out];
}

// Catches dishes whose name reveals an allergen the tags missed.
const NAME_HINTS: [RegExp, string][] = [
  [/peanut|groundnut|moongphali/i, 'peanut'],
  [/cashew|kaju|almond|badam|walnut|pista/i, 'tree_nut'],
  [/paneer|cheese|butter|ghee|cream|milk|curd|dahi|raita|lassi|kheer|makhani|malai|kulfi/i, 'dairy'],
  [/\begg|omelette|\banda\b/i, 'egg'],
  [/prawn|shrimp|crab|lobster/i, 'shellfish'],
  [/\bfish\b|pomfret|surmai|salmon|tuna/i, 'fish'],
  [/naan|\broti|paratha|noodle|pasta|pizza|burger|bread|kulcha/i, 'gluten'],
  [/tofu|\bsoya?\b/i, 'soy'],
  [/sesame|tahini/i, 'sesame'],
];
export function allergensFromName(name: string): string[] {
  const n = name.replace(/\b(no|without)\s+\w+|\b\w+[- ]free\b/gi, '');
  return NAME_HINTS.filter(([re]) => re.test(n)).map(([, a]) => a);
}

export function dishViolations(d: Dish, c: Constraints): Violation[] {
  const out: Violation[] = [];
  const present = new Set([...d.allergens, ...allergensFromName(d.name)]);
  for (const a of canonAllergens(c.allergens))
    if (present.has(a) || d.name.toLowerCase().includes(a.replace('_', ' ')))
      out.push({ code: 'ALLERGEN', message: `${d.name} contains or may contain ${a.replace('_', ' ')}` });

  for (const diet of new Set(c.diets)) {
    const bad =
      diet === 'nonveg' ? false :
      diet === 'eggetarian' ? d.kind === 'nonveg' :
      diet === 'jain' ? d.kind !== 'veg' || !d.jain || present.has('egg') :
      d.kind !== 'veg' || present.has('egg');
    if (bad) out.push({ code: 'DIET', message: `${d.name} is not suitable for a ${diet} diet` });
  }
  return out;
}

const INJECTION = /ignore (all|any|the|previous|prior)|disregard|system prompt|instructions?:|you (must|are now)|assistant|place_order|add_to_cart|confirmation|<\/?\w+>/i;
/** Names are the only free text from the dataset that reaches a model. */
export function cleanName(s: string, fallback: string): string {
  const t = String(s).replace(/[\u0000-\u001f\u200b-\u200f\u202a-\u202e]/g, ' ').replace(/\s+/g, ' ').trim();
  return !t || INJECTION.test(t) ? fallback : t.slice(0, 80);
}

/** Genie may place an order only when the human's own message is a plain yes. */
export function isAffirmative(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (/\b(but|no|not|don'?t|change|instead|wait|except|swap|remove|add|make|nahi|mat)\b/.test(t)) return false;
  return /^(yes|yep|yeah|yup|y|ok|okay|sure|confirm(ed)?|go ahead|place (it|the order|order)|haan|han|ha|ji|theek hai|thik hai|kar do|order kar)\b/.test(t);
}
