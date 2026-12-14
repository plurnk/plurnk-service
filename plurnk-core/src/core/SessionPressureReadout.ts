// {§child-orientation} Pure model-facing turn-ceiling pressure projection for `## Session`,
// isomorphic to BudgetReadout ({§tokenomics}) and StorageReadout ({§storage-quota}):
// omitted completely when uncapped or below pressure for zero token/cache cost, and
// emitting strictly factual `{ used, max }` integer counters once pressured.

interface SessionPressureMeter {
    readonly used: number;
    readonly max: number;
}

interface SessionPressureProjection {
    readonly turns?: SessionPressureMeter;
}

const isDiscreteCounterPressured = (used: number, max: number, pressure: number): boolean =>
    used >= max * pressure || max - used <= 1;

export default class SessionPressureReadout {
    static project({
        pressure,
        turns,
    }: {
        readonly pressure: number;
        readonly turns?: { readonly used: number; readonly max: number } | null;
    }): SessionPressureProjection {
        const projectedTurns: SessionPressureMeter | undefined =
            turns !== null && turns !== undefined && turns.max > 0 && isDiscreteCounterPressured(turns.used, turns.max, pressure)
                ? { used: turns.used, max: turns.max }
                : undefined;

        return projectedTurns === undefined ? {} : { turns: projectedTurns };
    }
}
