# FireCourt: build log

## The model
FireCourt runs on **Claude** (Anthropic), through the Messages API, with two models:

| Role | Model |
|---|---|
| Clerk (case file), Prosecutor, Defense, Judge, Decision Owner | **Claude Sonnet 5.5** (`claude-sonnet-5-5`) |
| The ten jurors | **Claude Haiku 5.5** (`claude-haiku-5-5`) |

## Where the user sees it
- **Every page:** a "Powered by Claude" line at the bottom names both models and what each one does.
- **The jury page ("The jury"):** the subtitle says each juror is Claude Haiku 5.5 and the Judge and lawyers are Claude Sonnet 5.5.
- **Without an API key** the app runs a recorded demo trial instead, and the verdict says "DEMO MODE".

## Stack
Node.js (no dependencies), plain HTML/CSS/JS, streamed results, Docker, Render (hosting), GitHub.

## How it was built
1. Plan and questions: a debate app where AI agents argue a decision and nobody is a yes-man.
2. Server: Clerk case file, Prosecutor vs Defense (6 messages), 10 independent jurors, Judge, Decision Owner on escalation.
3. Decision theory: programmed vs nonprogrammed, certainty/risk/uncertainty, decision matrix and expected value with flip points, groupthink check, escalation of commitment.
4. Evidence loop: assumption ledger, plausible ranges, and a Bayes' rule "add a fact and re-judge".
5. Team features: Quiet Cofounder private input, and a team vote on next actions.
6. Design: animated courtroom, judge with gavel, character art, FireCourt logo.
7. Deploy: Dockerfile, `render.yaml`, `/healthz`, rate limits, daily spend cap.

## Problems found and fixed
- Model replies were cut off by tight token limits, causing empty arguments and failed jurors. Fixed with bigger limits and retries.
- A silent fallback showed the same generic numbers for every case. Fixed: the Clerk retries, then shows a clear error.
- Jurors now run in two waves to avoid rate limits.

## Safety and cost
No keys in the repo (keys live in the host's environment). Per-visitor rate limits, a concurrent-trial cap and a daily spend cap. Crisis wording is caught before any model call.
