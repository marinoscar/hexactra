---
'@marinoscar/hexactra-agent': patch
---

The decision port (E62.2, #1397): `DecisionPort` and its question types in `./ports`, the pure helpers `readAnswer`, `shuffleOptions`, `askTwiceShuffled`, `safeAsk` and `safeDecisionPort`, a deterministic `FakeDecisionPort` and `decisionPortConformance` in `./testing`, and an optional `decision` binding in `runHarnessHostConformance`. Nothing in the loop calls the port yet: no behaviour change.
