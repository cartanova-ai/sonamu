import { DB, Entity, EntityManager, type PuriWrapper } from "sonamu";
import { bootstrap, test } from "sonamu/test";
import { describe, expect, vi } from "vitest";
import { z } from "zod";

import { DepartmentModel } from "../application/department/department.model";

bootstrap(vi);

// PostgreSQL 식별자는 63바이트에서 잘립니다(NAMEDATALEN - 1).
const PG_IDENTIFIER_MAX_BYTES = 63;

// 자기 참조 관계(parent)를 n단 따라가는 subset 필드 경로입니다. 조인 별칭은 `parent__parent__…`가 됩니다.
const parentPath = (depth: number) => Array.from({ length: depth }, () => "parent").join(".");

/**
 * Department에 주어진 필드로 된 subset을 더한 엔티티로, 생성기가 만든 subset 쿼리 코드를 그대로 실행합니다.
 */
function runGeneratedSubsetQuery(fields: string[], rootId: number) {
  const original = EntityManager.get("Department").toJson();
  const entity = new Entity({ ...original, subsets: { ...original.subsets, DEEP: fields } });
  const code = entity.getPuriSubsetQuery("DEEP");
  // SAFETY: 생성 코드는 `return qbWrapper.from(...)...select(...)` 꼴의 JS로도 유효한 식입니다.
  const build = new Function("qbWrapper", code) as (qbWrapper: PuriWrapper) => {
    where: (column: string, value: number) => PromiseLike<unknown[]> & { toQuery(): string };
  };
  return build(DepartmentModel.getPuri("r")).where("departments.id", rootId);
}

describe("63바이트를 넘는 subset 조인 별칭", () => {
  test("잘린 앞부분이 겹치는 조인 별칭도 질의가 거절되지 않고 관계 값을 복원한다", async () => {
    const wdb = DB.getDB("w");
    const [company] = await wdb("companies")
      .insert({ name: "조인별칭회사", created_at: new Date() })
      .returning("id");
    const companyId = z.number().parse(company?.id);

    // 0번(최상위)부터 10번(최하위)까지 11단 부서 사슬을 만듭니다.
    const ids: number[] = [];
    for (let level = 0; level <= 10; level++) {
      const [row] = await wdb("departments")
        .insert({
          name: `조인별칭부서${level}`,
          company_id: companyId,
          parent_id: ids.at(-1) ?? null,
        })
        .returning("id");
      ids.push(z.number().parse(row?.id));
    }

    // 9단(70바이트)과 10단(78바이트), 11단(86바이트) 조인 별칭은 앞 63바이트가 같습니다.
    const aliasOf = (depth: number) => parentPath(depth).replace(/\./g, "__");
    expect(Buffer.byteLength(aliasOf(9))).toBeGreaterThan(PG_IDENTIFIER_MAX_BYTES);
    expect(aliasOf(10).slice(0, PG_IDENTIFIER_MAX_BYTES)).toBe(
      aliasOf(9).slice(0, PG_IDENTIFIER_MAX_BYTES),
    );

    const query = runGeneratedSubsetQuery(
      ["id", "name", `${parentPath(10)}.name`, `${parentPath(11)}.name`],
      ids[10]!,
    );

    // 최하위 부서에서 10단 올라가면 최상위(0번)이고, 그 위(11단)는 없습니다.
    type Node = { id: number; name?: string; parent: Node | null };
    let expectedParent: Node | null = {
      id: ids[0]!,
      name: "조인별칭부서0",
      parent: null,
    };
    for (let level = 1; level < 10; level++) {
      expectedParent = { id: ids[level]!, parent: expectedParent };
    }
    const [row] = await query;
    expect(row).toEqual({ id: ids[10], name: "조인별칭부서10", parent: expectedParent });

    const sql = query.toQuery();
    // SQL에 나간 조인 별칭은 서로 다르고 모두 63바이트 안에 듭니다.
    const joinAliases = [...sql.matchAll(/left join "departments" as "([^"]+)"/g)].map(
      (m) => m[1]!,
    );
    expect(new Set(joinAliases).size).toBe(11);
    for (const alias of joinAliases) {
      expect(Buffer.byteLength(alias)).toBeLessThanOrEqual(PG_IDENTIFIER_MAX_BYTES);
    }
  });
});
