import assert from "assert";

import {
  api,
  asArray,
  BadRequestException,
  BaseModelClass,
  cache,
  exhaustive,
  NotFoundException,
  Sonamu,
} from "sonamu";
import { type ListResult } from "sonamu";

import { SD } from "../../i18n/sd.generated";
import { markProjectsChanged } from "../../search/synchronization";
import { AuditLogModel } from "../audit-log/audit-log.model";
import { type TagSubsetKey, type TagSubsetMapping } from "../sonamu.generated";
import { tagLoaderQueries, tagSubsetQueries } from "../sonamu.generated.sso";
import { assertIntegerInRange } from "./tag.server-functions";
import { TAG_WORKFLOW_DEMO_LIMITS, type TagListParams, type TagSaveParams } from "./tag.types";

/*
  Tag Model
*/
class TagModelClass extends BaseModelClass<
  TagSubsetKey,
  TagSubsetMapping,
  typeof tagSubsetQueries,
  typeof tagLoaderQueries
> {
  constructor() {
    super("Tag", tagSubsetQueries, tagLoaderQueries);
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"], resourceName: "Tag" })
  async findById<T extends TagSubsetKey>(subset: T, id: number): Promise<TagSubsetMapping[T]> {
    const { rows } = await this.findMany(subset, {
      id,
      num: 1,
      page: 1,
    });
    if (!rows[0]) {
      throw new NotFoundException(SD("notFound")(this.modelName, id));
    }

    return rows[0];
  }

  async findOne<T extends TagSubsetKey>(
    subset: T,
    listParams: TagListParams,
  ): Promise<TagSubsetMapping[T] | null> {
    const { rows } = await this.findMany(subset, {
      ...listParams,
      num: 1,
      page: 1,
    });

    return rows[0] ?? null;
  }

  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"], resourceName: "Tags" })
  async findMany<T extends TagSubsetKey, LP extends TagListParams>(
    subset: T,
    rawParams?: LP,
  ): Promise<ListResult<LP, TagSubsetMapping[T]>> {
    // params with defaults
    const params = {
      num: 24,
      page: 1,
      search: "id" as const,
      orderBy: "id-desc" as const,
      ...rawParams,
    } satisfies TagListParams;

    // build queries
    const { qb, onSubset: _ } = this.getSubsetQueries(subset);

    // id
    if (params.id) {
      qb.whereIn("tags.id", asArray(params.id));
    }

    // search-keyword
    if (params.search && params.keyword && params.keyword.length > 0) {
      if (params.search === "id") {
        qb.where("tags.id", Number(params.keyword));
        // } else if (params.search === "field") {
        //   qb.where("tags.field", "like", `%${params.keyword}%`);
      } else {
        throw new BadRequestException(SD("search.invalidField")(params.search));
      }
    }

    // orderBy
    if (params.orderBy) {
      // default orderBy
      if (params.orderBy === "id-desc") {
        qb.orderBy("tags.id", "desc");
      } else {
        exhaustive(params.orderBy);
      }
    }

    return this.executeSubsetQuery({
      subset,
      qb,
      params,
      debug: false,
    });
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"] })
  async save(spa: TagSaveParams[]): Promise<number[]> {
    const wdb = this.getPuri("w");

    // register
    spa.forEach((sp) => {
      wdb.ubRegister("tags", sp);
    });

    // create/update 판별
    const isCreate = spa.map((sp) => !sp.id);

    // transaction
    return wdb.transaction(async (trx) => {
      const ids = await trx.ubUpsert("tags");

      // A renamed tag changes the document of every project using it.
      const usages = await trx
        .table("project_tags")
        .whereIn("project_tags.tag_id", ids)
        .select({ project_id: "project_tags.project_id" });
      await markProjectsChanged(
        trx,
        usages.map((row) => row.project_id),
      );

      // audit log
      await Promise.all(
        ids.map((id, i) =>
          AuditLogModel.log({
            actor_id: null,
            action: isCreate[i] ? "create" : "update",
            entity_type: "Tag",
            entity_id: id,
            old_value: null,
            new_value: spa[i] ?? null,
          }),
        ),
      );

      return ids;
    });
  }

  @api({ httpMethod: "POST", clients: ["axios", "tanstack-mutation"], guards: ["admin"] })
  async del(ids: number[]): Promise<number> {
    const wdb = this.getPuri("w");
    const rdb = this.getPuri("r");

    // 삭제 전 old_value 조회
    const oldRows = await rdb.table("tags").whereIn("id", ids).selectAll();

    // transaction
    await wdb.transaction(async (trx) => {
      // ON DELETE CASCADE removes the project_tags rows unmarked: read the affected projects first.
      const usages = await trx
        .table("project_tags")
        .whereIn("project_tags.tag_id", ids)
        .select({ project_id: "project_tags.project_id" });
      await trx.table("tags").whereIn("tags.id", ids).delete();
      await markProjectsChanged(
        trx,
        usages.map((row) => row.project_id),
      );
    });

    // audit log
    await Promise.all(
      oldRows.map((row) =>
        AuditLogModel.log({
          actor_id: null,
          action: "delete",
          entity_type: "Tag",
          entity_id: row.id,
          old_value: row,
          new_value: null,
        }),
      ),
    );

    return ids.length;
  }

  /**
   * 캐시 테스트용 API
   */
  @cache({ tags: ["tag"] })
  @api({ httpMethod: "GET", clients: ["axios"] })
  async cached(): Promise<TagSubsetMapping["A"]> {
    console.log(`[Tag.cached] Cache miss - fetching from DB`);

    const { rows } = await this.findMany("A", {
      id: 1,
      num: 1,
      page: 1,
    });
    assert(rows[0]);

    return rows[0];
  }

  @api({ httpMethod: "GET", clients: ["axios"] })
  async deleteCached(): Promise<void> {
    await Sonamu.cache.expire({ key: "Tag.cached" });
  }

  @api({ httpMethod: "POST", clients: ["axios"] })
  async runWorkflow(): Promise<void> {
    const handle = await Sonamu.workflows.run({ name: "test-workflow", version: null }, {});
    console.log("handle", handle);
  }

  /**
   * 현재 프로세스의 큐, 워커, 스케줄러 설정과 등록된 워크플로 정의를 반환합니다.
   */
  @api({ httpMethod: "GET", clients: ["axios", "tanstack-query"] })
  async workflowStatus(): Promise<{
    queues: { name: string; concurrency: number }[];
    worker: { enabled: boolean; queues: string[] };
    scheduler: { enabled: boolean; deduplicate: boolean };
    definitions: {
      id: string;
      name: string;
      version: string | null;
      queue: string;
      schedules: { name: string; expression: string }[];
    }[];
  }> {
    const { queues, worker, scheduler } = Sonamu.workflows.runtimeOptions;
    return {
      queues: Object.entries(queues).map(([name, option]) => ({
        name,
        concurrency: option.concurrency,
      })),
      worker,
      scheduler,
      definitions: Sonamu.workflows.workflowDefinitions.map((def) => ({
        id: def.id,
        name: def.name,
        version: def.version,
        queue: def.queue,
        schedules: def.schedules,
      })),
    };
  }

  /**
   * 지정한 워크플로 1건을 실행합니다. queue를 생략하면 등록된 정의의 큐를 따릅니다.
   */
  @api({ httpMethod: "POST", clients: ["axios"] })
  async runSingleWorkflow(
    workflowName: string,
    version: string | null = null,
    queue?: string,
    label?: string,
    delayMs?: number,
  ): Promise<{
    id: string;
    workflowName: string;
    version: string | null;
    queue: string;
  }> {
    if (delayMs !== undefined) {
      assertIntegerInRange("delayMs", delayMs, TAG_WORKFLOW_DEMO_LIMITS.delayMs);
    }

    const input =
      workflowName === "find-all-users"
        ? { num: 5, page: 1 }
        : workflowName === "ai-slow-workflow"
          ? { label, delayMs }
          : workflowName === "notification-workflow"
            ? { label }
            : {};

    const handle = await Sonamu.workflows.run(
      {
        name: workflowName,
        version,
        queue: queue || undefined,
      },
      input,
    );

    return {
      id: handle.workflowRun.id,
      workflowName: handle.workflowRun.workflowName,
      version: handle.workflowRun.version,
      queue: handle.workflowRun.queue,
    };
  }

  /**
   * 큐별 동시성과 분배를 확인하기 위해 ai, notification, default 큐에 실행을 일괄 등록합니다.
   */
  @api({ httpMethod: "POST", clients: ["axios"] })
  async runQueueDemo(
    aiCount: number = 3,
    notificationCount: number = 3,
    aiDelayMs: number = 3_000,
  ): Promise<{
    runs: { id: string; workflowName: string; version: string | null; queue: string }[];
  }> {
    // 일부만 등록된 채 실패하지 않도록 모든 입력을 검증한 뒤에만 큐에 넣는다.
    assertIntegerInRange("aiCount", aiCount, TAG_WORKFLOW_DEMO_LIMITS.count);
    assertIntegerInRange("notificationCount", notificationCount, TAG_WORKFLOW_DEMO_LIMITS.count);
    assertIntegerInRange("aiDelayMs", aiDelayMs, TAG_WORKFLOW_DEMO_LIMITS.delayMs);

    const handles = await Promise.all([
      ...Array.from({ length: aiCount }, (_, index) =>
        Sonamu.workflows.run(
          { name: "ai-slow-workflow", version: "v1" },
          { label: `ai-${index + 1}`, delayMs: aiDelayMs },
        ),
      ),
      ...Array.from({ length: notificationCount }, (_, index) =>
        Sonamu.workflows.run(
          { name: "notification-workflow", version: null },
          { label: `notify-${index + 1}` },
        ),
      ),
      Sonamu.workflows.run({ name: "find-all-users", version: null }, { num: 5, page: 1 }),
    ]);

    return {
      runs: handles.map(({ workflowRun }) => ({
        id: workflowRun.id,
        workflowName: workflowRun.workflowName,
        version: workflowRun.version,
        queue: workflowRun.queue,
      })),
    };
  }
}

export const TagModel = new TagModelClass();
