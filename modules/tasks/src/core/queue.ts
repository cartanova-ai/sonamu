import { DEFAULT_QUEUE } from "../backend";

/**
 * 큐 이름을 검증하고 지정하지 않았으면 기본 큐 이름을 돌려줍니다.
 * @param queue - 검증할 큐 이름 (undefined면 기본 큐)
 * @returns 사용할 큐 이름
 * @throws {Error} 빈 문자열이거나 앞뒤 공백이 있는 큐 이름
 */
export function resolveQueueName(queue: string | undefined): string {
  if (queue === undefined) {
    return DEFAULT_QUEUE;
  }
  // 공백만 다른 큐 이름이 서로 다른 큐로 갈라지지 않도록 그대로 거부합니다.
  if (queue.length === 0 || queue.trim() !== queue) {
    throw new Error(`Invalid workflow queue name: ${JSON.stringify(queue)}`);
  }
  return queue;
}
