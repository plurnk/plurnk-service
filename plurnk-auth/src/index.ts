export {
    default as Module,
    WorkloadIdentityModule,
    type AuthPort,
    type AuthSetupSeam,
    type ModuleOptions,
    type TrustedWagIssuer,
} from "./Module.ts";
export { default as OidcVerifier, isForbiddenBearerJwtTyp, type OidcVerifierOptions } from "./OidcVerifier.ts";
export { default as WagIdentity } from "./WagIdentity.ts";
export { default as WagTokenExchange, type WagTokenExchangeOutcome } from "./WagTokenExchange.ts";
export { default } from "./Module.ts";
