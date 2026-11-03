import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { dbClientFor } from "../tools.js";

const db = { server: "sql", port: 1433, database: "", trustServerCertificate: true, connectTimeoutMs: 1000, requestTimeoutMs: 1000 };
const pcs = (model?: string) => ({ getModelName: () => model });
const databaseOf = (client: unknown) => (client as { cfg: { database: string } }).cfg.database;

describe("dbClientFor", () => {
  it("is null without a db toolset", () => {
    assert.equal(dbClientFor({} as never, pcs("DemoModel")), null);
  });

  it("takes the database the caller names, then EA_DB_DATABASE, then the active model", () => {
    assert.equal(databaseOf(dbClientFor({ db: { ...db, database: "EA_ENV" } } as never, pcs("DemoModel"), "EA_ARG")), "EA_ARG");
    assert.equal(databaseOf(dbClientFor({ db: { ...db, database: "EA_ENV" } } as never, pcs("DemoModel"))), "EA_ENV");
    assert.equal(databaseOf(dbClientFor({ db } as never, pcs("DemoModel"))), "DemoModel");
  });

  it("is null when no database can be named at all", () => {
    assert.equal(dbClientFor({ db } as never, pcs(undefined)), null);
  });
});
