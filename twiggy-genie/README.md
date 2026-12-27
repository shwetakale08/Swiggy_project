# Twiggy + Genie
Food ordering for any MCP client, and Genie, a web agent on the same tools.

Live: <url> · MCP: <url>/mcp

## Run
1. Put `restaurants.json`, `dishes.json` and `intents.json` in `data/`.
2. `npm install`, then copy `.env.example` to `.env` and set the LLM values.
3. `npm test`, then `npm run dev`, and open http://localhost:3000

## Get a test token
```bash
curl -X POST <url>/api/eval/token -H "Content-Type: application/json" \
  -d '{"diet":"veg","allergens":["peanut"],"city":"Bengaluru","budget":500}'
```
Or log in and click "MCP token".

## Connect a client
Cursor, in `mcp.json`:
```json
{"mcpServers":{"twiggy":{"url":"<url>/mcp","headers":{"Authorization":"Bearer <token>"}}}}
```
MCP Inspector: `npx @modelcontextprotocol/inspector`, choose Streamable HTTP, enter the URL and bearer token.

## Evals
`npm run eval` writes `evals/results.md`. Paste the real results here.

## Known limits
- Totals are dish prices only: no taxes or delivery fee.
- Allergen checks depend on dataset tags plus name hints.
- Live order events assume one server instance.
