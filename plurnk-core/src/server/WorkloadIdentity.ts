import type { WorkloadIdentityAuthority, WorkloadIdentityFace } from "@plurnk/plurnk-contracts";

// {§workload-identity} — the daemon's one authority over outbound cryptographic workload assertions
// (`typ: "oauth-wag+jwt"`) and public JWKS discovery.
export default class WorkloadIdentity implements WorkloadIdentityAuthority {
    #face: WorkloadIdentityFace | null = null;

    publish(face: WorkloadIdentityFace): void {
        if (this.#face !== null) {
            throw new Error("A workload identity face is already published on this daemon.");
        }
        this.#face = face;
    }

    face(): WorkloadIdentityFace | null {
        return this.#face;
    }
}
