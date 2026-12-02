import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ScrollArea } from "../src/components/ui/scroll-area";
import { Select } from "../src/components/ui/select/select";

// oxlint-disable-next-line anti-slop/no-module-mocking -- unplugin-icons 가상 모듈은 테스트 Vite 설정에 없으므로 표식 있는 svg로 대신합니다.
vi.mock("~icons/lucide/x-circle", () => ({ default: () => <svg data-icon="x-circle" /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 위와 같은 이유입니다.
vi.mock("~icons/lucide/x", () => ({ default: () => <svg /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 위와 같은 이유입니다.
vi.mock("~icons/lucide/check", () => ({ default: () => <svg /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 위와 같은 이유입니다.
vi.mock("~icons/lucide/chevron-down", () => ({ default: () => <svg /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 위와 같은 이유입니다.
vi.mock("~icons/lucide/loader2", () => ({ default: () => <svg /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 위와 같은 이유입니다.
vi.mock("~icons/lucide/loader-2", () => ({ default: () => <svg /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 위와 같은 이유입니다.
vi.mock("~icons/lucide/search", () => ({ default: () => <svg /> }));
// oxlint-disable-next-line anti-slop/no-module-mocking -- 테스트 Vite 설정에 @ 별칭이 없어 번역 맥락만 대신합니다.
vi.mock("@/contexts", () => ({ useSonamuBaseContext: () => ({ SD: (key: string) => key }) }));

function countChipX(isRemovable?: (value: string) => boolean) {
  const markup = renderToStaticMarkup(
    <Select
      items={["a", "b", "c"]}
      multiple
      value={["a", "b"]}
      onValueChange={() => undefined}
      isRemovable={isRemovable}
    />,
  );
  return markup.split('data-icon="x-circle"').length - 1;
}

describe("Select 다중 선택 isRemovable", () => {
  it("isRemovable이 없으면 모든 칩에 X를 그린다", () => {
    expect(countChipX()).toBe(2);
  });

  it("false를 돌려준 값의 칩에는 X를 그리지 않는다", () => {
    expect(countChipX((value) => value !== "a")).toBe(1);
  });
});

describe("ScrollArea viewportProps", () => {
  it("viewport 요소에 속성을 넘기고 기본 className을 유지한다", () => {
    const markup = renderToStaticMarkup(
      <ScrollArea viewportProps={{ "data-scroll-root": "1", className: "pb-4" }}>내용</ScrollArea>,
    );

    const viewport = markup.match(/<div[^>]*data-scroll-root="1"[^>]*>/)?.[0];

    expect(viewport).toContain("data-radix-scroll-area-viewport");
    expect(viewport).toContain('class="h-full w-full rounded-[inherit] pb-4"');
  });
});
