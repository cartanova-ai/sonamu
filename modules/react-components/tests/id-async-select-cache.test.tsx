// @vitest-environment happy-dom
import {
  infiniteQueryOptions,
  QueryClient,
  QueryClientProvider,
  queryOptions,
} from "@tanstack/react-query";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { type AsyncIdConfig, IdAsyncSelect } from "../src/components/ui/select/id-async-select";
import { type Select } from "../src/components/ui/select/select";

type SelectProps = ComponentProps<typeof Select>;
const selects = new Map<string, SelectProps>();

// oxlint-disable-next-line anti-slop/no-module-mocking -- 열고 닫기·검색은 Radix 팝오버 안쪽이라, 칸마다 받은 콜백을 직접 부릅니다.
vi.mock("../src/components/ui/select/select", () => ({
  Select: (props: SelectProps) => {
    selects.set(String(props.placeholder), props);
    return null;
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

type Row = { id: number; name: string };
type ListParams = { level?: number; keyword?: string; id?: number; num?: number; page?: number };
const PAGE_SIZE = 2;
const TOTAL = 6;

const fetchList = vi.fn(async (params?: ListParams) => {
  const page = params?.page ?? 1;
  const rows = Array.from({ length: PAGE_SIZE }, (_, i) => {
    const id = (page - 1) * PAGE_SIZE + i + 1;
    return { id, name: `${params?.level}-${params?.keyword ?? ""}-${id}` };
  });
  return { rows, total: TOTAL };
});

const listInfiniteQueryOptions = (subset: "A", params?: ListParams) =>
  infiniteQueryOptions({
    queryKey: ["Row", "getRows", "infinite", subset, params],
    queryFn: ({ pageParam }) => fetchList({ ...params, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: (_last, all) => (all.length * PAGE_SIZE < TOTAL ? all.length + 1 : undefined),
    select: (data) => ({ ...data, rows: data.pages.flatMap((p) => p.rows), total: TOTAL }),
  });

const config: AsyncIdConfig<"A", { A: Row }, ListParams> = {
  placeholderKey: "entity.Row",
  listQueryOptions: (subset: "A", params?: ListParams) =>
    queryOptions({
      queryKey: ["Row", "getRows", subset, params],
      queryFn: () => fetchList(params),
    }),
  listInfiniteQueryOptions,
};

const LEVELS = [1, 2, 3];
let unmount: () => void = () => undefined;

async function renderFields(client: QueryClient, levels = LEVELS) {
  const root = createRoot(document.createElement("div"));
  unmount = () => act(() => root.unmount());
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        {levels.map((level, i) => (
          <IdAsyncSelect
            key={i}
            config={config}
            subset="A"
            baseListParams={{ level }}
            placeholder={`f${i + 1}`}
            value={null}
          />
        ))}
      </QueryClientProvider>,
    );
  });
  await settle(client);
}

async function settle(client: QueryClient) {
  await act(async () => {
    await vi.waitFor(() => expect(client.isFetching()).toBe(0));
    // TanStack Query는 구독자 알림을 setTimeout(0)으로 미뤄 보냅니다.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function field(order: number) {
  const props = selects.get(`f${order}`);
  if (!props) throw new Error(`f${order} 칸이 그려지지 않았습니다`);
  return props;
}

function infiniteKey(params: ListParams) {
  return listInfiniteQueryOptions("A", params).queryKey;
}

afterEach(() => {
  unmount();
  selects.clear();
  fetchList.mockClear();
});

describe("IdAsyncSelect 목록 캐시", () => {
  it("한 칸을 닫아도 다른 칸은 로딩으로 돌아가지 않고 다시 요청하지 않는다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await renderFields(client);
    expect(fetchList).toHaveBeenCalledTimes(LEVELS.length);

    await act(async () => field(1).onLoadMore?.());
    await settle(client);
    fetchList.mockClear();

    await act(async () => field(1).onOpenChange?.(false));
    await settle(client);

    expect(fetchList).not.toHaveBeenCalled();
    for (const level of LEVELS) {
      expect(client.getQueryState(infiniteKey({ level }))?.status).toBe("success");
      expect(field(level).loading).toBe(false);
    }
  });

  it("닫았다 다시 열면 첫 페이지만 보인다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await renderFields(client);

    await act(async () => field(1).onLoadMore?.());
    await settle(client);
    expect(field(1).items).toHaveLength(PAGE_SIZE * 2);

    await act(async () => field(1).onOpenChange?.(false));
    await act(async () => field(1).onOpenChange?.(true));
    await settle(client);

    expect(field(1).items?.map((item) => item.value)).toEqual([1, 2]);
    expect(field(2).items?.map((item) => item.value)).toEqual([1, 2]);
    expect(client.getQueryData(infiniteKey({ level: 1 }))).toEqual({
      pages: [
        {
          rows: [
            { id: 1, name: "1--1" },
            { id: 2, name: "1--2" },
          ],
          total: TOTAL,
        },
      ],
      pageParams: [1],
    });
  });

  it("같은 키를 보는 다른 칸은 검색어가 바뀌어도 pending으로 돌아가지 않는다", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await renderFields(client, [2, 2]);
    expect(fetchList).toHaveBeenCalledTimes(1);
    fetchList.mockClear();

    await act(async () => field(1).onSearch?.("ab"));
    expect(field(2).loading).toBe(false);
    await settle(client);

    expect(fetchList).toHaveBeenCalledTimes(1);
    expect(fetchList).toHaveBeenCalledWith({ level: 2, keyword: "ab", page: 1 });
    const shared = client.getQueryState(infiniteKey({ level: 2 }));
    expect(shared?.status).toBe("success");
    expect(shared?.dataUpdateCount).toBe(1);
    expect(field(2).loading).toBe(false);
    expect(field(2).items?.map((item) => item.value)).toEqual([1, 2]);
  });

  it("다시 열면 오래된 그 칸의 목록만 다시 받고, 같은 키를 보는 칸은 pending으로 돌아가지 않는다", async () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: 200 } },
    });
    await renderFields(client, [1, 1, 2]);
    expect(fetchList).toHaveBeenCalledTimes(2);
    fetchList.mockClear();

    await act(async () => field(1).onOpenChange?.(true));
    await settle(client);
    expect(fetchList).not.toHaveBeenCalled();

    const sharedHash = JSON.stringify(infiniteKey({ level: 1 }));
    const sharedStatuses: string[] = [];
    const unsubscribe = client.getQueryCache().subscribe(({ query }) => {
      if (query.queryHash === sharedHash) sharedStatuses.push(query.state.status);
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    await act(async () => field(1).onOpenChange?.(true));
    await settle(client);
    unsubscribe();

    expect(fetchList).toHaveBeenCalledTimes(1);
    expect(fetchList).toHaveBeenCalledWith({ level: 1, page: 1 });
    expect(sharedStatuses.length).toBeGreaterThan(0);
    expect(sharedStatuses).not.toContain("pending");
    expect(field(2).loading).toBe(false);
  });
});
