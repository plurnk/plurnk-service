---
"@plurnk/plurnk-models": minor
"@plurnk/plurnk-providers": minor
"@plurnk/plurnk-service": minor
---

Add native `google-vertex` Gemini catalog and streaming transport support,
normalize wire-reported `usage.cost`, `usage.estimated_cost`, and BYOK charges
on `openai-compatible` and `llama-server` gateways, and preserve additive cache
hits and omitted-zero cache/reasoning token details across Anthropic Messages,
Bedrock Converse, OpenAI Responses, Google/Vertex, and `llama-server` (#1654).
