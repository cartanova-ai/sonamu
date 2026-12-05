import { type BetterAuthOptions } from "better-auth";

import { type EntityJson } from "../types/types";

/**
 * better-auth v1 엔티티 정의
 * https://www.better-auth.com/
 *
 * Sonamu 규칙:
 * - 테이블명: 복수형 (users, sessions, accounts, verifications)
 * - 컬럼명: snake_case (email_verified, created_at, user_id 등)
 */
export const betterAuthV1: EntityJson[] = [
  // User 엔티티
  {
    id: "User",
    table: "users",
    title: "사용자",
    props: [
      {
        name: "id",
        type: "string",
        title: "ID",
        cone: {
          fixtureCompanions: [
            {
              entity: "Account",
              overrides: {
                provider_id: "credential",
                account_id: "{{email}}",
                password: "{{email}}",
              },
            },
          ],
        },
      },
      { name: "name", type: "string", title: "이름" },
      { name: "email", type: "string", title: "이메일" },
      { name: "email_verified", type: "boolean", readonly: true, title: "이메일 인증 여부" },
      { name: "image", type: "string", nullable: true, title: "프로필 이미지" },
      { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
      { name: "updated_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "수정일시" },
    ],
    indexes: [{ type: "unique", name: "users_email_unique", columns: [{ name: "email" }] }],
    subsets: {
      A: ["id", "name", "email", "email_verified", "image", "created_at", "updated_at"],
    },
    enums: { UserOrderBy: { "id-desc": "ID최신순" }, UserSearchField: { id: "ID" } },
  },

  // Session 엔티티
  {
    id: "Session",
    table: "sessions",
    title: "세션",
    props: [
      { name: "id", type: "string", title: "ID" },
      { name: "expires_at", type: "date", readonly: true, title: "만료일시" },
      { name: "token", type: "string", readonly: true, title: "토큰" },
      { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
      { name: "updated_at", type: "date", title: "수정일시" },
      { name: "ip_address", type: "string", nullable: true, readonly: true, title: "IP 주소" },
      { name: "user_agent", type: "string", nullable: true, readonly: true, title: "User Agent" },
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
      { type: "unique", name: "sessions_token_unique", columns: [{ name: "token" }] },
      { type: "index", name: "sessions_user_id_idx", columns: [{ name: "user_id" }] },
    ],
    subsets: {
      // 세션 토큰(token)은 API 응답으로 나가면 세션 탈취로 이어지므로 subset에 넣지 않는다.
      A: ["id", "expires_at", "created_at", "updated_at", "ip_address", "user_agent", "user.id"],
    },
    enums: { SessionOrderBy: { "id-desc": "ID최신순" }, SessionSearchField: { id: "ID" } },
  },

  // Account 엔티티
  {
    id: "Account",
    table: "accounts",
    title: "계정",
    props: [
      { name: "id", type: "string", title: "ID" },
      { name: "account_id", type: "string", readonly: true, title: "계정 ID" },
      { name: "provider_id", type: "string", readonly: true, title: "제공자 ID" },
      {
        type: "relation",
        name: "user",
        readonly: true,
        with: "User",
        relationType: "BelongsToOne",
        onDelete: "CASCADE",
        title: "사용자",
      },
      {
        name: "access_token",
        type: "string",
        nullable: true,
        readonly: true,
        title: "액세스 토큰",
      },
      {
        name: "refresh_token",
        type: "string",
        nullable: true,
        readonly: true,
        title: "리프레시 토큰",
      },
      { name: "id_token", type: "string", nullable: true, readonly: true, title: "ID 토큰" },
      {
        name: "access_token_expires_at",
        readonly: true,
        type: "date",
        nullable: true,
        title: "액세스 토큰 만료일시",
      },
      {
        name: "refresh_token_expires_at",
        readonly: true,
        type: "date",
        nullable: true,
        title: "리프레시 토큰 만료일시",
      },
      { name: "scope", type: "string", nullable: true, readonly: true, title: "스코프" },
      { name: "password", type: "string", nullable: true, readonly: true, title: "비밀번호" },
      { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
      { name: "updated_at", type: "date", title: "수정일시" },
    ],
    indexes: [{ type: "index", name: "accounts_user_id_idx", columns: [{ name: "user_id" }] }],
    subsets: {
      // 비밀번호 해시와 OAuth 토큰(access/refresh/id_token)은 subset에 넣지 않는다.
      A: [
        "id",
        "account_id",
        "provider_id",
        "user.id",
        "access_token_expires_at",
        "refresh_token_expires_at",
        "scope",
        "created_at",
        "updated_at",
      ],
    },
    enums: { AccountOrderBy: { "id-desc": "ID최신순" }, AccountSearchField: { id: "ID" } },
  },

  // Verification 엔티티
  {
    id: "Verification",
    table: "verifications",
    title: "인증",
    props: [
      { name: "id", type: "string", title: "ID" },
      { name: "identifier", type: "string", readonly: true, title: "식별자" },
      { name: "value", type: "string", readonly: true, title: "값" },
      { name: "expires_at", type: "date", readonly: true, title: "만료일시" },
      { name: "created_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "생성일시" },
      { name: "updated_at", type: "date", dbDefault: "CURRENT_TIMESTAMP", title: "수정일시" },
    ],
    indexes: [
      { type: "index", name: "verifications_identifier_idx", columns: [{ name: "identifier" }] },
    ],
    subsets: {
      // 인증 값(value)은 OTP·재설정 토큰 등을 담으므로 subset에 넣지 않는다.
      A: ["id", "identifier", "expires_at", "created_at", "updated_at"],
    },
    enums: {
      VerificationOrderBy: { "id-desc": "ID최신순" },
      VerificationSearchField: { id: "ID" },
    },
  },
];

/**
 * better-auth 기본 필드 매핑 (camelCase → snake_case)
 * 기본 4개 엔티티(User, Session, Account, Verification)의 필드 매핑입니다.
 */
export const BASE_FIELD_MAPPINGS: BetterAuthOptions = {
  user: {
    modelName: "users",
    fields: {
      emailVerified: "email_verified",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  session: {
    modelName: "sessions",
    fields: {
      expiresAt: "expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
      ipAddress: "ip_address",
      userAgent: "user_agent",
      userId: "user_id",
    },
  },
  account: {
    modelName: "accounts",
    fields: {
      accountId: "account_id",
      providerId: "provider_id",
      userId: "user_id",
      accessToken: "access_token",
      refreshToken: "refresh_token",
      idToken: "id_token",
      accessTokenExpiresAt: "access_token_expires_at",
      refreshTokenExpiresAt: "refresh_token_expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
  verification: {
    modelName: "verifications",
    fields: {
      expiresAt: "expires_at",
      createdAt: "created_at",
      updatedAt: "updated_at",
    },
  },
};
