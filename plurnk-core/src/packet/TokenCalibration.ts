import type { Db } from "../sql/Db.ts";

export interface CalibrationSample {
    readonly weight: number;
    readonly reported: number;
}

// {§tokenomics} — provider capacity crosses into the stable curation ruler here
// by the exact rational weight-to-token ratio observed on the latest settled emission.
// Content costs never cross in the opposite direction.
export default class TokenCalibration {
    // One sample fixes the rational ratio (weight / reported); without one conversion is 1:1.
    static sample(sample: CalibrationSample | undefined): CalibrationSample | undefined {
        if (sample === undefined) return undefined;
        for (const [name, value] of Object.entries(sample)) {
            if (!Number.isSafeInteger(value) || value <= 0) {
                throw new TypeError(`calibration sample ${name} must be a positive safe integer`);
            }
        }
        return { weight: sample.weight, reported: sample.reported };
    }

    // The sample a packet of this loop converts with: the loop's own latest sample from the model,
    // else the model's most recent sample across any loop or session, else undefined (1:1).
    static async forLoop(db: Db, model: string, loopId: number): Promise<CalibrationSample | undefined> {
        if (model.length === 0) throw new TypeError("calibration requires the model name the provider reports");
        const own = await db.engine_calibration_loop_sample.get<CalibrationSample>({ model, loop_id: loopId });
        return TokenCalibration.sample(own ?? await db.engine_calibration_model_sample.get<CalibrationSample>({ model }));
    }

    // The model's most recent sample across any loop or session, else undefined (1:1).
    static async forModel(db: Db, model: string): Promise<CalibrationSample | undefined> {
        if (model.length === 0) throw new TypeError("calibration requires the model name the provider reports");
        return TokenCalibration.sample(await db.engine_calibration_model_sample.get<CalibrationSample>({ model }));
    }

    static capacity(inputCapacity: number | null, sample?: CalibrationSample): number | null {
        const validated = TokenCalibration.sample(sample);
        if (inputCapacity === null) return null;
        if (!Number.isSafeInteger(inputCapacity) || inputCapacity <= 0) {
            throw new TypeError("input capacity must be a positive safe integer");
        }
        if (validated === undefined) return inputCapacity;
        const scaled = (BigInt(inputCapacity) * BigInt(validated.weight)) / BigInt(validated.reported);
        if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new TypeError("curation capacity must be a non-negative safe integer");
        }
        return Number(scaled);
    }

    static estimatedTokens(weight: number, sample?: CalibrationSample): number {
        if (!Number.isSafeInteger(weight) || weight < 0) {
            throw new TypeError("packet weight must be a non-negative safe integer");
        }
        const validated = TokenCalibration.sample(sample);
        if (weight === 0 || validated === undefined) return weight;
        const scaled = (BigInt(weight) * BigInt(validated.reported) + BigInt(validated.weight) - 1n) / BigInt(validated.weight);
        if (scaled > BigInt(Number.MAX_SAFE_INTEGER)) {
            throw new TypeError("estimated tokens must be a non-negative safe integer");
        }
        return Number(scaled);
    }
}
