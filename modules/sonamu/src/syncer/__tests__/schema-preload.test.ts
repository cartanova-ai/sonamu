import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { Sonamu } from "../../api/sonamu";
import { EntityManager } from "../../entity/entity-manager";
import { placeholderTypeToZodCode, zodTypeToZodCode } from "../../template/zod-converter";
import { type AbsolutePath } from "../../utils/path-utils";
import { hasChangedSchemaSources } from "../checksum";
import { preloadSchemas } from "../schema-preload";

function toAbsolutePath(filePath: string): AbsolutePath {
  if (!path.isAbsolute(filePath)) {
    throw new Error(`절대 경로가 필요합니다: ${filePath}`);
  }
  // SAFETY: path.isAbsolute 검사로 AbsolutePath 계약을 확인했다.
  return filePath as AbsolutePath;
}

type TestEntity = {
  id: string;
  table: string;
  title: string;
  props: { name: string; type: string; title: string; id?: string }[];
  indexes: never[];
  subsets: Record<string, string[]>;
  enums: Record<string, Record<string, string>>;
};

const postEntity: TestEntity = {
  id: "Post",
  table: "posts",
  title: "POST",
  props: [
    { name: "id", type: "integer", title: "ID" },
    { name: "meta", type: "json", title: "메타", id: "PostMeta" },
  ],
  indexes: [],
  subsets: { A: ["id", "meta"] },
  enums: {
    PostOrderBy: { "id-desc": "ID최신순" },
    PostSearchField: { id: "ID" },
  },
};

describe("프로젝트 코드를 불러오기 전에 맞추는 스키마 생성물", () => {
  let sonamuSnapshot: ReturnType<typeof Sonamu.captureTestingSnapshot>;
  let appRootPath: string;
  let applicationPath: string;

  beforeEach(async () => {
    sonamuSnapshot = Sonamu.captureTestingSnapshot();
    appRootPath = await mkdtemp(path.join(os.tmpdir(), "sonamu-schema-preload-"));
    Sonamu.apiRootPath = toAbsolutePath(path.join(appRootPath, "api"));
    applicationPath = path.join(Sonamu.apiRootPath, "src/application");
    await writeTypes("post/post.types.ts", "");
  });

  afterEach(async () => {
    EntityManager.clear();
    Sonamu.restoreTestingSnapshot(sonamuSnapshot);
    await rm(appRootPath, { recursive: true, force: true });
  });

  async function writeSource(filePath: string, content: string): Promise<void> {
    const absolutePath = path.join(applicationPath, filePath);
    await mkdir(path.dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, content);
  }

  async function writeEntity(entity: TestEntity): Promise<void> {
    await writeSource("post/post.entity.json", JSON.stringify(entity, null, 2));
  }

  /** 갱신하는 동안 프로젝트 코드를 실행하면 안 되므로 import되는 즉시 실패하는 파일로 만든다. */
  async function writeTypes(filePath: string, content: string): Promise<void> {
    await writeSource(filePath, `throw new Error("types 모듈을 import했습니다");\n${content}`);
  }

  async function preloadWith(previousSchema: string): Promise<string> {
    const schemaPath = path.join(applicationPath, "sonamu.generated.ts");
    await writeFile(schemaPath, previousSchema);
    await preloadSchemas();
    return readFile(schemaPath, "utf8");
  }

  it("설정과 types 모듈 없이 entity.json에 새로 생긴 이름을 만든다", async () => {
    await writeEntity({
      ...postEntity,
      enums: { ...postEntity.enums, PostStatus: { draft: "초안" } },
    });

    const schema = await preloadWith("");
    const ssoSchema = await readFile(path.join(applicationPath, "sonamu.generated.sso.ts"), "utf8");

    expect(schema).toContain("export const PostStatus = ");
    expect(schema).toContain("export const PostBaseSchema = ");
    expect(ssoSchema).toContain("export const postSubsetQueries = ");
  });

  it("엔티티의 types 모듈에 정의한 타입은 기존 정의를 재사용하고, 처음 쓰면 이름만 단 z.unknown()으로 둔다", async () => {
    await writeEntity({
      ...postEntity,
      props: [...postEntity.props, { name: "stats", type: "json", title: "통계", id: "PostStats" }],
    });
    await writeTypes(
      "post/post.types.ts",
      "export const PostMeta = z.object({});\nexport const PostStats = z.object({});",
    );

    const schema = await preloadWith(`
import { SonamuFileSchema } from "sonamu";
import { z } from "zod";

const PostMeta = z.object({ cover: SonamuFileSchema });
type PostMeta = z.infer<typeof PostMeta>;
`);

    expect(schema).toContain("const PostMeta = z.object({ cover: SonamuFileSchema });");
    expect(schema).toMatch(/import \{[^}]*SonamuFileSchema[^}]*\} from "sonamu";/);
    expect(schema).toContain('const PostStats = z.unknown().meta({ SonamuType: "PostStats" });');
  });

  it("기존 파일이 import하던 타입은 그 파일에 아직 있으면 그대로 import하고, 없으면 자리표시자로 둔다", async () => {
    await writeEntity({
      ...postEntity,
      props: [...postEntity.props, { name: "stats", type: "json", title: "통계", id: "PostStats" }],
    });
    await writeTypes("post/post-meta.types.ts", "export const PostMeta = z.object({});");
    await writeTypes("post/post-stats.types.ts", "export const RenamedStats = z.object({});");

    const schema = await preloadWith(`
import { z } from "zod";

import { PostMeta } from "./post/post-meta.types";
import { PostStats } from "./post/post-stats.types";

export const PostBaseSchema = z.object({ meta: PostMeta, stats: PostStats });
`);

    expect(schema).toContain('import { PostMeta } from "./post/post-meta.types";');
    expect(schema).toContain('const PostStats = z.unknown().meta({ SonamuType: "PostStats" });');
    expect(schema).not.toContain("post-stats.types");
  });

  it("entity.json에서 빠진 선언은 코드가 아직 쓸 수 있도록 필요한 import와 함께 남긴다", async () => {
    await writeEntity(postEntity);
    await writeTypes("common/common.types.ts", "export const RemovedMeta = z.object({});");

    const schema = await preloadWith(`
import { zArrayable } from "sonamu";
import { z } from "zod";

import { RemovedMeta, UnusedMeta } from "./common/common.types";
import { DeletedMeta } from "./deleted/deleted.types";

export const RemovedStatus = z.enum(["on"]);
export type RemovedStatus = z.infer<typeof RemovedStatus>;
export const RemovedBaseSchema = z.object({ meta: RemovedMeta, deleted: DeletedMeta });
`);

    expect(schema).toContain('export const RemovedStatus = z.enum(["on"]);');
    expect(schema).toContain("export type RemovedStatus = z.infer<typeof RemovedStatus>;");
    expect(schema).toContain('import { RemovedMeta } from "./common/common.types";');
    expect(schema).toContain("const DeletedMeta = z.unknown()");
    expect(schema).not.toContain("./deleted/deleted.types");
    // 쓰지 않는 이름까지 import하면 그 타입도 지워졌을 때 불러오기에 실패한다.
    expect(schema).not.toContain("UnusedMeta");
  });

  it("병합 충돌로 문법이 깨진 파일은 처음부터 다시 만든다", async () => {
    await writeEntity(postEntity);

    const schema = await preloadWith(`
<<<<<<< HEAD
export const Mine = z.enum(["a"]);
=======
export const Theirs = z.enum(["b"]);
>>>>>>> branch
`);

    expect(schema).toContain("export const PostBaseSchema = ");
    expect(schema).not.toMatch(/<<<<<<<|=======|>>>>>>>/);
  });

  it("기존 파일이 이미 entity.json과 맞으면 건드리지 않는다", async () => {
    await writeEntity(postEntity);
    const [, ...lines] = (await preloadWith("")).split("\n");
    const upToDateSchema = lines.join("\n");

    await expect(preloadWith(upToDateSchema)).resolves.toBe(upToDateSchema);
  });

  it("자리표시자는 최종 생성물에서 types 모듈의 실제 타입으로 바뀐다", async () => {
    EntityManager.typeSchemas.set("PostMeta", z.object({ tone: z.string() }));
    expect(placeholderTypeToZodCode("PostMeta")).toBe(
      'z.unknown().meta({ SonamuType: "PostMeta" })',
    );
    const placeholder = z.unknown().meta({ SonamuType: "PostMeta" });

    const code = zodTypeToZodCode(z.object({ meta: placeholder.nullable() }));

    expect(code.replaceAll(/\s+/g, " ")).toBe(
      "z.object({ meta: z.object({ tone: z.string(), }).nullable(), })",
    );

    // 실제 정의도 같은 표식을 단 z.unknown()이면 자기 자신을 다시 찾지 않고 끝나야 한다.
    EntityManager.typeSchemas.set("PostMeta", placeholder);
    expect(zodTypeToZodCode(placeholder)).toBe("z.unknown()");
  });

  it("마지막 sync 이후 entity.json이나 types.ts가 추가되거나 바뀐 경우만 변경으로 본다", async () => {
    await writeEntity(postEntity);
    await expect(hasChangedSchemaSources()).resolves.toBe(true);

    const sourcePaths = ["post/post.entity.json", "post/post.types.ts"].map((filePath) =>
      path.join(applicationPath, filePath),
    );
    const checksums = await Promise.all(
      sourcePaths.map(async (sourcePath) => ({
        path: path.relative(appRootPath, sourcePath),
        checksum: createHash("sha1")
          .update(await readFile(sourcePath))
          .digest("hex"),
      })),
    );
    await writeFile(path.join(Sonamu.apiRootPath, "sonamu.lock"), JSON.stringify(checksums));
    await expect(hasChangedSchemaSources()).resolves.toBe(false);

    await writeEntity({ ...postEntity, title: "글" });
    await expect(hasChangedSchemaSources()).resolves.toBe(true);

    await writeEntity(postEntity);
    await writeTypes("post/post.types.ts", "export const PostMeta = z.object({});");
    await expect(hasChangedSchemaSources()).resolves.toBe(true);
  });
});
