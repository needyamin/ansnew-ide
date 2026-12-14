// resync.mt
// Standalone migration-registry rebuilder.
//
// Generates storage/framework/migrations.mt from the migration files
// currently on disk in database/migrations/:
//
//     spid3r run tools/resync.mt

import "framework/Console/ConsoleKernel";

fn main() {
    let kernel = new ConsoleKernel();
    let n = kernel.sync_migration_registry(true, true);
    if n < 0 {
        println("[Resync] Failed to write storage/framework/migrations.mt.");
        return 1;
    }
    println("[Resync] Registry rebuilt. Run your `spid3r magic` command again.");
    return 0;
}
