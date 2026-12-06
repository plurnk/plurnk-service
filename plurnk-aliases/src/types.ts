import type { ModelRoute } from "@plurnk/plurnk-contracts";

// ProviderSpec is the daemon-private resolved construction identity. Its endpoint
// override and ordered fallback candidates never enter the client-visible ModelRoute wire projection.
export type ProviderSpec = ModelRoute & {
    readonly baseUrl?: string;
    readonly candidates?: readonly ProviderSpec[];
};
export type ProviderAlias = ProviderSpec & { readonly alias: string };
export type { ModelRoute } from "@plurnk/plurnk-contracts";
