import { knex } from "knex";
import { afterAll, describe, expect, it, vi } from "vitest";

import { Puri } from "../puri";

// PostgreSQL 식별자는 63바이트에서 잘립니다(NAMEDATALEN - 1).
// subset이 만드는 `a__b__c__name` 별칭이 이를 넘으면 결과 행의 키가 사라져 관계 값이 조용히 비거나 {}가 됩니다.
const PG_IDENTIFIER_MAX_BYTES = 63;

type Schema = {
  groups: { id: number; name: string };
};
type Groups = { groups: Schema["groups"] };
const db = knex({ client: "pg" });
afterAll(() => db.destroy());

const groups = () => new Puri<Schema, Groups, Schema["groups"]>(db, "groups");

type Row = Record<string, number | string | null>;

function aliasesOf(sql: string): string[] {
  return [...sql.matchAll(/ as "([^"]+)"/gi)].map((match) => match[1] ?? "");
}

/**
 * 실행 대신 주어진 행을 돌려주게 합니다.
 */
function stubRows(puri: Puri<any, any, any>, rows: Row | Row[]) {
  vi.spyOn(puri.rawQuery(), "then").mockImplementation((fulfilled, rejected) =>
    Promise.resolve(rows).then(fulfilled, rejected),
  );
}

// subset 생성기가 만드는 깊은 중첩 select와 같은 모양입니다. 펼치면 `..._group__name`이 63바이트를 넘습니다.
const LONG_PATH = "sales_shipment_item__sales_order_item__product__brand__brand_group";
const deepSelect = {
  id: "groups.id",
  sales_shipment_item: {
    sales_order_item: {
      product: { brand: { brand_group: { id: "groups.id", name: "groups.name" } } },
    },
  },
} as const;
// 해시 별칭(앞부분_해시8)의 모양입니다.
const HASHED = /^sales_shipment_item__sales_order_item__product__brand__[0-9a-f]{8}$/;

/**
 * 그 쿼리가 SQL에 실제로 낸 별칭 순서대로 값을 담은, DB가 돌려줄 행입니다.
 */
function rowOf(puri: Puri<any, any, any>, values: (number | string | null)[]): Row {
  return Object.fromEntries(
    aliasesOf(puri.toQuery()).map((alias, index) => [alias, values[index] ?? null]),
  );
}
const deepResult = (brand_group: Row | null) => ({
  id: 1,
  sales_shipment_item: { sales_order_item: { product: { brand: { brand_group } } } },
});

describe("63바이트를 넘는 펼친 select 별칭", () => {
  it("넘는 것만 해시 별칭으로 select하고, 짧은 별칭과 직접 지은 별칭은 그대로 둔다", () => {
    const top = "t".repeat(70);
    // SAFETY: 직접 지은 긴 별칭이 그대로 나가는지만 보려고 타입 밖 키를 넘깁니다.
    const select = { ...deepSelect, [top]: "groups.name", short: { name: "groups.name" } } as never;
    const aliases = aliasesOf(groups().select(select).toQuery());
    expect(aliases).toEqual([
      "id",
      expect.stringMatching(HASHED),
      expect.stringMatching(HASHED),
      top,
      "short__name",
    ]);
    // 두 긴 칸은 서로 다른 별칭이고, 63바이트 안에 듭니다.
    expect(aliases[1]).not.toBe(aliases[2]);
    expect(Buffer.byteLength(aliases[1]!)).toBeLessThanOrEqual(PG_IDENTIFIER_MAX_BYTES);
  });

  it("멀티바이트 경로는 바이트로 세고, 앞 63바이트가 같은 두 경로도 서로 다른 별칭이 된다", () => {
    const sql = groups()
      .select({ ["가".repeat(20)]: { id: "groups.id", name: "groups.name" } })
      .toQuery();
    const aliases = aliasesOf(sql);
    expect(aliases).toHaveLength(2);
    expect(new Set(aliases).size).toBe(2);
    for (const alias of aliases) {
      expect(Buffer.byteLength(alias)).toBeLessThanOrEqual(PG_IDENTIFIER_MAX_BYTES);
    }
  });

  it("select·appendSelect·first 결과를 원래 이름으로 되돌려 중첩 객체로 접는다", async () => {
    const expected = deepResult({ id: 7, name: "그룹" });
    const selected = groups().select(deepSelect);
    stubRows(selected, [rowOf(selected, [1, 7, "그룹"])]);
    expect(await selected).toEqual([expected]);

    const appended = groups().appendSelect(deepSelect);
    stubRows(appended, [rowOf(appended, [1, 7, "그룹"])]);
    expect(await appended).toEqual([expected]);

    const first = groups().select(deepSelect);
    stubRows(first, rowOf(first, [1, 7, "그룹"]));
    expect(await first.first()).toEqual(expected);
  });

  it("펼친 식 칸(Puri.count 등)도 줄이고 되돌린다", async () => {
    const counted = groups().select({ [LONG_PATH]: { total: Puri.count() } });
    expect(aliasesOf(counted.toQuery())).toEqual([expect.stringMatching(HASHED)]);
    stubRows(counted, [rowOf(counted, [3])]);
    expect(await counted).toEqual([{ [LONG_PATH]: { total: 3 } }]);
  });

  it('clone한 쿼리도 해시 별칭을 경로로 접고, clear("select") 뒤에는 짧은 select만 남는다', async () => {
    const selected = groups().select(deepSelect);
    const cloned = selected.clone();
    stubRows(cloned, [rowOf(cloned, [1, 7, "그룹"])]);
    expect(await cloned).toEqual([deepResult({ id: 7, name: "그룹" })]);

    const cleared = selected.clone().clear("select").select({ id: "groups.id" });
    expect(cleared.toQuery()).toBe('select "groups"."id" as "id" from "groups"');
  });

  it("해시가 같은 서로 다른 두 펼친 별칭은 값 하나를 잃지 않게 select할 때 오류를 낸다", () => {
    // sha256 앞 8자와 앞 54바이트가 모두 같은 실제 충돌 쌍입니다.
    const first = `${"g".repeat(60)}_40949`;
    const second = `${"g".repeat(60)}_70505`;
    expect(() =>
      groups().select({ dept: { [first]: "groups.id", [second]: "groups.name" } }),
    ).toThrow(/shorten to the same SQL alias/);
  });

  it("펼친 이름이 겹치는 select는 master처럼 나중 것 하나만 낸다", () => {
    // SAFETY: 펼친 이름이 겹치는 select를 만들려고 타입 밖 키를 넘깁니다.
    const select = { x: { id: "groups.id" }, x__id: "groups.name" } as never;
    expect(groups().select(select).toQuery()).toBe(
      'select "groups"."name" as "x__id" from "groups"',
    );
  });

  it("긴 펼친 별칭을 쿼리 안에서 원래 이름으로 부르면 줄지 않는다(지원하지 않음)", () => {
    // SAFETY: 중첩 결과 이름은 orderBy 타입에 없지만 런타임 SQL만 보려고 넘깁니다.
    const sql = groups()
      .select(deepSelect)
      .orderBy(`${LONG_PATH}__name` as never)
      .toQuery();
    // PostgreSQL은 이 이름을 63바이트에서 잘라 "column does not exist" 오류로 드러냅니다.
    expect(sql).toContain(`order by "${LONG_PATH}__name"`);
  });
});

describe("63바이트를 넘는 조인 별칭", () => {
  const PARENT = "sales_shipment_item__request_item__sales_order_item__product__brand";
  const CHILD = `${PARENT}__brand_group`;
  type JoinRow = { id: number; name: string; group_id: number };
  type JoinSchema = { groups: JoinRow };

  it("조인·ON·select가 같은 해시 별칭을 쓰고, 중첩 그룹의 null 판정은 원래 별칭을 따른다", async () => {
    // SAFETY: 변수로 만든 별칭은 타입이 좁혀지지 않지만, 바로 위 조인에서 등록한 별칭의 칼럼입니다.
    const puri = new Puri<JoinSchema, { groups: JoinRow }, JoinRow>(db, "groups")
      .leftJoin({ [PARENT]: "groups" }, "groups.group_id", `${PARENT}.id`)
      .leftJoin({ [CHILD]: "groups" }, `${PARENT}.group_id` as never, `${CHILD}.id`)
      .select({
        id: "groups.id",
        brand: { id: `${PARENT}.id`, brand_group: { id: `${CHILD}.id`, name: `${CHILD}.name` } },
      } as never);
    const sql = puri.toQuery();
    const [parent, child] = [...sql.matchAll(/left join "groups" as "([^"]+)"/g)].map((m) => m[1]!);

    expect(parent).toMatch(/^sales_shipment_item__request_item__sales_order_item__p_[0-9a-f]{8}$/);
    expect(child).not.toBe(parent);
    expect(Buffer.byteLength(child!)).toBeLessThanOrEqual(PG_IDENTIFIER_MAX_BYTES);
    expect(sql).toContain(`on "${parent}"."group_id" = "${child}"."id"`);
    expect(sql).toContain(`"${child}"."name" as "brand__brand_group__name"`);
    expect(sql).not.toContain(PARENT);

    stubRows(puri, [
      { id: 1, brand__id: 2, brand__brand_group__id: null, brand__brand_group__name: null },
    ]);
    expect(await puri).toEqual([{ id: 1, brand: { id: 2, brand_group: null } }]);
  });

  it("63바이트 이하 별칭과 raw ON은 그대로 둔다", () => {
    const alias = "a".repeat(PG_IDENTIFIER_MAX_BYTES);
    // SAFETY: 생성 코드의 customJoinClause처럼 ON 자리에 Raw 하나만 넘기는 런타임 모양을 봅니다.
    const sql = new Puri<JoinSchema, { groups: JoinRow }, JoinRow>(db, "groups")
      .leftJoin({ [alias]: "groups" }, db.raw("1 = 1") as never, undefined as never)
      .toQuery();
    expect(sql).toContain(`left join "groups" as "${alias}" on 1 = 1`);
  });
});
