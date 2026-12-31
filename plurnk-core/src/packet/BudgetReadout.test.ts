import test, { describe } from "node:test";
import assert from "node:assert/strict";
import BudgetReadout from "./BudgetReadout.ts";
import TokenCalibration from "./TokenCalibration.ts";
import { contentWeight } from "../sql/content-weight.ts";
import { contentHash } from "../sql/content-hash.ts";

describe("BudgetReadout", () => {
interface Gauge { tokens: number; budget?: number; percent?: number; largest?: Array<{ path: string; tokens: number }> }

const resolve = (
    budget: number | null,
    baseWeight: number,
    largest: ReadonlyArray<{ path: string; tokens: number }> = [],
): { content: string; usage: number; gauge: Gauge } => {
    const prefix = "x".repeat(baseWeight * 2);
    const measure = (content: string): number => contentWeight(prefix + content);
    const { gauge: content } = BudgetReadout.resolve(BudgetReadout.draft(budget), measure, largest);
    return { content, usage: measure(content), gauge: JSON.parse(content) as Gauge };
};

const share = (gauge: Gauge): number => Math.floor(gauge.tokens * 100 / gauge.budget!);

test("{§tokenomics} below pressure the gauge names its exact render-weight, its budget and its share", () => {
    const { content, usage, gauge } = resolve(100_000, 100);
    assert.equal(content.split("\n").length, 1, "one JSON line and nothing beneath it");
    assert.deepEqual(gauge, { tokens: usage, budget: 100_000, percent: share(gauge) });
    assert.deepEqual(Object.keys(gauge), ["tokens", "budget", "percent"], "the share sits after the totals");
});

test("{§tokenomics} the percent is the gauge's own final tokens over its budget, on every packet with a budget", () => {
    const items = [{ path: "log:///1/1/1/read", tokens: 110 }];
    for (const base of [0, 700, 801, 950, 1_100]) {
        const { usage, gauge } = resolve(1_000, base, items);
        assert.equal(gauge.tokens, usage);
        assert.equal(gauge.percent, share(gauge), `at ${base} of 1000 the share is the final figures' own`);
        assert.equal(Object.keys(gauge)[2], "percent", "after tokens and budget, before any inventory");
    }
    const over = resolve(1_000, 1_100, items);
    assert.ok(over.gauge.percent! > 100, "over budget the share says so, and nothing else does");
});

test("{§tokenomics} inventory appears strictly above pressure, after the share, never with a warning or mandate", () => {
    const items = [{ path: "log:///1/1/1/read", tokens: 110 }];
    for (const base of [0, 700, 950]) {
        const { content, usage, gauge } = resolve(1_000, base, items);
        assert.doesNotMatch(content, /WARNING|MUST/u, `at ${base} of 1000 the gauge carries no mandate`);
        assert.equal(gauge.tokens, usage);
        assert.deepEqual(gauge.largest, base > 800 ? items : undefined);
        assert.deepEqual(Object.keys(gauge), base > 800 ? ["tokens", "budget", "percent", "largest"] : ["tokens", "budget", "percent"]);
    }
    const over = resolve(9, 62);
    assert.ok(over.gauge.tokens > 9, "an over-budget packet reports its tokens honestly");
    assert.doesNotMatch(over.content, /WARNING|MUST/u);
});

test("{§tokenomics} the share converges when its own width moves the packet across a digit boundary", () => {
    // A base that lands the gauge within a token of 10% of its budget: the share's own digit count
    // (one or two) is part of the weight it describes, and the final figures agree with each other.
    for (const [budget, base] of [[1_000, 50], [1_000, 48], [100, 40], [250, 110]] as const) {
        const { usage, gauge } = resolve(budget, base);
        assert.equal(gauge.tokens, usage, `at ${base} under ${budget} the displayed total is the exact render-weight`);
        assert.equal(gauge.percent, share(gauge), `at ${base} under ${budget} the share is the final figures' own`);
    }
});

test("{§tokenomics} threshold eligibility excludes the inventory's own weight", () => {
    const items = [{ path: `log:///${"1".repeat(400)}/read`, tokens: 110 }];
    for (const [weight, expected] of [[799, undefined], [800, undefined], [801, items]] as const) {
        const measure = (content: string): number => weight + (content.includes('"largest"') ? 250 : 0);
        const content = BudgetReadout.resolve(BudgetReadout.draft(1_000), measure, items).gauge;
        const gauge = JSON.parse(content) as Gauge;
        assert.deepEqual(gauge.largest, expected, `a base packet of ${weight} determines eligibility`);
        assert.equal(gauge.tokens, measure(content), "final tokens include the inventory when present");
        assert.equal(gauge.percent, share(gauge), "and so does the share");
    }
});

test("{§tokenomics} the configured pressure threshold controls inventory eligibility", () => {
    const items = [{ path: "log:///1/1/1/read", tokens: 110 }];
    const prior = process.env.PLURNK_SERVICE_BUDGET_PRESSURE;
    try {
        process.env.PLURNK_SERVICE_BUDGET_PRESSURE = "60%";
        assert.deepEqual(resolve(1_000, 500, items).gauge.largest, undefined);
        assert.deepEqual(resolve(1_000, 700, items).gauge.largest, items);
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_BUDGET_PRESSURE; else process.env.PLURNK_SERVICE_BUDGET_PRESSURE = prior;
    }
});

test("{§tokenomics} PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS surfaces heavy log outliers on large budgets below pressure and disables at 0", () => {
    const outlier = { path: "log:///1/1/1/read", tokens: 35_000 };
    const small = { path: "log:///1/1/2/read", tokens: 500 };
    const prior = process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS;
    try {
        // Default 32768: on a 713,000-token budget at ~5% usage, a 35k row surfaces largest immediately.
        const withOutlier = resolve(713_000, 40_000, [small, outlier]);
        assert.ok(withOutlier.gauge.percent! < 10);
        assert.deepEqual(withOutlier.gauge.largest, [outlier, small]);
        assert.equal(withOutlier.gauge.tokens, withOutlier.usage, "displayed tokens include the outlier inventory");

        // Below 32768 and below pressure: largest stays omitted.
        assert.equal(resolve(713_000, 40_000, [{ path: "log:///1/1/1/read", tokens: 32_767 }]).gauge.largest, undefined);

        // 0 disables outlier surfacing while keeping pressure surfacing intact.
        process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS = "0";
        assert.equal(resolve(713_000, 40_000, [outlier, small]).gauge.largest, undefined);
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS;
        else process.env.PLURNK_SERVICE_BUDGET_OUTLIER_TOKENS = prior;
    }
});

test("{§tokenomics} BudgetReadout: decimal-width boundaries converge without off-by-one substitution", async (t) => {
    const cases = [
        { name: "two-digit total", budget: 100, baseWeight: 62 },
        { name: "total expands from two digits to three", budget: 200, baseWeight: 77 },
        { name: "small total under a wide budget", budget: 2_801, baseWeight: 0 },
        { name: "total overshoots a tiny budget", budget: 9, baseWeight: 62 },
        { name: "converted capacity cannot fit one curation unit", budget: 0, baseWeight: 62 },
    ] as const;
    for (const specimen of cases) {
        await t.test(specimen.name, () => {
            const { usage, gauge } = resolve(specimen.budget, specimen.baseWeight);
            assert.equal(gauge.tokens, usage, "the displayed total is the exact render-weight");
            assert.equal(gauge.budget, specimen.budget);
            if (specimen.budget > 0) assert.equal(gauge.percent, share(gauge), "the share follows the total it sits beside");
        });
    }
});

test("{§tokenomics} largest: ranked by tokens then path and bounded by PLURNK_SERVICE_BUDGET_LARGEST_ITEMS", () => {
    const items = [
        { path: "log:///1/1/6/read", tokens: 70 },
        { path: "log:///1/1/2/read", tokens: 110 },
        { path: "log:///1/1/5/read", tokens: 80 },
        { path: "log:///1/1/4/read", tokens: 90 },
        { path: "log:///1/1/3/read", tokens: 100 },
        { path: "log:///1/1/1/read", tokens: 110 },
    ];
    const { content, usage, gauge } = resolve(1_500, 1_250, items);
    assert.match(content, /^\{"tokens":\s*\d+,"budget":1500,"percent":\s*\d+,"largest":\[/u, "one JSON payload with the inventory folded in after the share");
    assert.deepEqual(gauge.largest, [
        { path: "log:///1/1/1/read", tokens: 110 },
        { path: "log:///1/1/2/read", tokens: 110 },
        { path: "log:///1/1/3/read", tokens: 100 },
        { path: "log:///1/1/4/read", tokens: 90 },
        { path: "log:///1/1/5/read", tokens: 80 },
    ], "rank by tokens, break ties by path, and bound the inventory at the shipped five");
    assert.equal(gauge.tokens, usage, "the displayed total includes the inventory");
    const prior = process.env.PLURNK_SERVICE_BUDGET_LARGEST_ITEMS;
    try {
        process.env.PLURNK_SERVICE_BUDGET_LARGEST_ITEMS = "2";
        assert.equal(resolve(1_500, 1_250, items).gauge.largest?.length, 2, "the operator names how many rows the gauge names");
        process.env.PLURNK_SERVICE_BUDGET_LARGEST_ITEMS = "0";
        assert.deepEqual(resolve(1_500, 1_250, items).gauge.largest, [], "zero names none above the threshold");
    } finally {
        if (prior === undefined) delete process.env.PLURNK_SERVICE_BUDGET_LARGEST_ITEMS; else process.env.PLURNK_SERVICE_BUDGET_LARGEST_ITEMS = prior;
    }
});

test("{§tokenomics} the complete configured inventory remains visible over budget", () => {
    const wide = { path: `log:///${"1".repeat(200)}/read`, tokens: 110 };
    const narrow = { path: "log:///1/1/2/read", tokens: 90 };
    const { usage, gauge } = resolve(1_000, 900, [narrow, wide]);
    assert.deepEqual(gauge.largest, [wide, narrow], "every ranked row is named, whatever it costs the gauge");
    assert.ok(usage > 1_000, "an over-budget packet reports its tokens honestly ({§tokenomics})");
    const zero = resolve(0, 0, [narrow]);
    assert.ok(zero.usage > 0, "the packet exceeds a known zero budget");
    assert.deepEqual(zero.gauge.largest, [narrow], "zero capacity is pressure, not an unknown budget");
    assert.equal(zero.gauge.percent, undefined, "a zero room has no share to state");
});

test("{§tokenomics} without a budget the gauge carries tokens alone", () => {
    const items = [{ path: "log:///1/1/1/read", tokens: 110 }, { path: "log:///1/1/2/read", tokens: 100 }];
    const { usage, gauge } = resolve(null, 100, items);
    assert.deepEqual(Object.keys(gauge), ["tokens"]);
    assert.equal(gauge.tokens, usage);
    assert.equal(gauge.largest, undefined);
    assert.equal(gauge.percent, undefined, "no room, no share");
});

test("{§operation-results} (#826) the readout carries curation state alone", () => {
    const drafted = BudgetReadout.draft(1000);
    assert.match(drafted, /"budget":1000,"percent":\{\{percent\}\}\}$/);
    assert.deepEqual(Object.keys(JSON.parse(BudgetReadout.resolve(drafted, (candidate) => candidate.length).gauge)), ["tokens", "budget", "percent"],
        "the readout's facts are exactly its curation state");
    assert.equal(BudgetReadout.draft(null), '{"tokens":{{tokens}}}');
    assert.equal(BudgetReadout.draft(0), '{"tokens":{{tokens}},"budget":0}');
});

test("{§tokenomics} a converted budget changes the room without changing cost units", () => {
    const prefix = "x".repeat(85 * 2);
    const measure = (content: string): number => contentWeight(prefix + content);
    const items = [{ path: "log:///1/2/3/read", tokens: 44 }];
    for (const budget of [100, 200]) {
        const rendered = BudgetReadout.resolve(BudgetReadout.draft(budget), measure, items).gauge;
        const usage = measure(rendered);
        assert.match(rendered, new RegExp(`"tokens":\\s*${usage},"budget":${budget},"percent":\\s*${Math.floor(usage * 100 / budget)}`, "u"), `the displayed figures retain the measured curation units; got: ${rendered}`);
        assert.doesNotMatch(rendered, /MUST/u);
    }
});
});

describe("TokenCalibration", () => {
test("{§tokenomics} without a sample conversion stays uncalibrated", () => {
    assert.equal(TokenCalibration.sample(undefined), undefined);
});

test("{§tokenomics} one sample retains the exact positive integer weight and reported token pair", () => {
    assert.deepEqual(TokenCalibration.sample({ weight: 400, reported: 260 }), { weight: 400, reported: 260 });
    assert.deepEqual(TokenCalibration.sample({ weight: 100, reported: 300 }), { weight: 100, reported: 300 });
});

test("{§tokenomics} a sample that is not a positive integer is refused", () => {
    assert.throws(() => TokenCalibration.sample({ weight: 100, reported: 0 }), /calibration sample reported must be a positive safe integer/u);
    assert.throws(() => TokenCalibration.sample({ weight: 1.5, reported: 1 }), /calibration sample weight must be a positive safe integer/u);
});

test("{§tokenomics} capacity and estimatedTokens scale proportionally across large packet growth and post-kill drops", () => {
    assert.equal(TokenCalibration.capacity(100_000), 100_000, "cold-start conversion is 1:1");
    assert.equal(TokenCalibration.capacity(null, { weight: 9_000, reported: 5_400 }), null, "unknown physical capacity stays unknown");

    const proseSample = { weight: 9_000, reported: 5_400 };
    assert.equal(TokenCalibration.capacity(100_000, proseSample), 166_666, "unlocks full proportional BPE capacity");
    assert.equal(TokenCalibration.estimatedTokens(0, proseSample), 0);
    assert.equal(TokenCalibration.estimatedTokens(9_000), 9_000);
    assert.equal(TokenCalibration.estimatedTokens(9_000, proseSample), 5_400, "exact fixed-point at the measured weight");

    // Growth swing: Turn 1 (6,500 weight -> 4,300 tokens including fixed wire framing) growing to 140,000 weight.
    const turn1Sample = { weight: 6_500, reported: 4_300 };
    assert.equal(TokenCalibration.estimatedTokens(140_000, turn1Sample), 92_616, "scales proportionally across large packet growth");

    // Post-kill swing: Turn N (140,000 weight -> 85,000 tokens) curated down to 20,000 weight.
    const largeSample = { weight: 140_000, reported: 85_000 };
    assert.equal(TokenCalibration.estimatedTokens(20_000, largeSample), 12_143, "retains non-zero proportional estimate instead of clamping to zero");
    assert.equal(TokenCalibration.capacity(128_000, largeSample), 210_823);

    // Dense tokenization (reported > weight) shrinks capacity and floors at 0 when below 1 curation unit.
    const denseSample = { weight: 100, reported: 300 };
    assert.equal(TokenCalibration.capacity(100_000, denseSample), 33_333);
    assert.equal(TokenCalibration.capacity(1, denseSample), 0, "no room fits; never fabricate negative capacity");
    assert.equal(TokenCalibration.estimatedTokens(100, denseSample), 300);

    // Galois adjoint invariant: any packet within calibrated capacity estimates at or below physical inputCapacity.
    for (const sample of [proseSample, turn1Sample, largeSample, denseSample, { weight: 7_777, reported: 4_321 }]) {
        for (const cap of [1, 512, 32_768, 128_000, 983_040]) {
            const budget = TokenCalibration.capacity(cap, sample)!;
            assert.ok(TokenCalibration.estimatedTokens(budget, sample) <= cap, `budget ${budget} for cap ${cap} never exceeds physical capacity`);
        }
    }
});

test("{§tokenomics} invalid conversion inputs fail at the unit boundary", () => {
    for (const capacity of [-1, 0, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => TokenCalibration.capacity(capacity), /input capacity must be a positive safe integer/u);
    }
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => TokenCalibration.capacity(100, { weight: bad, reported: 10 }), /calibration sample weight must be a positive safe integer/u);
        assert.throws(() => TokenCalibration.estimatedTokens(100, { weight: 10, reported: bad }), /calibration sample reported must be a positive safe integer/u);
    }
    for (const weight of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
        assert.throws(() => TokenCalibration.estimatedTokens(weight), /packet weight must be a non-negative safe integer/u);
    }
    assert.throws(() => TokenCalibration.capacity(Number.MAX_SAFE_INTEGER, { weight: 2, reported: 1 }), /curation capacity must be a non-negative safe integer/u);
    assert.throws(() => TokenCalibration.estimatedTokens(Number.MAX_SAFE_INTEGER, { weight: 1, reported: 2 }), /estimated tokens must be a non-negative safe integer/u);
});

test("{§tokenomics} content_hash is a stable per-content identity — identical content, identical hash; no per-model keying", () => {
    const h = contentHash("same bytes");
    assert.equal(h, contentHash("same bytes"), "deterministic: identical content → identical hash");
    assert.notEqual(h, contentHash("other bytes"), "distinct content → distinct hash");
    assert.match(h, /^[0-9a-f]{64}$/, "a sha256 hex identity");
});
});
