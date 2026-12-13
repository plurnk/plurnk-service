// {§auth-oauth} {§auth-wag} {§workload-identity} {§module-contract} — this package's daemon module entry ({§module-lifecycle}):
// the zero-mount workload identity signer and the optional OIDC / OAuth 2.1 / WAG HTTP module.
import Module, { type ModuleOptions, type WorkloadIdentityModule } from "./Module.ts";

export default (options?: ModuleOptions): readonly [WorkloadIdentityModule, Module] =>
    Module.createModules(options);
