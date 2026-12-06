# Platform seam request (draft): a provider-neutral "decision" call in the AI service

**Status:** draft, to be filed in EnterpriseAppBase with its Seam Request form (`.github/ISSUE_TEMPLATE/seam_request.yml`) by the E62 coordinator, then linked from #1400 (E62.5) and #1395 (epic E62). Until a platform release adds the seam, the console calls the backend itself (below, "The workaround until then").

Related: the decision record [decisions/decision-model.md](decisions/decision-model.md) ("Platform rule"), the threat model [security-decision-model.md](security-decision-model.md), the white paper §7.4 ([`docs/whitepapers/system-one-decision-models.md`](../../docs/whitepapers/system-one-decision-models.md)), and the adapter `apps/api/src/decision-model/openai-decisions.adapter.ts`.

## The form, field by field

**Title:** `[Seam]: a provider-neutral decision call (typed questions, calibrated probabilities) in the AI service`

**App:** Other (Hexactra Console)

**Package:** platform-api (and platform-ai-providers for the OpenAI implementation; platform-contract for the schemas)

**Slice or module:** ai (runtime: `AiService`; providers: the built-in OpenAI adapter; core: the operation registry)

**Need:**

> Hexactra's agent asks a fast **decision model** routine questions inside one agent round: "which of these marks is the next click?", "did the last click land?", "what kind of page is this?". A decision model answers typed questions in one pass, without generating text: a choice among options, a score on ordered levels, or yes/no, each with a calibrated probability. It answers in about 150 ms against 2–5 s for a generating round.
>
> The first backend is **OpenAI Decisions** (`POST /v1/decisions`, model `gpt-6-luna`), already available on the deployment's OpenAI account. Its request is `{ model, input, questions: [{ type: 'choice' | 'predicate' | 'score', name, instructions, choices?: [{ value, description }], levels?: [{ label }] }] }`, and its reply `{ model, answers: [{ type, name, choice?, probability?, probabilities?, score?, confidence? }], usage: { input_tokens, ... } }`. A second family of backends speaks the "Jev" format (`POST /v1/systemone`: `state`, a `questions` map of `noul` / `choice` with `criteria` / `score`): Cloudflare Clef-Flash on Workers AI, TypeSafe Jev, a self-hosted open model. The mapping between the two is mechanical (predicate ↔ noul, `choices` ↔ `criteria`, `input` ↔ `state`).
>
> The app needs to make that call **through the AI service**, like every other model call: the organisation's (or the deployment's) key resolved by the service's own rule, the kill switch, provider and model enablement, limits, one usage row with the feature and the tokens, one span, and the guarantee that the key never appears in an output or an error. Today it cannot, so it calls `api.openai.com` itself with its own outbound HTTP client and reads the key with `AiKeyResolver.resolveForSystem` (exported, but marked `@internal`).

**Rungs tried:**

- [x] 1 Options (`forRoot()`)
- [x] 2 Registries
- [x] 3 Injection tokens
- [ ] 4 Events and hooks
- [x] 5 Composition

**Why the existing rungs fail:**

> 1. **Options.** `AiModule.forRoot()` configures pricing, limits and providers' settings; nothing in it adds a kind of call to a built-in provider.
> 2. **Registries.** PP-14.17 (#935) is very close: `registerAiCapability` + `registerAiOperation` + `AiService.forUser(...).run(operationId, input)` run an app's operation through the full gate pipeline. But an operation is served only by an `AiProviderAdapter.operations` entry, and the app cannot add an entry to the **built-in OpenAI adapter** without editing it. The other registry path, `registerAiProvider` with a decision-only adapter, works mechanically but makes a second "provider" for the same account: the administrator would enter the organisation's OpenAI key a second time under it, enable it, and see its models listed twice; and the adapter must stub `listModels`, `verifyKey` and `classifyModel` for a provider that is really OpenAI. That is configuration friction the owner rejects ("simple by default"), and it splits one account's usage across two providers.
> 3. **Injection tokens.** `AI_PRICING`, `AI_TARGET_RESOLVER` and the other tokens shape existing calls; none adds a call.
> 5. **Composition.** The app can compose `AiKeyResolver.resolveForSystem` with its own HTTP client (what it does today), but `AiKeyResolver` is `@internal`, and the call then misses the kill switch, the limits, the platform's usage row and span, and the platform's key-egress guarantees (the app re-implements them and tests them itself).

**Proposed seam:**

```typescript
// platform-contract/ai: the provider-neutral shapes (Jev-like; OpenAI's are mapped by the OpenAI adapter).
export type AiDecisionQuestion =
  | { name: string; kind: 'choice'; instructions: string; options: { value: string; description: string }[] }
  | { name: string; kind: 'score'; instructions: string; levels: string[] }       // ordered, lowest first
  | { name: string; kind: 'yesno'; instructions: string };

export interface AiDecisionRequest {
  provider?: string;              // 'openai' first; a Jev-format provider later
  model: string;                  // e.g. 'gpt-6-luna'
  state: string;                  // the input the questions are about (OpenAI: `input`)
  questions: AiDecisionQuestion[];// at most the provider's limit (OpenAI: 400)
}

export interface AiDecisionAnswer {
  name: string;
  value: string;                  // an offered option value, a level, or 'yes' / 'no'
  p: number;                      // the probability of `value`, in [0, 1]
  dist: Record<string, number>;   // the distribution over the offered values
  confidence?: number;
}

export interface AiDecisionResponse {
  answers: AiDecisionAnswer[];    // only offered values; an unreadable answer is left out
  model: string;                  // the model (and version, when the provider names one) that answered
  usage: AiUsage;                 // input tokens (output is free for OpenAI Decisions)
}

// platform-api/ai: a capability port beside responses, embeddings, ...
export interface AiDecisionsPort {
  decide(ctx: AiCallContext, req: AiDecisionRequest, opts: { signal?: AbortSignal }): Promise<AiDecisionResponse>;
}
// AiProviderAdapter gains `readonly decisions?: AiDecisionsPort` (presence is the declaration), the capability 'decisions',
// the usage operation 'decisions', and the OpenAI adapter implements it against POST /v1/decisions.

// AiService:
interface AiClient {
  decide(req: AiDecisionRequest, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<AiDecisionResponse>;
}
```

Example call (a run's round, server-side, no acting person: the organisation's key, else the deployment's):

```typescript
const out = await this.ai
  .forSystem({ orgId, feature: 'decision_model' })
  .decide({ provider: 'openai', model: 'gpt-6-luna', state, questions }, { signal, timeoutMs: 2_000 });
```

A smaller alternative that also fits rung 2: let an app contribute an operation to a **built-in** provider, keyed by the provider's id, so the existing `run()` serves it with that provider's key, base URL, gates and usage:

```typescript
registerAiProviderOperation('openai', 'decisions', async (ctx: AiCallContext, input: AiDecisionRequest, opts) => { /* POST /v1/decisions */ });
const out = await this.ai.forSystem({ orgId, feature: 'decision_model' }).run<AiDecisionResponse>('decisions', input, { signal });
```

What either form must keep, from the app's tests: an error is a closed `AiError` code with no provider text (a timeout, a 429 and a 5xx distinguishable); the key is in no output, error, log or span; the caller's `signal` aborts the provider call; the reply's model version is returned (the app pins thresholds per version); one usage row per call, with the feature and the input tokens.

**Proposed rung:** 2 Registry (a capability port on `AiProviderAdapter`, registered like the others; or `registerAiProviderOperation`)

**Urgency:** The app can wait for a platform release. The app's own adapter covers the gap behind the same port (below); it is replaced, not extended, once the seam ships.

**Eject ticket:** none (no platform code is edited, patched or copied). Tracking: #1400 (E62.5), epic #1395.

**Before you submit:**

- [x] I checked the package README's extension-point catalog (`registerAiOperation`, `AiProviderAdapter.operations`, `registerAiProvider`, `AiService.forSystem`)
- [x] This is not a bug report

## The workaround until then

`apps/api/src/decision-model/openai-decisions.adapter.ts` calls `POST https://api.openai.com/v1/decisions` through the console's `OutboundHttp` (address checked and pinned, no redirect, a byte cap), the way web search calls its providers. It reads the organisation's OpenAI key (or the deployment's) at the moment of each call with `AiKeyResolver.resolveForSystem('openai', { orgId })`, the AI service's own rule, so the administrator sets no second key. It keeps what the seam would give: a 2 s deadline merged with the caller's signal, closed codes (`timeout`, `rate_limited`, `unavailable`, `bad_response`, `refused`, `no_key`, `auth`) with no provider text, the pinned model version logged on every call, one span per call, and usage counted in its own tables (`dm_usage_daily`, `dm_run_usage`: calls, failures, input tokens and an estimated cost). A planted key is proven absent from every log line, error, span attribute, usage row and returned value (`test/decision-model-openai-decisions.spec.ts`).

When the seam ships, the adapter's body becomes one `forSystem(...).decide(...)` call; the `DecisionPort` the harness sees does not change.
