import { bootstrap, test } from "sonamu/test";
import { describe, expect, vi } from "vitest";

import { ProjectModel } from "../application/project/project.model";

bootstrap(vi);

async function setStartDates(dates: string[]) {
  const { rows } = await ProjectModel.findMany("A", { num: dates.length, orderBy: "id-desc" });
  const wdb = ProjectModel.getPuri("w");
  for (const [index, row] of rows.entries()) {
    await wdb
      .table("projects")
      .where("id", row.id)
      .update({ start_date: dates[index] ?? null });
  }
  return rows.map((row) => row.id);
}

describe("plainDate 칸", () => {
  test("PG date를 JS Date로 바꾸지 않고 'YYYY-MM-DD' 문자열 그대로 읽는다", async () => {
    const [id] = await setStartDates(["2026-12-31"]);

    const row = await ProjectModel.findById("A", id!);

    expect(row.start_date).toBe("2026-12-31");
  });

  test("원시 쿼리의 date 값도 문자열로 읽는다", async () => {
    const { rows } = await ProjectModel.getPuri("r").knex.raw<{ rows: { d: string }[] }>(
      "SELECT DATE '2026-01-01' AS d",
    );

    expect(rows[0]?.d).toBe("2026-01-01");
  });

  test("기간 필터(between·before·after)가 날짜 문자열로 동작한다", async () => {
    const ids = await setStartDates(["2026-01-01", "2026-01-15", "2026-02-01"]);

    const between = await ProjectModel.findMany("A", {
      id: ids,
      sonamuFilter: { start_date: { between: ["2026-01-01", "2026-01-31"] } },
    });
    const before = await ProjectModel.findMany("A", {
      id: ids,
      sonamuFilter: { start_date: { before: "2026-01-15" } },
    });
    const after = await ProjectModel.findMany("A", {
      id: ids,
      sonamuFilter: { start_date: { after: "2026-01-15" } },
    });

    expect(between.rows.map((row) => row.start_date).sort()).toEqual(["2026-01-01", "2026-01-15"]);
    expect(before.rows.map((row) => row.start_date)).toEqual(["2026-01-01"]);
    expect(after.rows.map((row) => row.start_date)).toEqual(["2026-02-01"]);
  });
});
