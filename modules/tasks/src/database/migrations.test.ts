import knex from "knex";
import { type Knex } from "knex";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { z } from "zod";

import { KNEX_GLOBAL_CONFIG } from "../testing/connection";
import { DEFAULT_SCHEMA } from "./base";

const indexRowSchema = z.array(z.object({ indexname: z.string(), indexdef: z.string() }));

// pretest에서 최신 마이그레이션까지 적용된 스키마의 최종 인덱스 상태만 읽어서 확인합니다.
describe("workflow_runs 큐 커서 인덱스", () => {
  let database: Knex;

  beforeAll(() => {
    database = knex(KNEX_GLOBAL_CONFIG);
  });

  afterAll(async () => {
    await database.destroy();
  });

  test("큐 목록 커서 순서와 같은 (created_at, id) 인덱스만 남는다", async () => {
    const rows = indexRowSchema.parse(
      await database
        .select("indexname", "indexdef")
        .from("pg_catalog.pg_indexes")
        .where({ schemaname: DEFAULT_SCHEMA, tablename: "workflow_runs" })
        .whereIn("indexname", [
          "workflow_runs_queue_created_at_idx",
          "workflow_runs_queue_created_at_id_idx",
        ]),
    );

    expect(rows.map((row) => row.indexname)).toStrictEqual([
      "workflow_runs_queue_created_at_id_idx",
    ]);
    expect(rows[0]?.indexdef).toContain("(namespace_id, queue, created_at, id)");
  });
});
