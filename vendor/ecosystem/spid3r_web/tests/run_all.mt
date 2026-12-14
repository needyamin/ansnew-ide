// tests/run_all.mt
// Spid3rWeb Complete Test Suite Runner (delegates to framework/Console/TestRunner)

import "framework/Console/TestRunner";

fn main() {
    let root = "";
    env_set("SPID3R_PATH", ".");

    let runner = new TestRunner(root);
    return runner.run(args());
}
