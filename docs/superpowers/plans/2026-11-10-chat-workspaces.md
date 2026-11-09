# Chat workspaces and language consistency

Goal: keep finished chats in recent activity order, make the existing language preference reliable, and polish System 1 and Voice to fit LibreChat.

The requested direction is the existing LibreChat theme. Both tool screens already use semantic colors, so apply polish rather than a new visual identity. Product: focused judgment and speech workspaces. Character: calm, precise, approachable. World: the conversation workspace. Moments: probabilities and transcript/audio output. Signature: consistent compact headings, labeled controls and result hierarchy.

- [x] Keep finished chats in dated ordering; retain unread indicators, active jobs, pinned/project/search behavior and explicit sort settings. Regression-test status transitions.
- [x] Repair existing persisted language selection and browser-auto behavior; retain the existing supported locales. Fill Korean translation gaps so the main application no longer falls back to English. Preserve interpolation and plural semantics.
- [x] Reuse shared field appearance for native selects, Input for upload controls, and Radio for question type. Align headers/content width/card padding, mobile option fields and output feedback. Preserve actual feature behavior, cancellation and retries.
- [x] Run focused client tests, scoped import/format/lint checks, client TypeScript and required Lighthouse. Review the resulting UI in desktop/mobile, light/dark/reference theme and reduced motion where the local environment permits.

Unslop audit: inconsistent page headers, uneven form/result widths, mismatched card padding/radii and native controls; Voice cards stretch unnecessarily. No gradients/glows/new decorative visuals needed. Unslop method by Damir Sokolovsky (@heydamir), CC BY 4.0.

Verification and delivery notes:

- Existing 41 interface locales remain available through Settings → General → Language, including browser automatic detection. Korean now covers all 3,928 current English keys; interpolation values match for every key. Language names, product names and user content retain their intended spelling.
- Finished chats stay in recent activity date order. Running chats keep their existing active-work section; pinned conversations, projects, filters and explicit sorts retain their behavior.
- The tools share a compact workspace header and content width, semantic theme surfaces, control styling and action hierarchy. Mobile options stack, probability bars span the available width, upload buttons use the app language, and output completion is announced. Shared Radio respects reduced motion.
- Client focused Jest: 16 suites, 219 tests passed. Shared Radio: 12 tests passed. Both changed workspaces (`client`, `packages/client`) passed `npx tsc --noEmit`.
- Data provider, shared client/chat and production frontend builds passed. Local workspace dependencies were linked from the existing installation; the final production build resolved this worktree's workspace packages.
- Browser verification used the real production frontend and isolated test authentication with fixture startup/model/transcription responses: three cases passed (1440px light, 390px dark with reduced motion, 320px high contrast with reduced motion), covering judgment submission, transcription output, Korean document language and no horizontal overflow. Provider services themselves were not changed or tested by this smoke pass.
- Changed-file static gates and unused-English-translation checks were run. `origin/dev` is absent from this fork, so the documented comparison command could not run; explicit changed-file paths were supplied instead.
- Lighthouse was run with a local Chromium path after resolving missing local dependency links. Its three reports redirected to login, and the harness correctly failed the expected-conversation assertion. These measurements do not establish conversation LCP; the performance gate remains unverified.
- Independent code review found no remaining Important/Critical findings. The reported automatic-mode region fallback was fixed and regression-tested. Additional review findings about output announcements, reduced motion and malformed saved language values were also fixed.
- The implementation is based on deployment commit `227714b870878232a113f9d4b2bcac9aa461d633`. The private GitHub repository had only a divergent `main`, so PR publication establishes `dev` at that deployment baseline to keep the review limited to this change. Production deployment and production data changes are outside this PR.
