---
'@marinoscar/hexactra-voice-agent': patch
---

New package: the Hexactra voice toolset (E64.5, #1508). `phone_call` (commit-class: intent-recorded, an `unknown` outcome is never redialled), the "The phone" family, the `phone_number` gate (only numbers the owner gave; United States only; no 911, 988, N11, 1-900 or 1-976; a task's allowed numbers bind), the zod `CallBrief`, `CallResult`, the `VoicePort` a host binds, `extractGivenNumbers`, and fakes under `./testing`. Off unless the host binds the port and switches the phone on.
