// database/migrations/001_create_users_table.mt
import "framework/Database/Schema";
import "framework/Database/Migration";

public class CreateUsersTable extends Migration {
    fn new (name: string = "001_create_users_table") {
        self.name = name;
        self.checksum = "";
    }

    public fn up(self) {
        let _ = self;
        Schema.create("users", table => {
            table.id();
            table.string("name");
            table.string("email").unique();
            table.string("password");
            table.timestamps();
        });
    }

    public fn down(self) {
        let _ = self;
        Schema.dropIfExists("users");
    }
}
