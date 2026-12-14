# LLM provider response fixtures

Test data for `contract/LLM-USAGE-SPEC.md`. Each file is one provider response
body as it appears on the wire (`.json` for a non-streamed body, `.sse` for a
server-sent-events stream, `gemini-stream-array.json` for Gemini's JSON-array
streaming). `expected.json` lists the disjoint token counts, model, provider and
response id each one must produce.

These are **constructed from the providers' documented formats** (read on
2026-12-11; see the spec's "Provider references"), not captured from live
traffic: no real provider was called and no real key was used. Text is
placeholder. Copies of these files in the gateway plugins must stay identical.
