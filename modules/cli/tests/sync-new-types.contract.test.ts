import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const execFileAsync = promisify(execFile);
const cliRoot = path.resolve(import.meta.dirname, "..");

function postEntity(enums: Record<string, Record<string, string>>): string {
  return JSON.stringify({
    id: "Post",
    table: "posts",
    title: "POST",
    props: [
      { name: "id", type: "integer", title: "ID" },
      { name: "meta", type: "json", title: "메타", id: "PostMeta" },
    ],
    indexes: [],
    subsets: { A: ["id"] },
    enums: {
      PostOrderBy: { "id-desc": "ID최신순" },
      PostSearchField: { id: "ID" },
      ...enums,
    },
  });
}

const config = `
import { defineConfig } from "sonamu";

import { PostStatuses } from "./application/post/post.types";

export const statuses = PostStatuses;

export default defineConfig({
  projectName: "SyncFixture",
  api: { dir: "api", route: { prefix: "/api" } },
  i18n: { defaultLocale: "ko", supportedLocales: ["ko"] },
  sync: { targets: ["web"] },
  database: { database: "pg", defaultOptions: {} },
  logging: false,
  server: {
    apiConfig: {
      contextProvider: (defaultContext) => defaultContext,
      guardHandler: () => undefined,
    },
  },
});
`;

describe("아직 생성되지 않은 타입을 코드에서 쓰는 프로젝트의 sync", () => {
  let appRootPath: string;

  beforeEach(async () => {
    appRootPath = await realpath(await mkdtemp(path.join(os.tmpdir(), "sonamu-cli-sync-")));
    await Promise.all([
      mkdir(path.join(appRootPath, "api/src/application/post"), { recursive: true }),
      mkdir(path.join(appRootPath, "api/src/i18n"), { recursive: true }),
      mkdir(path.join(appRootPath, "web/src"), { recursive: true }),
    ]);
    await symlink(
      path.join(cliRoot, "node_modules"),
      path.join(appRootPath, "api/node_modules"),
      "dir",
    );
    await writeProject({
      "api/.env": "",
      "api/package.json": JSON.stringify({ name: "sync-fixture-api", type: "module" }),
      "api/src/sonamu.config.ts": config,
      "api/src/i18n/ko.ts": "export default {};\n",
    });
  });

  afterEach(async () => {
    await rm(appRootPath, { recursive: true, force: true });
  });

  async function writeProject(files: Record<string, string>): Promise<void> {
    await Promise.all(
      Object.entries(files).map(([filePath, content]) =>
        writeFile(path.join(appRootPath, filePath), content),
      ),
    );
  }

  async function sync(...options: string[]): Promise<{ output: string; schema: string }> {
    // vitest와 pnpm이 넣은 값이 넘어가면 임시 프로젝트가 아니라 이 패키지를 프로젝트로 잡는다.
    const {
      NODE_ENV: _nodeEnv,
      INIT_CWD: _initCwd,
      PNPM_SCRIPT_SRC_DIR: _scriptDirectory,
      ...env
    } = process.env;
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [path.join(cliRoot, "bin/sonamu.js"), "sync", ...options],
      { cwd: path.join(appRootPath, "api"), env },
    );
    const schemaPath = path.join(appRootPath, "api/src/application/sonamu.generated.ts");
    return { output: stdout + stderr, schema: await readFile(schemaPath, "utf8") };
  }

  // 설정 파일이 import하는 types.ts가 entity.json에만 있는 enum을 쓴다. 타입을 먼저 만들지 않으면 불러오다 실패한다.
  it("새 엔티티, 새 enum, 옮긴 타입 파일, 깨진 생성 파일에서도 한 번에 끝나고 최종본만 남긴다", async () => {
    await writeProject({
      "api/src/application/post/post-meta.types.ts": `
import { z } from "zod";

export const PostMeta = z.object({ tone: z.string() });
`,
      "api/src/application/post/post.entity.json": postEntity({ PostStatus: { draft: "초안" } }),
      "api/src/application/post/post.types.ts": `
import { PostStatus } from "../sonamu.generated";

export const PostStatuses = PostStatus.array();
`,
    });
    const created = await sync();
    expect(created.schema).toContain("export const PostStatus = ");
    expect(created.schema).toContain('import { PostMeta } from "./post/post-meta.types";');

    const postPath = path.join(appRootPath, "api/src/application/post");
    await rename(path.join(postPath, "post-meta.types.ts"), path.join(postPath, "meta.types.ts"));
    await writeProject({
      "api/src/application/post/post.entity.json": postEntity({ PostState: { open: "공개" } }),
      "api/src/application/post/post.types.ts": `
import { PostState } from "../sonamu.generated";

export const PostStatuses = PostState.array();
`,
    });
    const changed = await sync();
    expect(changed.schema).toContain("export const PostState = ");
    expect(changed.schema).toContain('import { PostMeta } from "./post/meta.types";');
    // 불러오기 전에 쓰는 임시본에는 빠진 이름도 남지만 최종본에는 없어야 한다.
    expect(changed.schema).not.toContain("PostStatus ");
    expect(changed.output).not.toContain("변경이 감지되었습니다");

    await writeProject({ "api/src/application/sonamu.generated.ts": "<<<<<<< HEAD\n" });
    const forced = await sync("--force");
    expect(forced.schema).toBe(changed.schema);
  }, 60_000);
});
