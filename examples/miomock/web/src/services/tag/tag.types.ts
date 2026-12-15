/**
 * @generated
 * API에서 동기화된 파일입니다. 직접 수정하지 마세요.
 */

import { type z } from "zod";

import { TagBaseListParams, TagBaseSchema } from "../sonamu.generated";

// Tag - ListParams
export const TagListParams = TagBaseListParams;
export type TagListParams = z.infer<typeof TagListParams>;

// Tag - SaveParams
export const TagSaveParams = TagBaseSchema.partial({
  id: true,
  created_at: true,
  name_ko: true,
  name_en: true,
});
export type TagSaveParams = z.infer<typeof TagSaveParams>;

/**
 * 워크플로 데모 API가 받는 정수 입력의 허용 범위(양끝 포함).
 * 서버는 큐에 넣기 전에 이 범위로 검증하고, 웹 입력의 min/max도 같은 값을 쓴다.
 */
export const TAG_WORKFLOW_DEMO_LIMITS = {
  count: { min: 0, max: 20 },
  delayMs: { min: 100, max: 60_000 },
} as const;
