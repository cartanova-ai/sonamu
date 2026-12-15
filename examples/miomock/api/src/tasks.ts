import { Sonamu } from "sonamu";

// HTTP 서버 없이 tasks 워커와 스케줄러만 실행하는 전용 프로세스 진입점
Sonamu.startTasks().catch((error) => {
  console.error(error);
  process.exit(1);
});
