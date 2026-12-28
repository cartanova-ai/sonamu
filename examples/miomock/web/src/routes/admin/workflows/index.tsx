import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  Input,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@sonamu-kit/react-components/components";
import { createFileRoute } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import ExternalLinkIcon from "~icons/lucide/external-link";
import LayersIcon from "~icons/lucide/layers";
import PlayIcon from "~icons/lucide/play";
import RefreshCwIcon from "~icons/lucide/refresh-cw";
import TrashIcon from "~icons/lucide/trash-2";

import { TagService } from "@/services/services.generated";
import { TAG_WORKFLOW_DEMO_LIMITS } from "@/services/tag/tag.types";

export const Route = createFileRoute("/admin/workflows/")({
  head: () => ({
    meta: [
      { title: "Workflow Test" },
      { name: "description", content: "큐별 워크플로 실행과 Sonamu UI 확인용 테스트 페이지" },
    ],
  }),
  component: WorkflowTestPage,
});

type EnqueuedRun = {
  id: string;
  workflowName: string;
  version: string | null;
  queue: string;
  enqueuedAt: string;
  note: string;
};

type SingleWorkflowPreset = {
  key: string;
  title: string;
  description: string;
  workflowName: string;
  version: string | null;
  queue?: string;
  label?: string;
  delayMs?: number;
  badgeText: string;
};

const WORKFLOW_PRESETS: SingleWorkflowPreset[] = [
  {
    key: "ai-slow",
    title: "ai-slow-workflow (v1)",
    description: "ai 큐에 4초 지연 워크플로 1건 등록",
    workflowName: "ai-slow-workflow",
    version: "v1",
    label: "single-ai",
    delayMs: 4_000,
    badgeText: "queue: ai",
  },
  {
    key: "notification",
    title: "notification-workflow",
    description: "notification 큐에 빠른 알림 워크플로 1건 등록",
    workflowName: "notification-workflow",
    version: null,
    label: "single-notify",
    badgeText: "queue: notification",
  },
  {
    key: "find-all-users",
    title: "find-all-users",
    description: "default 큐에 사용자 조회 및 1초 sleep 워크플로 1건 등록",
    workflowName: "find-all-users",
    version: null,
    badgeText: "queue: default",
  },
  {
    key: "test-workflow",
    title: "test-workflow",
    description: "default 큐에 3단계(약 30초) 장기 워크플로 1건 등록",
    workflowName: "test-workflow",
    version: null,
    badgeText: "queue: default (30s)",
  },
  {
    key: "unregistered-version",
    title: "미등록 버전 (SON-788 확인)",
    description: "ai-slow-workflow v99를 등록해 실패 없이 pending 대기 유지 확인",
    workflowName: "ai-slow-workflow",
    version: "v99",
    queue: "ai",
    label: "unregistered-v99",
    badgeText: "v99 / queue: ai",
  },
  {
    key: "queue-override",
    title: "호출 시 큐 오버라이드",
    description: "notification-workflow를 호출 시 default 큐로 오버라이드해 등록",
    workflowName: "notification-workflow",
    version: null,
    queue: "default",
    label: "override-to-default",
    badgeText: "override -> default",
  },
];

function WorkflowTestPage() {
  const { data: status, isLoading, error, refetch } = TagService.useWorkflowStatus();
  const [aiCount, setAiCount] = useState("3");
  const [notificationCount, setNotificationCount] = useState("3");
  const [aiDelayMs, setAiDelayMs] = useState("4000");
  const [runningKey, setRunningKey] = useState<string | null>(null);
  const [lastError, setLastError] = useState<string | null>(null);
  const [enqueuedRuns, setEnqueuedRuns] = useState<EnqueuedRun[]>([]);

  // 하드코딩된 수치가 설정과 어긋나지 않도록 현재 프로세스의 큐 설정에서 동시성을 읽는다.
  const concurrencyLabel = (queueName: string) => {
    const concurrency = status?.queues.find((q) => q.name === queueName)?.concurrency;
    return concurrency === undefined ? "동시성 미확인" : `동시성 ${concurrency}`;
  };

  // 빈 값, 범위 밖, 소수 입력은 form의 required/min/max/step 검증이 제출 전에 막으므로 값을 보정하지 않는다.
  const handleRunQueueDemo = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const parsedAiCount = Number(aiCount);
    const parsedNotificationCount = Number(notificationCount);
    const parsedAiDelayMs = Number(aiDelayMs);

    setRunningKey("queue-demo");
    setLastError(null);
    try {
      const result = await TagService.runQueueDemo(
        parsedAiCount,
        parsedNotificationCount,
        parsedAiDelayMs,
      );
      const enqueuedAt = new Date().toLocaleTimeString();
      setEnqueuedRuns((prev) => [
        ...result.runs.map((run) => ({
          ...run,
          enqueuedAt,
          note: "일괄 데모",
        })),
        ...prev,
      ]);
    } catch (err) {
      setLastError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningKey(null);
    }
  };

  const handleRunPreset = async (preset: SingleWorkflowPreset) => {
    setRunningKey(preset.key);
    setLastError(null);
    try {
      const run = await TagService.runSingleWorkflow(
        preset.workflowName,
        preset.version,
        preset.queue,
        preset.label,
        preset.delayMs,
      );
      setEnqueuedRuns((prev) => [
        {
          ...run,
          enqueuedAt: new Date().toLocaleTimeString(),
          note: preset.title,
        },
        ...prev,
      ]);
    } catch (err) {
      setLastError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunningKey(null);
    }
  };

  return (
    <div className="flex-1 overflow-auto">
      <div className="max-w-[1400px] mx-auto p-8 space-y-6">
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div className="flex items-center gap-2">
            <LayersIcon className="h-5 w-5" />
            <span className="text-lg font-semibold">워크플로 큐 테스트</span>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCwIcon />}
              onClick={() => void refetch()}
            >
              설정 새로고침
            </Button>
            <a
              href="/sonamu-ui/tasks"
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1.5 rounded-md bg-slate-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-slate-800 no-underline"
            >
              <span>Sonamu UI Tasks 열기</span>
              <ExternalLinkIcon className="h-3.5 w-3.5" />
            </a>
          </div>
        </div>

        <p className="text-sm text-gray-600">
          큐별 동시성 격리, 미등록 버전 대기(SON-788), 큐 오버라이드를 직접 실행하고 Sonamu UI Tasks
          화면에서 결과를 확인합니다.
        </p>

        {lastError ? (
          <div className="rounded-md border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-700">
            실행 요청 실패: {lastError}
          </div>
        ) : null}

        {/* 현재 런타임 큐와 워크플로 설정 */}
        <Card>
          <CardHeader>
            <div className="font-semibold">현재 프로세스 Tasks 설정 및 등록 워크플로</div>
          </CardHeader>
          <CardContent className="space-y-4">
            {isLoading ? (
              <div className="text-sm text-gray-500">불러오는 중...</div>
            ) : error ? (
              <div className="text-sm text-red-600">설정 조회 실패: {error.message}</div>
            ) : status ? (
              <>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <div className="flex items-center gap-1.5">
                    <span className="text-gray-500">워커:</span>
                    <Badge variant={status.worker.enabled ? "default" : "secondary"}>
                      {status.worker.enabled ? status.worker.queues.join(", ") : "off"}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <span className="text-gray-500">스케줄러:</span>
                    <Badge variant={status.scheduler.enabled ? "default" : "secondary"}>
                      {status.scheduler.enabled
                        ? `on (deduplicate: ${String(status.scheduler.deduplicate)})`
                        : "off"}
                    </Badge>
                  </div>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className="text-gray-500">큐 동시성:</span>
                    {status.queues.map((q) => (
                      <Badge key={q.name} variant="outline" className="font-mono">
                        {q.name}: {q.concurrency}
                      </Badge>
                    ))}
                  </div>
                </div>

                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>워크플로</TableHead>
                      <TableHead>버전</TableHead>
                      <TableHead>큐</TableHead>
                      <TableHead>스케줄</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {status.definitions.map((def) => (
                      <TableRow key={def.id}>
                        <TableCell className="font-mono text-xs">{def.name}</TableCell>
                        <TableCell className="text-xs text-gray-500">
                          {def.version ?? "(unversioned)"}
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className="font-mono text-xs">
                            {def.queue}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-xs text-gray-500">
                          {def.schedules.length > 0
                            ? def.schedules.map((s) => `${s.name} (${s.expression})`).join(", ")
                            : "-"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </>
            ) : null}
          </CardContent>
        </Card>

        {/* 큐 동시성 격리 일괄 실행 */}
        <Card>
          <CardHeader>
            <div className="font-semibold">큐 동시성 격리 일괄 실행</div>
          </CardHeader>
          <CardContent className="space-y-4">
            <p className="text-sm text-gray-600">
              <code>ai</code> 큐({concurrencyLabel("ai")})에 느린 작업을 여러 건 넣는 동시에{" "}
              <code>notification</code> 큐({concurrencyLabel("notification")})와{" "}
              <code>default</code> 큐({concurrencyLabel("default")}) 작업을 함께 등록합니다.{" "}
              <code>ai</code>가 동시성 한도만큼만 처리되는 동안 나머지 큐 작업이 즉시 끝나는지
              Sonamu UI에서 확인하세요.
            </p>
            <form
              className="flex flex-wrap items-end gap-4"
              onSubmit={(event) => void handleRunQueueDemo(event)}
            >
              <div className="w-36 space-y-1">
                <label className="text-xs text-gray-600">ai 작업 수</label>
                <Input
                  type="number"
                  required
                  min={TAG_WORKFLOW_DEMO_LIMITS.count.min}
                  max={TAG_WORKFLOW_DEMO_LIMITS.count.max}
                  step={1}
                  value={aiCount}
                  onValueChange={setAiCount}
                />
              </div>
              <div className="w-40 space-y-1">
                <label className="text-xs text-gray-600">ai 지연 시간 (ms)</label>
                <Input
                  type="number"
                  required
                  min={TAG_WORKFLOW_DEMO_LIMITS.delayMs.min}
                  max={TAG_WORKFLOW_DEMO_LIMITS.delayMs.max}
                  step={1}
                  value={aiDelayMs}
                  onValueChange={setAiDelayMs}
                />
              </div>
              <div className="w-40 space-y-1">
                <label className="text-xs text-gray-600">notification 작업 수</label>
                <Input
                  type="number"
                  required
                  min={TAG_WORKFLOW_DEMO_LIMITS.count.min}
                  max={TAG_WORKFLOW_DEMO_LIMITS.count.max}
                  step={1}
                  value={notificationCount}
                  onValueChange={setNotificationCount}
                />
              </div>
              <Button type="submit" icon={<PlayIcon />} disabled={runningKey !== null}>
                {runningKey === "queue-demo" ? "등록 중..." : "일괄 실행 등록"}
              </Button>
            </form>
          </CardContent>
        </Card>

        {/* 개별 워크플로 실행 */}
        <Card>
          <CardHeader>
            <div className="font-semibold">개별 워크플로 및 시나리오 실행</div>
          </CardHeader>
          <CardContent>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {WORKFLOW_PRESETS.map((preset) => (
                <div
                  key={preset.key}
                  className="flex flex-col justify-between gap-3 rounded-md border border-gray-200 p-4"
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-medium text-sm">{preset.title}</span>
                      <Badge variant="outline" className="font-mono text-[11px] shrink-0">
                        {preset.badgeText}
                      </Badge>
                    </div>
                    <p className="text-xs text-gray-600">{preset.description}</p>
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    icon={<PlayIcon />}
                    disabled={runningKey !== null}
                    onClick={() => void handleRunPreset(preset)}
                  >
                    {runningKey === preset.key ? "등록 중..." : "실행"}
                  </Button>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>

        {/* 최근 등록한 실행 목록 */}
        <Card>
          <CardHeader>
            <div className="flex items-center justify-between">
              <div className="font-semibold">방금 등록한 실행 ({enqueuedRuns.length})</div>
              {enqueuedRuns.length > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<TrashIcon />}
                  onClick={() => setEnqueuedRuns([])}
                >
                  목록 비우기
                </Button>
              ) : null}
            </div>
          </CardHeader>
          <CardContent>
            {enqueuedRuns.length === 0 ? (
              <div className="py-6 text-center text-sm text-gray-400">
                위 버튼을 눌러 워크플로를 실행하면 등록된 실행 ID와 Sonamu UI 상세 링크가 여기에
                표시됩니다.
              </div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>시각</TableHead>
                    <TableHead>시나리오</TableHead>
                    <TableHead>워크플로</TableHead>
                    <TableHead>버전</TableHead>
                    <TableHead>큐</TableHead>
                    <TableHead>Sonamu UI</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {enqueuedRuns.map((run) => (
                    <TableRow key={run.id}>
                      <TableCell className="text-xs text-gray-500">{run.enqueuedAt}</TableCell>
                      <TableCell className="text-xs">{run.note}</TableCell>
                      <TableCell className="font-mono text-xs">{run.workflowName}</TableCell>
                      <TableCell className="text-xs text-gray-500">{run.version ?? "-"}</TableCell>
                      <TableCell>
                        <Badge variant="outline" className="font-mono text-xs">
                          {run.queue}
                        </Badge>
                      </TableCell>
                      <TableCell>
                        <a
                          href={`/sonamu-ui/tasks/${run.id}`}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 font-mono text-xs text-blue-600 hover:underline"
                        >
                          <span>{run.id.slice(0, 8)}</span>
                          <ExternalLinkIcon className="h-3 w-3" />
                        </a>
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
