import type * as DrizzleKit from "drizzle-kit/api";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import * as schema from "./schema/index.js";

const { generateDrizzleJson, generateMigration }: typeof DrizzleKit = createRequire(
  import.meta.url,
)("drizzle-kit/api");

let statements: Promise<string[]> | undefined;

/** Tests use the current model in an empty, isolated database without generating migration files. */
export async function initializeTestSchema(execute: (statement: string) => Promise<unknown>) {
  statements ??= generateMigration(generateDrizzleJson({}), generateDrizzleJson(schema));
  for (const statement of await statements) await execute(statement);
  const hooks = await readFile(new URL("./authorization-hooks.sql", import.meta.url), "utf8");
  for (const statement of hooks.split("--> statement-breakpoint")) {
    if (statement.trim()) await execute(statement);
  }
}
