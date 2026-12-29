# Models and generation

## Summary

Configure model aliases, fallback and multimodal route chains, credentials, reasoning effort, context/output budgets, and caching.

| Aspect | Contract |
| --- | --- |
| Route & chain | A route is `provider/model` or a comma-separated fallback chain (`providerA/textModel,providerB/multimodalModel`); `PLURNK_MODEL_<alias>` binds a route chain and its per-alias tuning knobs. |
| Multimodal routing | When a packet carries native `image`, `pdf`, or `audio` attachments, the runner selects the first route in the chain whose declared or probed `inputModalities` (`PLURNK_PROVIDERS_PROVIDER_<ID>_INPUT_MODALITIES`) cover every required modality (`422 modality-unsupported` if none cover all modalities). |
| Session selection | Explicit model and effort selections persist on the session; a loop snapshots the resolved route; child sessions inherit the parent's spawn model (`PLURNK_MODEL_CHILD`) or the parent's own model. |
| Effort & output budget | Effort levels come from the selected route (unsupported levels fail `409 effort-unsupported`). Output budget (`PLURNK_PROVIDERS_OUTPUT_BUDGET`) accepts tokens or a context percentage; reasoning budget, when set, must be smaller than total output. |
| Context & output limits | Derived from the endpoint or catalog; operator caps (`PLURNK_PROVIDERS_CONTEXT_WINDOW`, `PLURNK_PROVIDERS_MAX_OUTPUT_TOKENS`) tighten known limits or declare them on uncataloged routes. |
| Cost & recovery | Cost uses settled provider charges when reported, else catalog rates. Transient failures fail over across healthy candidates in a route chain or retry within the recovery window before parking for a prompt or wake. |
