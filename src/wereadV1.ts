export interface WereadCookie {
  name?: string;
  value?: string;
}

export type V1Requester = (options: {
  url: string;
  method: "GET" | "POST" | "HEAD";
  headers?: Record<string, string>;
  body?: string;
  throw?: boolean;
}) => Promise<{ status?: number; json?: unknown }>;

const BASE_URL = "https://weread.qq.com";

function safeDecode(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function buildWereadCookieHeader(cookies: WereadCookie[]): string {
  const pairs: string[] = [];
  for (const c of cookies) {
    if (!c || !c.name || !c.value) continue;
    pairs.push(`${c.name}=${safeDecode(c.value)}`);
  }
  return pairs.join("; ");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isErrorPayload(json: Record<string, unknown>): boolean {
  const code = json.errCode ?? json.errcode;
  if (code === undefined || code === null) return false;
  return Number(code) !== 0;
}

function buildHeaders(cookieHeader: string, hasBody: boolean): Record<string, string> {
  const headers: Record<string, string> = {
    Cookie: cookieHeader,
    "User-Agent": "Mozilla/5.0",
    Accept: "application/json",
  };
  if (hasBody) headers["Content-Type"] = "application/json";
  return headers;
}

function enc(v: unknown): string {
  return encodeURIComponent(String(v ?? ""));
}

async function v1Get(
  cookieHeader: string,
  path: string,
  request: V1Requester
): Promise<Record<string, unknown> | null> {
  let res: { status?: number; json?: unknown };
  try {
    res = await request({
      url: `${BASE_URL}${path}`,
      method: "GET",
      headers: buildHeaders(cookieHeader, false),
      throw: false,
    });
  } catch {
    return null;
  }
  if (typeof res.status === "number" && res.status >= 400) return null;
  const json = res.json;
  if (!isRecord(json)) return null;
  if (isErrorPayload(json)) return null;
  return json;
}

export async function callWereadV1(
  cookies: WereadCookie[],
  apiName: string,
  params: Record<string, unknown>,
  request: V1Requester
): Promise<Record<string, unknown> | null> {
  const cookieHeader = buildWereadCookieHeader(cookies);
  if (!cookieHeader) return null;

  switch (apiName) {
    case "/user/notebooks": {
      const json = await v1Get(cookieHeader, "/api/user/notebook", request);
      if (!json) return null;
      return {
        ...json,
        books: Array.isArray(json.books) ? json.books : [],
        hasMore: 0,
      };
    }
    case "/shelf/sync":
      return null;
    case "/book/bookmarklist": {
      const json = await v1Get(
        cookieHeader,
        `/web/book/bookmarklist?bookId=${enc(params.bookId)}`,
        request
      );
      if (!json) return null;
      return {
        ...json,
        updated: Array.isArray(json.updated) ? json.updated : [],
        chapters: Array.isArray(json.chapters) ? json.chapters : [],
      };
    }
    case "/review/list/mine": {
      const json = await v1Get(
        cookieHeader,
        `/web/review/list?bookId=${enc(params.bookid)}&listType=11&mine=1&synckey=0`,
        request
      );
      if (!json) return null;
      const reviews = Array.isArray(json.reviews) ? json.reviews : [];
      return {
        ...json,
        reviews,
        hasMore: 0,
        totalCount: Number(json.totalCount ?? reviews.length),
      };
    }
    case "/book/getprogress": {
      const json = await v1Get(
        cookieHeader,
        `/web/book/getProgress?bookId=${enc(params.bookId)}`,
        request
      );
      return json;
    }
    default:
      return null;
  }
}
