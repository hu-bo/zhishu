import "../environment.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createPool } from "../../database/index.js";
import { serverRoot } from "../paths.js";

assert.ok(process.env.DATABASE_URL, "DATABASE_URL must target the project PostgreSQL database");
const pool = createPool({ connectionString: process.env.DATABASE_URL, max: 1 });
const client = await pool.connect();
try {
  const hooks = await readFile(resolve(serverRoot, "database/authorization-hooks.sql"), "utf8");
  await client.query("begin");
  for (const statement of hooks.split("--> statement-breakpoint")) {
    if (statement.trim()) await client.query(statement);
  }
  await client.query("commit");
  console.log("Authorization hooks applied.");
} catch (error) {
  await client.query("rollback");
  throw error;
} finally {
  client.release();
  await pool.end();
}
