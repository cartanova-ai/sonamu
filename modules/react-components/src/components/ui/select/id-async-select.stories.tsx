import { type Meta, type StoryObj } from "@storybook/react-vite";
import {
  infiniteQueryOptions,
  QueryClient,
  QueryClientProvider,
  queryOptions,
} from "@tanstack/react-query";
import { useState } from "react";

import { type AsyncIdConfig, IdAsyncSelect, type IdAsyncSelectProps } from "./id-async-select";

// ----------------------------------------------------------------------------
// Mock data source
//
// Storybook 안에서 네트워크를 건드리지 않고 IdAsyncSelect 의 Single / Multi 를
// 모두 시연하기 위한 고정 데이터입니다.
// ----------------------------------------------------------------------------

type MockRow = { id: number; name: string };
type MockListParams = { keyword?: string; id?: number | number[]; num?: number; page?: number };
type MockListData = { rows: MockRow[]; total: number };
type MockSubsetMapping = { A: MockRow };

const MOCK_ROWS: MockRow[] = [
  { id: 1, name: "카르타노바" },
  { id: 2, name: "소나무" },
  { id: 3, name: "노바아이디" },
  { id: 4, name: "미오목" },
  { id: 5, name: "에이전테이션" },
  { id: 6, name: "코덱스" },
  { id: 7, name: "클로드" },
];

const MOCK_NETWORK_LATENCY_MS = 250;

function filterRows(params?: MockListParams): MockRow[] {
  let rows = MOCK_ROWS;
  if (params?.id !== undefined && params.id !== null) {
    const ids = Array.isArray(params.id) ? params.id : [params.id];
    rows = rows.filter((row) => ids.includes(row.id));
  }
  if (params?.keyword !== undefined && params.keyword.length > 0) {
    const kw = params.keyword.toLowerCase();
    rows = rows.filter((row) => row.name.toLowerCase().includes(kw));
  }
  return rows;
}

async function fetchMockList(params?: MockListParams): Promise<MockListData> {
  await new Promise((resolve) => setTimeout(resolve, MOCK_NETWORK_LATENCY_MS));
  const rows = filterRows(params);
  return { rows, total: rows.length };
}

// ----------------------------------------------------------------------------
// listQueryOptions / listInfiniteQueryOptions mock
//
// 생성 서비스처럼 queryOptions를 돌려주고, IdAsyncSelect가 이것으로
// useQuery / useInfiniteQuery를 불러 같은 캐시 및 로딩 전이를 재현합니다.
// ----------------------------------------------------------------------------

const mockListQueryOptions = (subset: "A", params?: MockListParams) =>
  queryOptions({
    queryKey: ["mock", "Company", subset, params],
    queryFn: () => fetchMockList(params),
  });

const mockListInfiniteQueryOptions = (subset: "A", params?: MockListParams) =>
  infiniteQueryOptions({
    queryKey: ["mock", "Company", "infinite", subset, params],
    queryFn: () => fetchMockList(params),
    initialPageParam: 1,
    getNextPageParam: () => undefined,
    select: (data) => ({
      ...data,
      rows: data.pages.flatMap((page) => page.rows),
      total: data.pages[0]?.total ?? 0,
    }),
  });

const MockCompanyAsyncIdConfig: AsyncIdConfig<"A", MockSubsetMapping, MockListParams> = {
  placeholderKey: "entity.Company",
  listQueryOptions: mockListQueryOptions,
  listInfiniteQueryOptions: mockListInfiniteQueryOptions,
};

// IdAsyncSelect 내부가 useQueryClient() 를 호출하므로 QueryClientProvider 가 필요합니다.
// preview.tsx 전역 데코레이터는 건드리지 않고 story 수준에서만 감쌉니다. 스토리 간
// 캐시 공유를 막기 위해 QueryClient 인스턴스는 데코레이터 컴포넌트의 useState 로
// 생성합니다.
function QueryClientDecorator({ children }: { children: React.ReactNode }) {
  const [client] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      }),
  );
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

type MockIdAsyncSelectProps = IdAsyncSelectProps<
  "A",
  MockSubsetMapping,
  number,
  MockListParams,
  "A"
>;

function MockIdAsyncSelect(props: MockIdAsyncSelectProps) {
  return <IdAsyncSelect<"A", MockSubsetMapping, number, MockListParams, "A"> {...props} />;
}

const meta = {
  component: MockIdAsyncSelect,
  tags: ["autodocs"],
  args: {
    config: MockCompanyAsyncIdConfig,
    subset: "A",
    displayField: "name",
  },
  parameters: { layout: "centered" },
  decorators: [
    (Story) => (
      <QueryClientDecorator>
        <Story />
      </QueryClientDecorator>
    ),
  ],
} satisfies Meta<typeof MockIdAsyncSelect>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Single: Story = {
  render: function Render() {
    const [value, setValue] = useState<number | undefined>(undefined);
    const [row, setRow] = useState<MockRow | undefined>(undefined);

    return (
      <div className="w-80 space-y-3">
        <IdAsyncSelect<"A", MockSubsetMapping, number, MockListParams>
          config={MockCompanyAsyncIdConfig}
          subset="A"
          displayField="name"
          baseListParams={{}}
          preload
          value={value}
          onValueChange={(nextValue) => setValue(Array.isArray(nextValue) ? undefined : nextValue)}
          onRowChange={(nextRow) => setRow(Array.isArray(nextRow) ? undefined : nextRow)}
          placeholder="회사를 검색하세요"
        />
        <div className="rounded border p-2 text-xs">
          <div className="font-semibold">선택된 값 (ID)</div>
          <pre>{value !== undefined ? JSON.stringify(value) : "없음"}</pre>
          <div className="mt-2 font-semibold">선택된 Row</div>
          <pre>{row ? JSON.stringify(row, null, 2) : "없음"}</pre>
        </div>
      </div>
    );
  },
};

export const Multi: Story = {
  render: function Render() {
    const [values, setValues] = useState<number[]>([]);
    const [rows, setRows] = useState<MockRow[]>([]);

    return (
      <div className="w-80 space-y-3">
        <IdAsyncSelect<"A", MockSubsetMapping, number, MockListParams>
          config={MockCompanyAsyncIdConfig}
          subset="A"
          displayField={(r) => r.name}
          baseListParams={{}}
          preload
          multiple
          value={values}
          onValueChange={(nextValue) => setValues(Array.isArray(nextValue) ? nextValue : [])}
          onRowChange={(nextRows) => setRows(Array.isArray(nextRows) ? nextRows : [])}
          placeholder="회사를 검색하세요"
        />
        <div className="rounded border p-2 text-xs">
          <div className="font-semibold">선택된 값 (IDs)</div>
          <pre>{values.length > 0 ? JSON.stringify(values) : "없음"}</pre>
          <div className="mt-2 font-semibold">선택된 Rows</div>
          <pre className="max-h-32 overflow-auto">
            {rows.length > 0 ? JSON.stringify(rows, null, 2) : "없음"}
          </pre>
        </div>
      </div>
    );
  },
};
