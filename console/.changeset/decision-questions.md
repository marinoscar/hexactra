---
'@marinoscar/hexactra-browser-agent': patch
'@marinoscar/hexactra-kgraph': patch
---

The decision model's question templates (E62.4, #1399): `@marinoscar/hexactra-browser-agent/decision` with `buildDecisionState`, `d1NextMarkQuestion` (routine marks only), `fitsQuestion`, `d2LandedQuestion`, `d3PageTypeQuestion`, `DECISION_QUESTION_IDS` and `DECISION_QUESTION_KINDS`, `parseDecisionMarks` and `routineMark`; `riskyWordCategory` in `./policy`. The Knowledge Graph exports the sign-in routine's `NEVER_CLICK_WORDS` from `./sign-in`. Nothing in the loop calls them yet: no behaviour change.
