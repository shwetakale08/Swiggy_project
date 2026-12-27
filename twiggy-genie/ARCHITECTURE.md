# Architecture
Browser -> Genie -> in-memory MCP client -> MCP tools
Claude, Cursor, Inspector -> POST /mcp -> MCP tools
MCP tools and REST /api -> service.ts -> guard.ts -> Postgres

## Decisions
- **The confirmation id lives in code.** A prompt is a request; a database row is a rule. The id is random, single use, valid for 10 minutes, and tied to one user and one cart hash.
- **Two confirmations** when the total is above ₹2,000 or the user's budget. The first place_order call returns a new id instead of an order.
- **Genie has an extra gate.** place_order runs only if the preview came from an earlier turn and the user's own message is a plain yes. External MCP clients own their approval screen, so there the server enforces the id, not the human click.
- **Injection defence is omission.** Descriptions never enter tool output, so there is nothing to obey. Names are cleaned and length-limited.
- **Diet and allergens are checked** on search, add, preview and place. Limits stated in chat can only tighten a cart.
- **Ask or act.** Genie acts if any useful constraint exists, and asks one question only if the answer would change the order.
- **ETA** = slowest dish's prep + distance x 1.3 at 20 km/h. Without coordinates, the user is placed at the city's restaurant centroid.
