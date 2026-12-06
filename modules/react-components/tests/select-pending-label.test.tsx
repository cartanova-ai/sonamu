import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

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

function renderAsync(props: { loading: boolean; multiple?: boolean }) {
  const items: { value: number; label: string }[] = [];
  return props.multiple
    ? renderToStaticMarkup(
        <Select
          items={items}
          async
          loading={props.loading}
          onSearch={() => undefined}
          multiple
          value={[7]}
          onValueChange={() => undefined}
        />,
      )
    : renderToStaticMarkup(
        <Select
          items={items}
          async
          loading={props.loading}
          onSearch={() => undefined}
          value={7}
          onValueChange={() => undefined}
        />,
      );
}

describe("Select async 라벨 불러오는 중", () => {
  it("단일 선택은 라벨을 불러오는 동안 id 대신 흐린 자리를 그린다", () => {
    const markup = renderAsync({ loading: true });
    expect(markup).toContain("data-label-pending");
    expect(markup).not.toMatch(/>7</);
  });

  it("다중 선택 칩도 라벨을 불러오는 동안 id 대신 흐린 자리를 그린다", () => {
    const markup = renderAsync({ loading: true, multiple: true });
    expect(markup).toContain("data-label-pending");
    expect(markup).not.toMatch(/>7</);
  });

  it("다 불러왔는데 라벨이 없으면 값을 그대로 보인다", () => {
    const markup = renderAsync({ loading: false });
    expect(markup).not.toContain("data-label-pending");
    expect(markup).toMatch(/>7</);
  });
});
