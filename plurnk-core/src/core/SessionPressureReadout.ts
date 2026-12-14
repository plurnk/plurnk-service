// {§child-orientation} Pure model-facing pressure projection for `## Session`,
// isomorphic to BudgetReadout ({§tokenomics}) and StorageReadout ({§storage-quota}):
// omitted completely when uncapped or below pressure for zero token/cache cost, and
// emitting strictly factual `{ used, max }` integer counters once pressured.

interface SessionPressureMeter {
    readonly used: number;
    readonly max: number;
}

interface SessionPressureProjection {
    readonly turns?: SessionPressureMeter;
    readonly activeSeconds?: SessionPressureMeter;
    readonly activeSessions?: SessionPressureMeter;
}

const isDiscreteCounterPressured = (used: number, max: number, pressure: number): boolean =>
    used >= max * pressure || max - used <= 1;

export default class SessionPressureReadout {
    static project({
        pressure,
        turns,
        execution,
        activeSessions,
    }: {
        readonly pressure: number;
        readonly turns?: { readonly used: number; readonly max: number } | null;
        readonly execution?: { readonly elapsedMs: number; readonly budgetMs: number } | null;
        readonly activeSessions?: { readonly used: number; readonly max: number } | null;
    }): SessionPressureProjection {
        const projectedTurns: SessionPressureMeter | undefined =
            turns !== null && turns !== undefined && turns.max > 0 && isDiscreteCounterPressured(turns.used, turns.max, pressure)
                ? { used: turns.used, max: turns.max }
                : undefined;

        const projectedActiveSeconds: SessionPressureMeter | undefined =
            execution !== null && execution !== undefined && execution.budgetMs > 0 && execution.elapsedMs >= execution.budgetMs * pressure
                ? {
                    used: Math.max(0, Math.floor(execution.elapsedMs / 1000)),
                    max: Math.max(1, Math.floor(execution.budgetMs / 1000)),
                }
                : undefined;

        const projectedActiveSessions: SessionPressureMeter | undefined =
            activeSessions !== null
            && activeSessions !== undefined
            && activeSessions.max > 0
            && isDiscreteCounterPressured(activeSessions.used, activeSessions.max, pressure)
                ? { used: activeSessions.used, max: activeSessions.max }
                : undefined;

        return {
            ...(projectedTurns === undefined ? {} : { turns: projectedTurns }),
            ...(projectedActiveSeconds === undefined ? {} : { activeSeconds: projectedActiveSeconds }),
            ...(projectedActiveSessions === undefined ? {} : { activeSessions: projectedActiveSessions }),
        };
    }
}
