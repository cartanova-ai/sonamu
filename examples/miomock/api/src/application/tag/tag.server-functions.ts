import { BadRequestException } from "sonamu";

import { SD } from "../../i18n/sd.generated";

/**
 * 값이 min 이상 max 이하의 정수가 아니면 400 오류를 던진다.
 * WorkflowManager.run은 워크플로 schema를 적용하지 않으므로 등록 전에 호출부가 직접 막아야 한다.
 */
export function assertIntegerInRange(
  field: string,
  value: number,
  range: { readonly min: number; readonly max: number },
): void {
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new BadRequestException(SD("validation.range")(field, range.min, range.max));
  }
}
