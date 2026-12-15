import { workflow } from "sonamu";
import { z } from "zod";

import { TAG_WORKFLOW_DEMO_LIMITS } from "./tag.types";

export const taxWorlflow = workflow({ name: "test-workflow" }, async ({ step, logger }) => {
  // 스크래핑
  await step
    .define({ name: "scrape-data" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      logger.info("Scraping completed");
    })
    .run();

  // 데이터 처리
  await step
    .define({ name: "process-data" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      logger.info("Processing completed");
    })
    .run();

  // 데이터 저장
  await step
    .define({ name: "save-data" }, async () => {
      await new Promise((resolve) => setTimeout(resolve, 10_000));
      logger.info("Saving completed");
    })
    .run();
});

// 느린 AI 작업을 가정한 워크플로(ai 큐 동시성 제한 검증용, 한도는 sonamu.config.ts의 tasks.queues.ai)
export const aiSlowWorkflow = workflow(
  {
    name: "ai-slow-workflow",
    version: "v1",
    queue: "ai",
    schema: z.object({
      label: z.string().optional(),
      delayMs: z
        .number()
        .int()
        .min(TAG_WORKFLOW_DEMO_LIMITS.delayMs.min)
        .max(TAG_WORKFLOW_DEMO_LIMITS.delayMs.max)
        .optional(),
    }),
  },
  async ({ input, step, logger }) => {
    const label = input.label ?? "ai-job";
    const delayMs = input.delayMs ?? 3_000;

    await step
      .define({ name: "prepare" }, async () => {
        logger.info("AI workflow prepare: {label}", { label });
        return { label };
      })
      .run();

    const completedAt = await step
      .define({ name: "infer" }, async () => {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        logger.info("AI workflow infer done: {label} ({delayMs}ms)", { label, delayMs });
        return new Date().toISOString();
      })
      .run();

    return { label, queue: "ai", delayMs, completedAt };
  },
);

// 빠른 알림 작업을 가정한 워크플로(notification 큐, ai 포화 시에도 독립 실행 검증용)
export const notificationWorkflow = workflow(
  {
    name: "notification-workflow",
    queue: "notification",
    schema: z.object({
      label: z.string().optional(),
    }),
  },
  async ({ input, step, logger }) => {
    const label = input.label ?? "notify-job";

    const deliveredAt = await step
      .define({ name: "deliver" }, async () => {
        logger.info("Notification delivered: {label}", { label });
        return new Date().toISOString();
      })
      .run();

    return { label, queue: "notification", deliveredAt };
  },
);
