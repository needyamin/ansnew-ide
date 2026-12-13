// framework/Console/ConsoleKernel.mt
// Spid3rWeb Magic CLI Command Registry & Dispatcher

import "Commands/MigrationRegistry";
import "Commands/MigrateCommands";
import "Commands/ServeCommand";
import "Commands/BuildCommand";
import "Commands/MakeCommand";
import "Commands/UtilityCommands";
import "Commands/DoctorCommand";
import "Commands/MaintenanceCommands";
import "Commands/DevToolsCommands";

public class ConsoleKernel {
    private let migrations_list;
    private let seeders_list;
    private let commands;
    private let command_order;
    private let app_ref;

    fn new (app = null) {
        self.migrations_list = [];
        self.seeders_list = [];
        self.commands = {
        };
        self.command_order = [];
        self.app_ref = app;
        self.register_default_commands();
    }

    private fn register_cmd(self, cmd) {
        self.commands[cmd.name] = cmd;
        self.command_order.push(cmd.name);
    }

    private fn register_default_commands(self) {
        self.register_cmd(new ServeCommand(self));
        self.register_cmd(new BuildCommand(self));
        self.register_cmd(new TestCommand(self));
        self.register_cmd(new RouteListCommand());
        self.register_cmd(new MigrateCommand(self));
        self.register_cmd(new MigrateFreshCommand(self));
        self.register_cmd(new MigrateResetCommand(self));
        self.register_cmd(new MigrateSyncCommand(self));
        self.register_cmd(new MigrateRollbackCommand(self));
        self.register_cmd(new MigrateStatusCommand(self));
        self.register_cmd(new MigrateRenameLegacyCommand(self));
        self.register_cmd(new DbWipeCommand(self));
        self.register_cmd(new DbSeedCommand(self));
        self.register_cmd(new QueueWorkCommand());
        self.register_cmd(new CacheClearCommand());
        self.register_cmd(new KeyGenerateCommand(self));
        self.register_cmd(new DoctorCommand(self));
        self.register_cmd(new ConfigCheckCommand());
        self.register_cmd(new StorageLinkCommand(self));
        self.register_cmd(new StoragePruneCommand(self));
        self.register_cmd(new CacheGcCommand());
        self.register_cmd(new DbBackupCommand(self));
        self.register_cmd(new DbVacuumCommand());
        self.register_cmd(new LintCommand(self));
        self.register_cmd(new FmtCommand(self));
        self.register_cmd(new DocsCommand(self));
        self.register_cmd(new BenchCommand(self));
        self.register_cmd(
            new MakeCommand(
                self,
                "make:controller",
                "make:controller <Name>",
                "Create a new MVC controller class",
                "missing controller name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:model",
                "make:model <Name> [-m]",
                "Create a new model repository (optional migration)",
                "missing model name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:middleware",
                "make:middleware <Name>",
                "Create a new Onion HTTP middleware class",
                "missing middleware name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:provider",
                "make:provider <Name>",
                "Create a new ServiceProvider class",
                "missing provider name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:test",
                "make:test <name>",
                "Create a new integration test suite",
                "missing test name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:migration",
                "make:migration <name> [--fn]",
                "Create a new database migration file",
                "missing migration name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:request",
                "make:request <Name>",
                "Create a new validation request class",
                "missing request name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:resource",
                "make:resource <Name>",
                "Create a new REST resource transformer",
                "missing resource name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:command",
                "make:command <Name>",
                "Create a new Magic console command",
                "missing command name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:seeder",
                "make:seeder <Name>",
                "Create a new database seeder class",
                "missing seeder name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:service",
                "make:service <name>",
                "Create a standalone v2.0 microservice in services/<name>/",
                "missing service name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:module",
                "make:module <Name>",
                "Create a modular-monolith domain in app/Modules/<Name>/",
                "missing module name"
            )
        );
        self.register_cmd(
            new MakeCommand(
                self,
                "make:policy",
                "make:policy <Name>",
                "Create an authorization Policy gate in app/Policies/",
                "missing policy name"
            )
        );
    }

    public fn get_app(self) -> any {
        return self.app_ref;
    }

    public fn register_migration(self, migration: any) {
        self.migrations_list.push(migration);
    }

    public fn register_seeder(self, seeder_fn: any) {
        self.seeders_list.push(seeder_fn);
    }

    public fn migrations(self) -> list {
        return self.migrations_list;
    }

    public fn seeders(self) -> list {
        return self.seeders_list;
    }

    public fn resolve_root(self) -> string {
        let _ = self;
        return "";
    }

    public fn migrations_dir(self) -> string {
        let root = self.resolve_root();
        return "{root}database/migrations";
    }

    public fn registry_path(self) -> string {
        let root = self.resolve_root();
        return "{root}{DEFAULT_REGISTRY_PATH}";
    }

    public fn sync_migration_registry(self, verbose: bool, force: bool = false) -> int {
        return sync_registry(self.migrations_dir(), self.registry_path(), verbose, force);
    }

    public fn handle(self, cli_args: list) -> int {
        if cli_args.len() == 0 or cli_args[0] == "help" or cli_args[0] == "--help" or cli_args[0] == "-h" {
            self.print_help();
            return 0;
        }
        let command = string(cli_args[0]);
        if self.commands.has(command) {
            return self.commands[command].handle(cli_args);
        }
        println("Unknown command: '{command}'. Run 'spid3r magic help' for a list of available commands.");
        return 1;
    }

    private fn print_help(self) {
        println("==================================================================");
        println("         Spid3rWeb Magic CLI (Developer Tooling for Spid3r)       ");
        println("==================================================================");
        println("Usage:");
        println("  spid3r magic <command> [arguments] [options]\n");
        println("Available commands:");
        for cname in self.command_order {
            let cmd = self.commands[cname];
            let u = string(cmd.usage);
            while u.len() < 43 {
                u = "{u} ";
            }
            let desc = cmd.description;
            println("  {u}{desc}");
        }
        println("  help                                       Display this help message\n");
    }
}
