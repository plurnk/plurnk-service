import { errnoCode } from "@plurnk/plurnk-contracts";
import { SkillResourceError } from "@plurnk/plurnk-agent-skills";
import { Knob, collectConfigurationFailures } from "@plurnk/plurnk-meta";
import type { ContainedConfiguration, DaemonModule, FunctionalitySeam } from "@plurnk/plurnk-modules";
import { Results, type ResourceTreeRegistrationSeam, type ResourceTreeSource } from "@plurnk/plurnk-schemes";
import { SkillsActionError } from "./problems.ts";
import SkillsFunctionality, {
    httpsOnly,
    publicOnly,
    serviceSkills,
    skillsHosts,
    workspaceSources,
    type SourceSeam,
} from "./Functionality.ts";

type SetupSeam = SourceSeam & FunctionalitySeam & ResourceTreeRegistrationSeam;

export interface ModuleOptions {
    readonly env?: NodeJS.ProcessEnv;
}

// {§skills-module} — only the family and its source tree belong to this module.
export default class Module implements DaemonModule<SetupSeam> {
    readonly contained: readonly ContainedConfiguration[];
    readonly #env: NodeJS.ProcessEnv | undefined;
    #functionality: SkillsFunctionality | null = null;

    static init(options: ModuleOptions = {}): Module {
        return new Module(options);
    }

    private constructor(options: ModuleOptions) {
        this.#env = options.env;
        const env = options.env ?? process.env;
        this.contained = collectConfigurationFailures([
            () => Knob.integer("PLURNK_SKILLS_FETCH_TIMEOUT_MS", 1, env),
            () => workspaceSources(env),
            () => publicOnly(env),
            () => httpsOnly(env),
            () => skillsHosts(env),
            () => serviceSkills(env),
        ]);
    }

    async setup(seam: SetupSeam): Promise<void> {
        if (this.#functionality !== null) throw new Error("skills module already set up");
        const functionality = new SkillsFunctionality(seam, this.#env === undefined ? {} : { env: this.#env });
        this.#functionality = functionality;
        functionality.attach(seam.registerFunctionalityAdapter(functionality));
        await seam.registerResourceTreeScheme("skill", {
            glyph: "📚",
            trees: (workspaceId) => functionality.trees(workspaceId),
            refusal: Module.#refusal,
        });
    }

    static readonly #refusal: NonNullable<ResourceTreeSource["refusal"]> = (cause, address) => {
        const target = `skill://${address.authority}${address.pathname}`;
        if (errnoCode(cause) === "ENOENT") {
            return Results.failure("scheme:skill", "entry-not-found", 404, `No skill resource exists at ${target}.`, {}, { target });
        }
        if (cause instanceof SkillsActionError) {
            const slug = cause.problem.type.split("/").at(-1) ?? "source-unreachable";
            return Results.failure("scheme:skill", slug, cause.problem.status, cause.problem.detail, {}, {
                target,
                retryable: cause.problem.retryable === true,
            });
        }
        if (!(cause instanceof SkillResourceError)) return null;
        const outside = cause.code === "SKILL_PATH_OUTSIDE_ROOT";
        return Results.failure("scheme:skill", outside ? "resource-outside-root" : "resource-invalid", outside ? 403 : 400, cause.message, {}, { target });
    };
}
