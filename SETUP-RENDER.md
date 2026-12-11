# Wealth AI agent on Render

Copy of `wealth-ai-agent` for Render. The Vercel project `ai-agent` is untouched and stays live.

## Run
- Build: `npm install`. Start: `npm start` (`node server.js`). Node 20 or later.
- Serves `POST /api/agent` only. Reads `PORT` (Render sets it) and `HOST` (set `0.0.0.0` on Render; default is 127.0.0.1).
- No request time limit (`requestTimeout = 0`), so a 13-14 minute debate step is not cut off.

## Environment variables (values are never in this repo)
| Name | Needed | Where the value comes from |
|---|---|---|
| `WEALTH_AGENT_KEY` | yes | same value as the Vercel `ai-agent` project; copy in `~/.wealth-relay/agent-key.txt` |
| `WEALTH_DB_URL` | yes | the Aiven connection string the agent uses today |
| `AI_GATEWAY_API_KEY` | yes on Render | new key from the Vercel AI Gateway; Vercel's OIDC token does not exist off Vercel |
| `WEALTH_BSS_URL` | optional | pull mode only, currently unused |
| `AI_MODELS` | optional | comma list of gateway model ids; default is the free nemotron model |
| `STOCK_ADVISOR_ALWAYS_DEBATE` | optional | leave unset |
| `HOST` | yes | `0.0.0.0` |

## Before it can work
1. Aiven only accepts listed IP addresses: add the service's outbound IPs (Render dashboard > service > Connect > Outbound).
2. Render builds from GitHub: this folder needs its own repo (agent repo has no remote today).
3. To switch the BSS over, change the `ai-agent` row in BSS Connections to the Render URL. Keep Vercel until a debate has run end to end on Render.

## Test locally
`npm test` (Node built-in runner, no network needed).
