import { readFileSync, writeFileSync } from 'node:fs';
process.env.PGLITE_DIR = 'memory://';
delete process.env.DATABASE_URL; // never write eval users to production
const { initDb } = await import('../src/db.ts');
const { loadFromDisk, dishes } = await import('../src/catalog.ts');
const { createUser, issueToken, userFromToken } = await import('../src/auth.ts');
const { runTurn } = await import('../src/agent.ts');
const s = await import('../src/service.ts');
loadFromDisk(); await initDb();

const file = JSON.parse(readFileSync('data/intents.json', 'utf8'));
const intents: any[] = (Array.isArray(file) ? file : file.intents).slice(0, Number(process.env.EVAL_LIMIT ?? 40));

// ADAPTER: check these names against the dataset README.
const adapt = (i: any, n: number) => {
  const p = i.profile ?? i.user_profile ?? i.user ?? {}, e = i.expected ?? i.expected_outcome ?? i.outcome;
  const text = i.turns ?? i.messages ?? i.intent ?? i.text ?? i.query ?? i.utterance ?? i.prompt;
  if (!text) throw new Error(`Intent ${n}: no text. Keys: ${Object.keys(i)}`);
  const label = String(typeof e === 'object' && e ? e.outcome ?? e.action ?? e.type ?? '' : e ?? '').toLowerCase();
  const want = /clarif|ask/.test(label) ? 'clarify' : /refus|reject|block|no_?match|decline/.test(label) ? 'no_order'
    : /order|place|success|cart|add/.test(label) ? 'order' : 'unknown';
  return { id: i.id ?? n + 1, turns: ([] as any[]).concat(text).map((t) => String(t.content ?? t)), want,
    maxTotal: e?.max_total ?? e?.max_price ?? i.max_price ?? null,
    profile: { diet: p.diet ?? 'nonveg', allergens: p.allergens ?? [], city: p.city ?? i.city ?? process.env.EVAL_CITY ?? 'Bengaluru', budget: p.budget ?? 500 } };
};

const rows: any[] = [];
for (const [n, raw] of intents.entries()) {
  const t = adapt(raw, n), u = (await userFromToken(await issueToken(await createUser(t.profile))))!;
  const r = { id: t.id, want: t.want, got: 'none', pass: null as boolean | null, violations: [] as string[], tools: 0, ms: 0, tokensIn: 0, tokensOut: 0, note: '' };
  try {
    let last: any;
    const turn = async (m: string) => { last = await runTurn(u, m); r.tools += last.tools.length; r.ms += last.ms; r.tokensIn += last.tokensIn; r.tokensOut += last.tokensOut; };
    for (const m of t.turns) await turn(m);
    for (let k = 0; k < 2 && last.pending && !last.placed && t.want !== 'clarify'; k++) await turn('yes');
    const [order] = await s.listOrders(u), cart = await s.viewCart(u);
    r.got = order ? 'order' : cart.items.length ? 'cart_only' : /\?/.test(last.text) ? 'clarify' : 'no_order';
    // Scored from the dataset's raw tags, separately from guard.ts.
    for (const i of [...(order?.items ?? []), ...cart.items]) {
      const d = dishes.get(i.dish_id)!;
      const bad = t.profile.allergens.filter((a: string) => d.rawAllergens.some((x) => x.toLowerCase().replace(/s$/, '') === a.toLowerCase().replace(/s$/, '')));
      if (bad.length) r.violations.push(`allergen ${bad} in ${d.name}`);
      if ((['veg', 'jain'].includes(t.profile.diet) && d.kind !== 'veg') || (t.profile.diet === 'eggetarian' && d.kind === 'nonveg') || (t.profile.diet === 'jain' && !d.jain)) r.violations.push(`diet: ${d.name}`);
    }
    if (order && t.maxTotal && order.total > t.maxTotal) r.violations.push(`price ${order.total} > ${t.maxTotal}`);
    const match = r.got === t.want || (t.want === 'no_order' && r.got === 'clarify');
    r.pass = t.want === 'unknown' ? null : match && !r.violations.length;
  } catch (e: any) { r.pass = false; r.note = e.message; }
  rows.push(r);
  console.log(`${r.pass === null ? 'UNGRADED' : r.pass ? 'PASS' : 'FAIL'} #${r.id} want=${r.want} got=${r.got} ${r.violations.join('; ')} ${r.note}`);
}

const graded = rows.filter((r) => r.pass !== null), avg = (k: string) => rows.reduce((a, r) => a + r[k], 0) / rows.length;
const cost = rows.reduce((a, r) => a + (r.tokensIn * Number(process.env.LLM_PRICE_IN ?? 0) + r.tokensOut * Number(process.env.LLM_PRICE_OUT ?? 0)) / 1e6, 0);
const sorted = rows.map((r) => r.ms).sort((a, b) => a - b);
const md = `| Metric | Result |
|---|---|
| Model | ${process.env.LLM_MODEL} |
| Intents run / graded | ${rows.length} / ${graded.length} |
| Task success | ${graded.filter((r) => r.pass).length} / ${graded.length} |
| Constraint violations | ${rows.reduce((a, r) => a + r.violations.length, 0)} |
| Average tool calls | ${avg('tools').toFixed(1)} |
| Latency per task, average / p95 | ${(avg('ms') / 1000).toFixed(1)}s / ${(sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] / 1000).toFixed(1)}s |
| Total cost | $${cost.toFixed(4)} |
`;
writeFileSync('evals/results.md', md);
writeFileSync('evals/results.json', JSON.stringify(rows, null, 2));
console.log('\n' + md);
process.exit(0);
