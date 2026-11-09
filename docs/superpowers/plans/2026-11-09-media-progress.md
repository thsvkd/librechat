# SDD ledger — plan: docs/superpowers/plans/2026-11-09-media.md
Ruling: User progressively added UI requirements while CPU work was active; preserve CPU goal and include all new requirements, no repeated approval gate. Independent voice task delegated under subagent-driven-development; coordinator owns H2O/System1/integration.
Source: Mac mini canonical LibreChat main6014cd3. Isolated clone imported via git bundle plus original shallow boundary and fsck clean because SSH startup keychain prompt consumes interactive protocol stdin. Plain ssh -n file transport works. No credentials copied.
Deployment: cm5-1 librechat:local-20261109c, homelab-deploy rev235dfa1e29de. Canonical deployment config on Mac mini; no edits yet.
Pre-flight: Voice task owns shared config voice blocks, routes/sidebar/startup and voice-specific files. Coordinator owns System1-specific files and H2O repos. English locale merges coordinated, no simultaneous whole-file rewrites.

## Task 2: voice fix round 1/5

Fix base: `9bdc0a7fa3103b847d0452ff3d917a8de7571581`.
Implementation commit: `2971a02cfb8a660a1a1090815a14bb0de4dd8f14`.

Important findings addressed by the implementation; scoped re-review pending:
1. The DNS preflight and global fetch resolved the upstream independently, allowing DNS rebinding to transmit the key and content to a private address. Removed asynchronous preflight resolution. The synchronous hostname/literal policy remains, and a per-request Undici dispatcher uses `createSSRFSafeUndiciConnect` to validate the actual connection's resolved addresses with the configured host/IP and port exemptions. Redirect refusal remains. The dispatcher is destroyed on success, provider failure, timeout and client cancellation.
2. Global JSON parsing consumed incomplete TTS bodies before the voice deadline began, and stalled preflight DNS delayed timeout responses. The exported TypeScript `excludeVoiceBodyParser` wrapper defers both global parsers on `/api/voice` in both server entrypoints; the authenticated voice router now owns the existing 3 MiB JSON parser under its configured deadline. JSON and multipart ingestion share abort/cleanup handling. DNS now runs inside the guarded fetch and observes request cancellation through its signal. Limits and timeout defaults are unchanged.

Covering tests: `packages/api/src/voice/handlers.spec.ts`, plus existing helper regressions in `packages/api/src/auth/agent.spec.ts`.

Red evidence: before the fix, the four added tests failed for incomplete JSON exceeding its deadline, a rebound hostname returning HTTP 200 from the private fixture, stalled resolution exceeding its response timeout, and the missing per-request dispatcher. Existing 12 voice tests passed. The final voice suite also checks configured-port hostname exemptions, dispatcher destruction after browser disconnect, and destruction after a stalled-DNS timeout. Incomplete JSON and stalled DNS each return the safe `timeout` code at approximately 1,005 ms with a 1,000 ms test configuration, without contacting the upstream.

Verification commands and outputs:
- From `packages/api`: `npx jest --runInBand --coverage=false src/voice/handlers.spec.ts src/auth/agent.spec.ts` — PASS, 2 suites / 53 tests (17 voice, 36 existing SSRF helper tests).
- From `packages/api`: `NODE_OPTIONS=--max-old-space-size=12288 npx tsc --noEmit` — PASS, exit 0, no diagnostics. An initial test-only typing retry corrected Bun's static fetch property requirement by defining the callable injected transport contract and explicit cleanup callback types.
- From the root: `npm run build:api` — PASS, exit 0, including declaration emission and OpenAPI copy. The first attempt exposed TS9013 in the pending SystemOne capability helper; the coordinator added its explicit return annotation before the successful retry. The voice implementer did not edit SystemOne files.
- From the root: `npx eslint packages/api/src/voice api/server/index.js api/server/experimental.js` — PASS, exit 0, no diagnostics.
- From the root: `npm run sort-imports:check -- packages/api/src/voice/handlers.ts packages/api/src/voice/handlers.spec.ts packages/api/src/voice/body.ts packages/api/src/voice/index.ts` — PASS, all 4 files already sorted.
- From the root: `npx prettier --check packages/api/src/voice api/server/index.js api/server/experimental.js` — PASS, all matched files formatted.
- From the root: `git diff --check` — PASS, no diagnostics.

The coordinator was notified that the rebuilt API artifacts are available for Lighthouse/integration. No deployment or unrelated SystemOne changes were performed by the voice implementer.

Task 2: minor (deferred): WAV validation currently checks the RIFF/WAVE signature and minimum header length, rather than validating complete WAV chunk structure. Reserved for final whole-branch review triage; excluded from this Important fix round.
Task 2: fix round 1/5 (2 implementation findings addressed, 0 implementation findings open; scoped re-review pending — connection-time SSRF protection and full voice ingestion/connection deadline; commits `9bdc0a7`..`2971a02`).
