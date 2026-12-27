import express, { type Request, type Response, type NextFunction } from 'express';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ZodError, z } from 'zod';
import * as auth from './auth.ts';
import { runTurn } from './agent.ts';
import { loadFromDisk, dishes, restaurants } from './catalog.ts';
import { initDb, q } from './db.ts';
import { AppError } from './guard.ts';
import { buildServer } from './mcp.ts';
import * as s from './service.ts';

loadFromDisk();
await initDb();
const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '200kb' }));
app.use(express.static('public'));

const bearer = (r: Request) => r.headers.authorization?.match(/^Bearer (.+)$/i)?.[1];
const cookie = (r: Request) => r.headers.cookie?.match(/(?:^|; )twg=([^;]+)/)?.[1];
const setCookie = (res: Response, t: string) =>
  res.cookie('twg', t, { httpOnly: true, sameSite: 'lax', secure: process.env.NODE_ENV === 'production', maxAge: 30 * 864e5 });
const authed = async (req: Request, res: Response, next: NextFunction) => {
  const u = await auth.userFromToken(bearer(req) ?? cookie(req));
  if (!u) return void res.status(401).json({ error: 'UNAUTHORIZED', message: 'Log in first' });
  res.locals.user = u; next();
};
const hits = new Map<string, { n: number; t: number }>();
const limit = (max: number) => (req: Request, res: Response, next: NextFunction) => {
  const k = req.ip + req.path, now = Date.now(), h = hits.get(k);
  if (!h || now - h.t > 60e3) { hits.set(k, { n: 1, t: now }); return next(); }
  if (++h.n > max) return void res.status(429).json({ error: 'RATE_LIMITED', message: 'Too many requests' });
  next();
};

app.get('/health', (_q, r) => void r.json({ ok: true, restaurants: restaurants.size, dishes: dishes.size }));
app.get('/api/cities', (_q, r) => void r.json([...new Set([...restaurants.values()].map((x) => x.city))].sort()));
app.post('/api/signup', limit(20), async (req, res) => {
  const id = await auth.createUser(req.body.profile, req.body);
  setCookie(res, await auth.issueToken(id)); res.status(201).json({ ok: true });
});
app.post('/api/login', limit(10), async (req, res) => { setCookie(res, await auth.issueToken(await auth.login(req.body))); res.json({ ok: true }); });
app.post('/api/logout', async (req, res) => { const t = cookie(req); if (t) await auth.revoke(t); res.clearCookie('twg').json({ ok: true }); });
app.post('/api/eval/token', limit(300), async (req, res) => {
  if (process.env.ENABLE_EVAL_TOKEN === 'false') throw new AppError('DISABLED', 'Eval tokens are disabled', 403);
  res.json({ token: await auth.issueToken(await auth.createUser(req.body), 2) });
});

app.get('/api/me', authed, (_q, r) => void r.json(r.locals.user));
app.put('/api/me', authed, async (req, r) => { await auth.updateProfile(r.locals.user.id, req.body); r.json({ ok: true }); });
app.post('/api/mcp-token', authed, async (_q, r) => void r.json({ token: await auth.issueToken(r.locals.user.id) }));

const Search = z.object({ query: z.string().optional(), cuisine: z.string().optional(), diet: z.enum(['veg', 'jain', 'eggetarian', 'nonveg']).optional(),
  max_price: z.coerce.number().optional(), min_rating: z.coerce.number().optional(), max_eta_minutes: z.coerce.number().optional(),
  sort_by: z.enum(['rating', 'eta', 'price']).optional(), limit: z.coerce.number().int().min(1).max(20).optional() });
const Add = z.object({ dish_id: z.string(), quantity: z.number().int().min(0).max(20).optional(), mode: z.enum(['add', 'set']).optional(), replace_cart: z.boolean().optional() });
app.get('/api/restaurants', authed, (req, r) => void r.json(s.search(r.locals.user, Search.parse(req.query))));
app.get('/api/restaurants/:id/menu', authed, (req, r) => void r.json(s.menu(r.locals.user, { restaurant_id: String(req.params.id) })));
app.get('/api/cart', authed, async (_q, r) => void r.json(await s.viewCart(r.locals.user)));
app.post('/api/cart/items', authed, async (req, r) => void r.json(await s.addToCart(r.locals.user, Add.parse(req.body))));
app.post('/api/orders/preview', authed, async (_q, r) => void r.json(await s.previewOrder(r.locals.user)));
app.post('/api/orders', authed, async (req, r) => void r.json(await s.placeOrder(r.locals.user, z.string().parse(req.body.confirmation_id))));
app.get('/api/orders', authed, async (_q, r) => void r.json(await s.listOrders(r.locals.user)));
app.get('/api/orders/:id', authed, async (req, r) => void r.json(await s.trackOrder(r.locals.user, String(req.params.id))));
app.post('/api/orders/:id/cancel', authed, async (req, r) => void r.json(await s.cancelOrder(r.locals.user, String(req.params.id))));

const sse = (res: Response) => {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
  return (event: string, data: any) => { if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); };
};
app.get('/api/events', authed, (req, res) => {
  const send = sse(res), id = res.locals.user.id, fn = (o: any) => send('order', o);
  s.bus.on(id, fn);
  const ping = setInterval(() => res.write(': ping\n\n'), 25e3);
  req.on('close', () => { s.bus.off(id, fn); clearInterval(ping); });
});
app.post('/api/chat', authed, limit(30), async (req, res) => {
  const text = z.string().trim().min(1).max(2000).parse(req.body.message), send = sse(res);
  try { const r = await runTurn(res.locals.user, text, send); send('done', { tools: r.tools.length, ms: r.ms }); }
  catch (e: any) { console.error(e); send('error', { message: e instanceof AppError ? e.message : 'Genie had a problem. Please try again.' }); }
  res.end();
});
app.delete('/api/chat', authed, async (_q, r) => { await q('DELETE FROM chats WHERE user_id=$1', [r.locals.user.id]); r.json({ ok: true }); });

app.post('/mcp', async (req, res) => {
  const u = await auth.userFromToken(bearer(req));
  if (!u) return void res.status(401).set('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', error: { code: -32001, message: 'Missing or invalid bearer token' }, id: null });
  const server = buildServer(u); // stateless: one server per request, bound to one user
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on('close', () => { void transport.close(); void server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
});
app.all('/mcp', (_q, r) => void r.status(405).set('Allow', 'POST').json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));

app.use((e: any, _q: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(e);
  if (e instanceof AppError) return void res.status(e.status).json({ error: e.code, message: e.message });
  if (e instanceof ZodError) return void res.status(400).json({ error: 'INVALID_INPUT', message: e.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  if (e?.type?.startsWith?.('entity.')) return void res.status(400).json({ error: 'INVALID_JSON', message: 'Bad request body' });
  console.error(e); res.status(500).json({ error: 'INTERNAL', message: 'Something went wrong' });
});

setInterval(() => s.tick().catch(console.error), 2000);
app.listen(Number(process.env.PORT ?? 3000), () => console.log(`Twiggy: ${restaurants.size} restaurants, ${dishes.size} dishes`));
