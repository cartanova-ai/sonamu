import { type Knex } from "knex";

import { DEFAULT_SCHEMA } from "../base";

// 상수 기본값을 가진 NOT NULL 열 추가는 PostgreSQL 11 이상에서 테이블 재작성 없이 끝나며,
// 기존 행은 모두 default 큐로 간주됩니다.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    table.text("queue").notNullable().defaultTo("default");
    table.text("schedule_key");
  });
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    // NULL은 서로 다른 값으로 취급되므로 수동 실행(schedule_key 없음)은 제한되지 않습니다.
    table.unique(["namespace_id", "schedule_key"], {
      indexName: "workflow_runs_namespace_schedule_key_uniq",
    });
    table.index(
      ["namespace_id", "queue", "status", "available_at", "created_at"],
      "workflow_runs_queue_status_available_at_created_at_idx",
    );
    table.index(["namespace_id", "queue", "created_at"], "workflow_runs_queue_created_at_idx");
  });
}

export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    table.dropIndex(["namespace_id", "queue", "created_at"], "workflow_runs_queue_created_at_idx");
    table.dropIndex(
      ["namespace_id", "queue", "status", "available_at", "created_at"],
      "workflow_runs_queue_status_available_at_created_at_idx",
    );
    table.dropUnique(["namespace_id", "schedule_key"], "workflow_runs_namespace_schedule_key_uniq");
    table.dropColumn("schedule_key");
    table.dropColumn("queue");
  });
}
