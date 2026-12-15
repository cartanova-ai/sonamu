import { type Knex } from "knex";

import { DEFAULT_SCHEMA } from "../base";

// 큐별 목록 커서 페이지네이션은 (created_at, id) 순서로 정렬하므로 id까지 포함한 인덱스로 교체합니다.
// 교체 중에도 큐 조회 인덱스가 비지 않도록 새 인덱스를 먼저 만들고 기존 인덱스를 제거합니다.
export async function up(knex: Knex): Promise<void> {
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    table.index(
      ["namespace_id", "queue", "created_at", "id"],
      "workflow_runs_queue_created_at_id_idx",
    );
  });
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    table.dropIndex(["namespace_id", "queue", "created_at"], "workflow_runs_queue_created_at_idx");
  });
}

// 이전 마이그레이션의 down이 workflow_runs_queue_created_at_idx를 이름으로 제거하므로 반드시 복원합니다.
export async function down(knex: Knex): Promise<void> {
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    table.index(["namespace_id", "queue", "created_at"], "workflow_runs_queue_created_at_idx");
  });
  await knex.schema.withSchema(DEFAULT_SCHEMA).alterTable("workflow_runs", (table) => {
    table.dropIndex(
      ["namespace_id", "queue", "created_at", "id"],
      "workflow_runs_queue_created_at_id_idx",
    );
  });
}
