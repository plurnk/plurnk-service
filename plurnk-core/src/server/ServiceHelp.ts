import { resolve } from "node:path";
import Paths from "../Paths.ts";
import EnvFlags, { type FlagDescriptor } from "../config/EnvFlags.ts";

// {§operator-config-precedence} — executable help and packaged shell/manual projections share this source.
export default class ServiceHelp {
    static async flags(): Promise<FlagDescriptor[]> {
        return [
            ...await EnvFlags.parseEnvDefaults(resolve(Paths.packageRoot, ".env.defaults")),
            ...await EnvFlags.parseEnvDefaults(Paths.sharedDefaults),
        ];
    }

    static format(flags: FlagDescriptor[]): string {
        return `usage: plurnk-service [options] [start|stop|reload|migrate|update]
       plurnk-service [options] host-cache [--json]
       plurnk-service [options] config [show|edit|defaults|check|set|unset] [--json]
       plurnk-service [options] usage [--days=<n>] [--workspace=<name>] [--tz=<iana>] [--json]
       plurnk-service [options] backup [<source.db>] <dest.db> [--force] [--json]
       plurnk-service [options] share [<file.db>] [<dest>] [--format=digest|atif] [--workspace=<name|id>] [--session=<name>] [--requiem]
       plurnk-service [options] requiem <file.db> <folder>

  start                        start the daemon (default when no subcommand is given)
  stop                         stop the daemon holding the configured database and wait for exit
  reload                       validate configuration and reload operator .env files in the running daemon
  migrate                      apply pending database schema migrations in place
  update                       refresh the cached model catalog and print upgrade instructions (requires PLURNK_SERVICE_UPDATEABLE=1)
  host-cache                   prebuild or validate the shared read-only host resource cache offline
  config                       show daemon status, active sources, overrides, and template paths
  config show                  print every resolved configuration key, redacted effective value, and source
  config set <KEY> [<VALUE>]   store a service-tier setting (reads stdin if value omitted; secrets stay encrypted outside plurnk.db)
  config unset <KEY>           remove a service-tier setting, restoring the host baseline
  config edit                  open the operator .env in $VISUAL or $EDITOR (creates it if absent)
  config defaults              print every installed package's annotated .env.defaults
  config check                 validate configuration and route credentials offline
  usage                        summarize token and cost accounting across workspaces and models
  backup                       write a restorable 0600 WAL-consistent online VACUUM INTO snapshot to <dest.db>
  share                        export a consistent forensic digest or ATIF-v1.7 trajectory of <file.db> into <dest>
  requiem                      add a model-driven forensic interview to an existing digest <folder>

  --config=<path>              layer additional env from <path>
  --env-file=<path>            layer env from <path> (repeatable; later wins; errors if missing)
  --env-file-if-exists=<path>  layer env from <path> if present (repeatable; later wins)
  --format=<digest|atif>       select forensic digest folder or Harbor ATIF-v1.7 trajectory.json for share
  --workspace=<name|id>        filter usage or share to one workspace by name or ID
  --session=<name>             select a specific model session for --format=atif share export
  --days=<n>                   calendar window in days (1..366) for usage (default: PLURNK_SERVICE_USAGE_DAYS)
  --tz=<iana>                  IANA time zone or UTC for usage daily bucketing (default: host local)
  --force                      overwrite an existing backup <dest.db>
  --secret                     encrypt any config set value in config-secrets.enc outside plurnk.db
  --requiem                    add the forensic interview during share (calls a model)
  --json                       emit JSON for config, config show, usage, backup, and host-cache
  -v, --version                show executable provenance
  -h, --help                   show this help

${EnvFlags.formatFlagsHelp(flags)}
`;
    }
}
