// database/migrations/003_create_sessions_table.mt
import "framework/Database/Schema";
import "framework/Database/Migration";

public class CreateSessionsTable extends Migration {
    fn new (name: string = "003_create_sessions_table") {
        self.name = name;
        self.checksum = "";
    }

    public fn up(self) {
        let _ = self;
        Schema.create("sessions", table => {
            table.id();
            table.string("token").unique();
            table.integer("user_id");
            table.string("payload").nullable();
            table.integer("last_activity");
        });
    }

    public fn down(self) {
        let _ = self;
        Schema.dropIfExists("sessions");
    }
}
