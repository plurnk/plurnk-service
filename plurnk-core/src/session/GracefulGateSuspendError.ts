// {§session-causal-admission} {§proposal} {§question-tool}
// Internal lifecycle signal raised during graceful daemon shutdown or idle hibernation to detach
// process-local human gate waiters (`review` Proposal and `question` ClientInteraction) without
// failing or cancelling their durable SQLite rows, parking the owning loop at `202` for rehydration.
export default class GracefulGateSuspendError extends Error {
    constructor(message = "Gate waiter detached for graceful daemon shutdown.") {
        super(message);
        this.name = "GracefulGateSuspendError";
    }
}
