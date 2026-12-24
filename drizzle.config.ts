import { config } from "dotenv";
config({ path: ".env.local" });

import type { Config } from "drizzle-kit";

export default {
  schema: ["./src/server/db/schema.ts", "./src/server/db/emailSchema.ts",
    "./src/server/db/accessSchema.ts",
  ],
  out: "./src/server/db/migrations",
  dialect: "postgresql",
  dbCredentials: {
    url: process.env.DATABASE_URL ?? "",
  },
} satisfies Config;
