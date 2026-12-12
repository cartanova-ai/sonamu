import { describe, expect, it, vi } from "vitest";

import { PlainDateInput } from "../src/components/ui/plain-date-input";

// oxlint-disable-next-line anti-slop/no-module-mocking -- PlainDateInput 본체만 격리해 앱 Vite 플러그인의 패키지 자동 설치를 막습니다.
vi.mock("../src/components/ui/input", () => ({
  Input: () => null,
}));

function renderPlainDateInput(value: string | null) {
  const changedValues: Array<string | null> = [];
  const element = PlainDateInput({
    value,
    onValueChange: (changedValue) => changedValues.push(changedValue),
  });
  const changeValue = (next: string) => element.props.onChange({ target: { value: next } });

  return { element, changedValues, changeValue };
}

describe("PlainDateInput", () => {
  it("날짜 문자열을 그대로 보여주고 그대로 돌려줍니다", () => {
    const { element, changedValues, changeValue } = renderPlainDateInput("2026-12-31");

    expect(element.props.type).toBe("date");
    expect(element.props.value).toBe("2026-12-31");
    changeValue("2027-01-01");
    expect(changedValues).toEqual(["2027-01-01"]);
  });

  it("빈 값은 빈 칸으로 보여주고, 지우면 null을 돌려줍니다", () => {
    const { element, changedValues, changeValue } = renderPlainDateInput(null);

    expect(element.props.value).toBe("");
    changeValue("");
    expect(changedValues).toEqual([null]);
  });
});
