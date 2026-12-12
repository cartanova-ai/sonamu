import { type Override } from "../../lib/types";
import { Input } from "./input";

type PlainDateInputProps = Override<
  React.ComponentProps<"input">,
  {
    /** 시간 없는 날짜 "YYYY-MM-DD" */
    value: string | null;
    onValueChange: (value: string | null) => void;
  }
>;
/**
 * 시간 없는 날짜(Sonamu `plainDate` 칸)를 "YYYY-MM-DD" 문자열 그대로 주고받는 입력입니다.
 * JS Date를 거치지 않으므로 시간대 때문에 날짜가 하루 밀리지 않습니다.
 */
function PlainDateInput({ value, onValueChange, ...props }: PlainDateInputProps) {
  return (
    <Input
      type="date"
      value={value ?? ""}
      onChange={(e) => onValueChange(e.target.value || null)}
      {...props}
    />
  );
}

export { PlainDateInput, type PlainDateInputProps };
