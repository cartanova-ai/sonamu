import { type BetterAuthEntityDef } from "./types";

/**
 * better-auth 2FA (Two-Factor Authentication) 플러그인 엔티티 정의
 * https://www.better-auth.com/docs/plugins/2fa
 *
 * User 테이블에 2FA 활성화 필드를 추가하고,
 * TwoFactor 테이블을 생성하여 2FA 설정을 저장합니다.
 */
export const twoFactorEntityDef: BetterAuthEntityDef = {
  id: "2fa",
  name: "Two-Factor Authentication",
  entities: [
    {
      id: "TwoFactor",
      table: "two_factors",
      title: "2FA 설정",
      props: [
        { name: "id", type: "string", title: "ID" },
        { name: "secret", type: "string", readonly: true, title: "비밀 키" },
        { name: "backup_codes", type: "string", readonly: true, title: "백업 코드" },
        {
          name: "verified",
          type: "boolean",
          dbDefault: "true",
          readonly: true,
          title: "TOTP 검증 여부",
        },
        {
          name: "failed_verification_count",
          readonly: true,
          type: "integer",
          dbDefault: "0",
          title: "연속 검증 실패 횟수",
        },
        {
          name: "locked_until",
          type: "date",
          nullable: true,
          readonly: true,
          title: "검증 잠금 해제 일시",
        },
        { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
        { name: "updated_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "수정일시" },
        {
          type: "relation",
          name: "user",
          readonly: true,
          with: "User",
          relationType: "BelongsToOne",
          onDelete: "CASCADE",
          title: "사용자",
        },
      ],
      indexes: [{ type: "index", name: "two_factors_user_id_idx", columns: [{ name: "user_id" }] }],
      subsets: {
        // TOTP secret과 백업 코드는 subset에 넣지 않는다.
        A: ["id", "created_at", "updated_at", "user.id"],
      },
      enums: {
        TwoFactorOrderBy: { "id-desc": "ID최신순" },
        TwoFactorSearchField: { id: "ID" },
      },
    },
  ],
  additionalProps: {
    User: [
      {
        name: "two_factor_enabled",
        readonly: true,
        type: "boolean",
        nullable: true,
        title: "2FA 활성화 여부",
      },
    ],
  },
};
