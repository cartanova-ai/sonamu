import { type BetterAuthEntityDef } from "./types";

/**
 * better-auth API Key 플러그인 엔티티 정의
 * https://www.better-auth.com/docs/plugins/api-key
 *
 * API 키 인증을 지원합니다.
 */
export const apiKeyEntityDef: BetterAuthEntityDef = {
  id: "api-key",
  name: "API Key",
  entities: [
    {
      id: "ApiKey",
      table: "api_keys",
      title: "API 키",
      props: [
        { name: "id", type: "string", title: "ID" },
        { name: "key", type: "string", readonly: true, title: "해시된 API 키" },
        { name: "start", type: "string", nullable: true, readonly: true, title: "키 시작 문자열" },
        { name: "prefix", type: "string", nullable: true, readonly: true, title: "키 접두사" },
        { name: "name", type: "string", nullable: true, title: "키 이름" },
        {
          name: "remaining",
          type: "integer",
          nullable: true,
          readonly: true,
          title: "남은 요청 수",
        },
        {
          name: "last_request",
          type: "date",
          nullable: true,
          readonly: true,
          title: "마지막 요청 시간",
        },
        { name: "request_count", type: "integer", readonly: true, title: "요청 횟수" },
        {
          name: "rate_limit_enabled",
          type: "boolean",
          readonly: true,
          title: "Rate Limit 활성화 여부",
        },
        {
          name: "rate_limit_time_window",
          readonly: true,
          type: "integer",
          nullable: true,
          title: "Rate Limit 시간 창 (ms)",
        },
        {
          name: "rate_limit_max",
          readonly: true,
          type: "integer",
          nullable: true,
          title: "Rate Limit 최대 요청 수",
        },
        {
          name: "refill_interval",
          type: "integer",
          nullable: true,
          readonly: true,
          title: "리필 간격 (ms)",
        },
        {
          name: "refill_amount",
          type: "integer",
          nullable: true,
          readonly: true,
          title: "리필 양",
        },
        {
          name: "last_refill_at",
          type: "date",
          nullable: true,
          readonly: true,
          title: "마지막 리필 시간",
        },
        { name: "expires_at", type: "date", nullable: true, readonly: true, title: "만료일시" },
        { name: "enabled", type: "boolean", readonly: true, title: "활성화 여부" },
        { name: "permissions", type: "string", nullable: true, readonly: true, title: "권한" },
        { name: "metadata", type: "string", nullable: true, title: "메타데이터 (JSON)" },
        { name: "reference_id", type: "string", readonly: true, title: "참조 대상 ID" },
        {
          name: "config_id",
          type: "string",
          dbDefault: "'default'",
          readonly: true,
          title: "설정 ID",
        },
        { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
        { name: "updated_at", type: "date", nullable: true, title: "수정일시" },
      ],
      indexes: [
        { type: "index", name: "api_keys_reference_id_idx", columns: [{ name: "reference_id" }] },
        { type: "unique", name: "api_keys_key_unique", columns: [{ name: "key" }] },
      ],
      subsets: {
        // 해시된 API 키(key)는 subset에 넣지 않는다.
        A: [
          "id",
          "start",
          "prefix",
          "name",
          "remaining",
          "last_request",
          "request_count",
          "rate_limit_enabled",
          "rate_limit_time_window",
          "rate_limit_max",
          "refill_interval",
          "refill_amount",
          "last_refill_at",
          "expires_at",
          "enabled",
          "permissions",
          "metadata",
          "created_at",
          "updated_at",
          "reference_id",
          "config_id",
        ],
      },
      enums: {
        ApiKeyOrderBy: { "id-desc": "ID최신순", "created_at-desc": "생성일최신순" },
        ApiKeySearchField: { id: "ID", name: "이름" },
      },
    },
  ],
  additionalProps: {},
};
