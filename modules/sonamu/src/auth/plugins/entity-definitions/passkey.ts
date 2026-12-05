import { type BetterAuthEntityDef } from "./types";

/**
 * better-auth Passkey 플러그인 엔티티 정의
 * https://www.better-auth.com/docs/plugins/passkey
 *
 * WebAuthn/FIDO2 기반 패스키 인증을 지원합니다.
 * Passkey 테이블을 생성하여 사용자의 패스키 정보를 저장합니다.
 */
export const passkeyEntityDef: BetterAuthEntityDef = {
  id: "passkey",
  name: "Passkey",
  entities: [
    {
      id: "Passkey",
      table: "passkeys",
      title: "패스키",
      props: [
        { name: "id", type: "string", title: "ID" },
        { name: "name", type: "string", nullable: true, title: "패스키 이름" },
        { name: "public_key", type: "string", readonly: true, title: "공개키" },
        { name: "credential_id", type: "string", readonly: true, title: "자격 증명 ID" },
        { name: "counter", type: "integer", readonly: true, title: "카운터" },
        { name: "device_type", type: "string", readonly: true, title: "장치 유형" },
        { name: "backed_up", type: "boolean", readonly: true, title: "백업 여부" },
        { name: "transports", type: "string", nullable: true, readonly: true, title: "전송 방식" },
        { name: "aaguid", type: "string", nullable: true, readonly: true, title: "AAGUID" },
        { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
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
      indexes: [
        { type: "index", name: "passkeys_user_id_idx", columns: [{ name: "user_id" }] },
        { type: "index", name: "passkeys_credential_id_idx", columns: [{ name: "credential_id" }] },
      ],
      subsets: {
        A: [
          "id",
          "name",
          "public_key",
          "credential_id",
          "counter",
          "device_type",
          "backed_up",
          "transports",
          "aaguid",
          "created_at",
          "user.id",
        ],
      },
      enums: {
        PasskeyOrderBy: { "id-desc": "ID최신순", "created_at-desc": "생성일최신순" },
        PasskeySearchField: { id: "ID", name: "이름" },
      },
    },
  ],
  additionalProps: {},
};
