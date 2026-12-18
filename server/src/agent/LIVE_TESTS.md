# Live LLM tests

Tests with the `.live.test.ts` suffix make real Anthropic API calls to
verify that prompt + tool composition changes actually produce the
intended behavior. They're a permanent part of the test suite.

## Why

Unit tests on `promptLayers.ts` verify the text we send. Live tests verify
the text actually changes what the model DOES. The two are complementary:
unit tests are fast and deterministic; live tests catch the gap between
"the prompt says X" and "the model behaves like X."

A prompt change can pass every unit test and still not change live
behavior — e.g. the model silently dropping `options` from `ask_user`, or
silently skipping `modify_workflow` calls for recurring tasks. Such failures
are invisible without driving real Claude.

## How to run

```bash
# All non-live tests (no API key needed):
pnpm test

# Live tests only — requires ANTHROPIC_API_KEY:
ANTHROPIC_API_KEY=sk-ant-... pnpm test:live

# Everything (gates live tests on key availability — skips silently if absent):
pnpm test:all
```

Export the key in the shell that runs them:

```bash
export ANTHROPIC_API_KEY=…   # your own key
pnpm test:live
```

## Cost

Each live test makes 1–2 Claude calls via `claude-haiku-4-5` with ≤2000
max tokens. A full live suite run costs roughly **$0.05–$0.15** depending
on conversation length. The Haiku model is chosen deliberately: we're
testing whether the prompt is "sticky" enough that even the cheapest
model honors it. If Sonnet/Opus passes but Haiku fails, the prompt is
under-specified.

## Design principles

1. **Assert on structure, not text.** "First tool call is X", "options
   array length ≥ 2", "ops includes add_node trigger". Never assert on
   exact question wording or text-response content — the model rephrases
   between runs.

2. **One concern per test.** "default for reversible" is one test.
   "ask for irreversible" is another. Don't bundle.

3. **Use the production tool schema** via `productionToolSubset()`. The
   point is to test how the production agent behaves, not a stripped-down
   local schema that passes trivially.

4. **Log full input/output** via `logLive()`. Failures should be
   debuggable from CI output — no second run needed.

5. **Gate on `ANTHROPIC_API_KEY`** via the shared `maybe` pattern. Tests
   skip silently without the key so unit-test runs stay fast.

## Adding a new live test

1. Create `<feature>.live.test.ts` in `server/src/agent/`.
2. Import the shared helpers: `callLive`, `logLive`, `productionToolSubset`,
   `HAS_ANTHROPIC_KEY`, `LIVE_TEST_TIMEOUT_MS`.
3. Define `const maybe = HAS_ANTHROPIC_KEY ? it : it.skip;`.
4. Compose the system prompt the way `AgentRun.start()` would — use the
   `default*Policy()` functions from `promptLayers.ts`.
5. Write ONE assertion per test, structure-only, with a clear failure
   message via `logLive()`.

## Current coverage

| File | Behavior |
|---|---|
| `promptLayers.live.test.ts` | smoke — prompt + tools compose into a working tool call |
| `clarificationPolicy.live.test.ts` | ask vs default across 3 scenarios |
| `groundingPolicy.live.test.ts` | no fabrication without fetch tools |
| `graphEvolutionPolicy.live.test.ts` | modify_workflow for recurring/multi-phase tasks |
| `multiTurnGraphEvolution.live.test.ts` | end-to-end options round-trip + graph evolution |

## When tests fail

Live test failures fall into three categories:

1. **Real regression** — the prompt change actually broke model behavior.
   Fix the prompt.
2. **Model variance** — Haiku produces a slightly different but still
   valid response. If the assertion is on text patterns, loosen it to
   structure. If it's on structure and there's a genuine alternative
   path the agent should be allowed to take, broaden the assertion to
   accept the alternative (with a comment explaining why).
3. **Anthropic outage / rate limit** — re-run. If persistent, check
   `https://status.anthropic.com` before debugging.

Never blanket `it.skip` a failing live test to make CI green. Either
fix the prompt or fix the assertion with a justification in the diff.
