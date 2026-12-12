export type Endpoint = 'fixtures' | 'odds';

export type ProviderPage = { page: number; body: string; rows: unknown[]; observedAt: string };

type ProviderPayload = {
  response?: unknown;
  errors?: unknown;
  paging?: { current?: unknown; total?: unknown } | null;
};

const apiBase = 'https://v3.football.api-sports.io/';
const requestTimeout = 30_000;

export async function* readPages(endpoint: Endpoint, date: string, key: string, fetchPage = fetch): AsyncGenerator<ProviderPage> {
  let total = 1;
  for (let page = 1; page <= total; page += 1) {
    const url = new URL(endpoint, apiBase);
    url.searchParams.set('date', date);
    url.searchParams.set('timezone', 'UTC');
    if (endpoint === 'odds') url.searchParams.set('page', String(page));

    const response = await fetchPage(url, {
      headers: { 'x-apisports-key': key },
      redirect: 'error',
      signal: AbortSignal.timeout(requestTimeout),
    });
    if (!response.ok) {
      const retryAfter = response.headers.get('retry-after');
      const retry = retryAfter && /^\d+$/.test(retryAfter) ? ` (retry after ${retryAfter}s)` : '';
      throw new Error(`${endpoint}, page ${page}: HTTP ${response.status}${retry}`);
    }

    const body = await response.text();
    const observedAt = new Date().toISOString();
    let payload: unknown;
    try {
      payload = JSON.parse(body);
    } catch {
      throw new Error(`${endpoint}, page ${page}: invalid JSON`);
    }

    const { response: rows, paging, errors } = (payload ?? {}) as ProviderPayload;
    if (!errors || typeof errors !== 'object' || Object.keys(errors).length > 0) {
      const codes = Object.keys(errors ?? {}).filter((code) => /^[\w-]{1,30}$/.test(code));
      throw new Error(`${endpoint}, page ${page}: API error (${codes.join(', ') || 'unknown'})`);
    }
    if (!Array.isArray(rows) || paging?.current !== page ||
        typeof paging.total !== 'number' || !Number.isSafeInteger(paging.total) || paging.total < 0 ||
        (paging.total < page && !(page === 1 && paging.total === 0 && rows.length === 0)) ||
        (endpoint === 'fixtures' && paging.total > 1)) {
      throw new Error(`${endpoint}, page ${page}: unexpected response or pagination`);
    }

    total = paging.total;
    yield { page, body, rows, observedAt };
  }
}
