import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  extractEnumData,
  extractFieldMetaFromSchema,
} from "../src/components/ui/sonamu-filter/utils";

// Sonamu 생성 코드와 같은 모양으로 만든 enum입니다.
const ProductStatus = z.enum(["draft", "published"]).meta({ SonamuEnumId: "ProductStatus" });

const SD = (key: string) => `[${key}]`;

describe("필터 메타 읽기", () => {
  it("enum의 SonamuEnumId 메타로 라벨 키를 만듭니다", () => {
    expect(extractEnumData(ProductStatus, SD)).toEqual({
      options: ["draft", "published"],
      labels: {
        draft: "[enum.ProductStatus.draft]",
        published: "[enum.ProductStatus.published]",
      },
    });
  });

  it("서브셋 칸 메타(title·description)를 더해도 SonamuEnumId가 남습니다", () => {
    const schema = z.object({
      status: ProductStatus.meta({ title: "상태", description: "판매 상태" }),
      nullable_status: ProductStatus.nullable().meta({ title: "이전 상태" }),
    });

    const meta = extractFieldMetaFromSchema(schema, SD);

    expect(meta.status?.enumData?.labels.draft).toBe("[enum.ProductStatus.draft]");
    expect(meta.nullable_status?.enumData?.labels.published).toBe("[enum.ProductStatus.published]");
  });

  it("description만 있는 enum은 enum ID로 쓰지 않고 값을 그대로 라벨로 씁니다", () => {
    const described = z.enum(["a"]).describe("ProductStatus");

    expect(extractEnumData(described, SD)).toEqual({ options: ["a"], labels: { a: "a" } });
  });

  it("SonamuPropType 메타가 numeric인 칸은 numeric으로 봅니다", () => {
    const schema = z.object({
      price: z.string().nullable().meta({ title: "가격", SonamuPropType: "numeric" }),
    });

    expect(extractFieldMetaFromSchema(schema, SD).price?.propType).toBe("numeric");
  });

  it("SonamuPropType 메타가 plainDate인 칸은 plainDate로 봅니다", () => {
    const schema = z.object({
      order_date: z.iso.date().nullable().meta({ title: "주문일", SonamuPropType: "plainDate" }),
    });

    expect(extractFieldMetaFromSchema(schema, SD).order_date?.propType).toBe("plainDate");
  });
});
