import { resolve } from "node:path";
import Paths from "../Paths.ts";
import EnvFlags, { type FlagDescriptor } from "./EnvFlags.ts";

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
       plurnk-service [options] share [<file.db>] [<folder>] [--workspace=<id>] [--requiem]
       plurnk-service [options] requiem <file.db> <folder>

${EnvFlags.formatFlagsHelp(flags)}

  --env-file=<path>            layer env from <path> (repeatable; later wins; errors if missing)
  --env-file-if-exists=<path>  layer env from <path> if present (repeatable; later wins)
  --config=<path>              layer additional env from <path>
  --days=<n>                   calendar window in days (1..366) for usage (default: PLURNK_SERVICE_USAGE_DAYS)
  --tz=<iana>                  IANA time zone or UTC for usage daily bucketing (default: host local)
  --json                       emit machine-readable JSON for config, config show, usage, and host-cache
  start                        start the daemon (default when no subcommand is given)
  stop                         stop the service that holds the configured database, and wait for it to exit
  reload                       validate configuration and reload operator .env files in the running daemon
  migrate                      apply pending database schema migrations, preserving existing data
  update                       update the cached model catalog and print package upgrade instructions (requires PLURNK_SERVICE_UPDATEABLE=1)
  host-cache                   prebuild or validate the shared read-only host resource cache (PLURNK_SERVICE_HOST_CACHE_DB) offline
  config                       show daemon status, active sources, overrides, and template paths
  config show                  print every resolved configuration key, effective value, and source
  config set <KEY> [<VALUE>]   store a service-tier configuration value (reads value from stdin if omitted; secrets stay encrypted outside plurnk.db)
  config unset <KEY>           remove a service-tier configuration value, restoring the host baseline
  config edit                  open the operator .env in $VISUAL or $EDITOR (creates it if absent)
  config defaults              print every installed package's annotated .env.defaults
  config check                 validate configuration without contacting a provider
  usage                        summarize read-only token and spend accounting across workspaces and models
  share                        share a consistent copy of the database as a digest <folder>
                               (default database: the service's; default folder: a stamped child
                               of PLURNK_SERVICE_SHARE_FOLDER); --workspace=<id> limits it to one
                               workspace; --requiem adds the forensic interview (calls a model)
  requiem                      add the forensic interview to a digest <folder> of <file.db> (calls a model)
  -v, --version                show executable provenance
  -h, --help                   show this help
`;
    }
}
