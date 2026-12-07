# FireCourt

Put a decision on trial: a Clerk builds the case file, a Prosecutor and Defense argue, 10 independent jurors vote, a Judge rules. Zero dependencies, Node 18+.

## Built with
Node.js, plain HTML/CSS/JS, Docker and Render. The AI is **Claude**: Claude Sonnet 5.5 runs the Clerk, Prosecutor, Defense, Judge and Decision Owner, and Claude Haiku 5.5 plays the ten jurors. Both names are shown at the bottom of every page. See `BUILD_LOG.md` for the full build log.

## Run locally
```bash
node server.js                        # demo mode, no key needed
ANTHROPIC_API_KEY=sk-... node server.js   # live mode
```
Open http://localhost:3100.

## Put it online (Render, ~10 minutes)
1. Push this folder to a GitHub repo (private is fine).
2. Render dashboard > New > Blueprint > select the repo. It reads `render.yaml`.
3. When asked, paste `ANTHROPIC_API_KEY`. Leave it empty to publish demo mode only.
4. Open the `onrender.com` URL. Check `/healthz` shows `"mode":"live"`.
5. Domain: Render > Settings > Custom Domains, then add the DNS record your registrar shows.

Any Docker host works the same way (Fly.io, Railway, a VPS): build the `Dockerfile`, set the env vars from `.env.example`, point the health check at `/healthz`.

## Cost and abuse controls
- `DAILY_BUDGET_USD` (default 5): estimated spend per UTC day. When reached, the app silently falls back to demo mode and `/healthz` reports `budget-reached`. Also set a spend limit in the Anthropic console as the real backstop; this estimate over-counts on purpose.
- Per visitor: 6 live trials per hour, 120 POSTs per 10 minutes. At most 8 trials at once.
- Request bodies are capped at 30 KB; input is clipped; crisis phrases are caught before any model call.

## Know before you launch
- Team rooms and votes live in server memory for 24 hours. A restart or a free-tier sleep wipes them.
- There are no accounts. Past cases are stored in each visitor's own browser.
- Nothing is logged except errors. Idea text is sent to Anthropic in live mode, so mention that in a privacy note before sharing widely.
