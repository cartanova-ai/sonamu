import { afterEach, describe, expect, it, vi } from "vitest";

import { type EntityJson } from "../../types/types";
import { Entity } from "../entity";
import { EntityManager } from "../entity-manager";

const chatRoomJson: EntityJson = {
  id: "ChatRoom",
  table: "chat_rooms",
  props: [
    { name: "id", type: "integer", title: "ID" },
    { name: "name", type: "string", title: "이름" },
    { name: "case", type: "relation", relationType: "BelongsToOne", with: "Case", title: "케이스" },
    {
      name: "owned_cases",
      type: "relation",
      relationType: "HasMany",
      with: "Case",
      joinColumn: "owner_id",
      title: "소유 케이스",
    },
  ],
  indexes: [],
  subsets: {},
  enums: {},
};

const caseJson: EntityJson = {
  id: "Case",
  table: "cases",
  props: [
    { name: "id", type: "integer", title: "ID" },
    {
      name: "chat_room",
      type: "relation",
      relationType: "OneToOne",
      with: "ChatRoom",
      hasJoinColumn: false,
      nullable: true,
      title: "채팅방",
    },
    {
      name: "owner",
      type: "relation",
      relationType: "BelongsToOne",
      with: "ChatRoom",
      title: "소유 채팅방",
    },
  ],
  indexes: [],
  subsets: {},
  enums: {},
};

describe("Entity.resolveSubsetQuery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function setup() {
    const chatRoom = new Entity(chatRoomJson);
    const caseEntity = new Entity(caseJson);
    vi.spyOn(EntityManager, "get").mockImplementation((id: string) =>
      id === "ChatRoom" ? chatRoom : caseEntity,
    );
    return caseEntity;
  }

  it("조인 컬럼 없는 역방향 OneToOne의 id 단독 조회는 존재하지 않는 FK 컬럼 대신 JOIN으로 id를 선택한다", () => {
    const result = setup().resolveSubsetQuery("", ["chat_room.id"]);

    expect(result.select).toEqual(["chat_room.id as chat_room__id"]);
    expect(result.select.join(" ")).not.toContain("cases.chat_room_id");
    expect(result.joins).toEqual([
      {
        as: "chat_room",
        join: "outer",
        table: "chat_rooms",
        from: "cases.id",
        to: "chat_room.case_id",
      },
    ]);
  });

  it("BelongsToOne의 id 단독 조회는 기존처럼 FK 컬럼만 선택한다", () => {
    const result = setup().resolveSubsetQuery("", ["owner.id"]);

    expect(result.select).toEqual(["cases.owner_id"]);
    expect(result.joins).toEqual([]);
  });

  it("JOIN으로 붙는 관계 그룹에 id가 없으면 계산된 internal id로 넣고 subsetsInternal에는 쓰지 않는다", () => {
    const caseEntity = setup();
    caseEntity.subsets = {
      A: ["id", "owner.name", "owner.case.id", "chat_room.id"],
      B: ["owner.id", "owner.name"],
    };
    caseEntity.subsetsInternal = { A: [], B: [] };

    expect(caseEntity.getSubsetAutoInternalFields("A")).toEqual(["owner.id"]);
    expect(caseEntity.getSubsetFieldsForQuery("A")).toContain("owner.id");
    expect(caseEntity.getSubsetAutoInternalFields("B")).toEqual([]);
    expect(caseEntity.subsetsInternal).toEqual({ A: [], B: [] });
  });

  it("로더 부모 줄에는 refId 칸을, 로더 줄의 관계 그룹에는 id를 넣는다", () => {
    const caseEntity = setup();
    const chatRoom = EntityManager.get("ChatRoom");
    chatRoom.subsets = { A: ["name", "owned_cases.owner.name"] };
    chatRoom.subsetsInternal = { A: [] };
    caseEntity.subsets = { A: ["owner.owned_cases.id"] };
    caseEntity.subsetsInternal = { A: [] };

    expect(chatRoom.getSubsetAutoInternalFields("A")).toEqual(["id", "owned_cases.owner.id"]);
    // 로더가 owner__id로 자식을 붙이므로 owner 그룹의 id 하나로 둘 다 충족합니다.
    expect(caseEntity.getSubsetAutoInternalFields("A")).toEqual(["owner.id"]);
  });
});

describe("Entity.fieldExprsToPropNodes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("관계의 id만 고르면 FK 칸이 관계의 제목·설명을 이어받는다", () => {
    const chatRoom = new Entity(chatRoomJson);
    const caseEntity = new Entity({
      ...caseJson,
      props: caseJson.props.map((prop) =>
        prop.name === "owner" ? { ...prop, description: "케이스를 가진 채팅방" } : prop,
      ),
    });
    vi.spyOn(EntityManager, "get").mockImplementation((id: string) =>
      id === "ChatRoom" ? chatRoom : caseEntity,
    );

    const [node] = caseEntity.fieldExprsToPropNodes(["owner.id"]);

    expect(node?.prop).toMatchObject({
      name: "owner_id",
      type: "integer",
      title: "소유 채팅방",
      description: "케이스를 가진 채팅방",
    });
  });
});
