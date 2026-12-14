// Yandex Disk REST client (https://cloud-api.yandex.net/v1/disk). The OAuth token arrives with every
// request from the router; nothing is stored. Error texts are written for the agent: it never sees HTTP headers.
export const DISK_BASE = 'https://cloud-api.yandex.net/v1/disk';
const TIMEOUT_MS = 25_000;
const BODY_SNIPPET = 1500;
/** Cloud Functions cap request/response bodies at ~3.5 MB; stay well below. */
export const TEXT_LIMIT = 1_000_000;

export class DiskError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

type QueryValue = string | number | boolean | undefined;

export type RequestOptions = {
  query?: Record<string, QueryValue>;
  json?: unknown;
};

/** The router may send `Bearer <t>`, a direct caller `OAuth <t>`; Disk wants `OAuth <t>`. */
export function authHeader(raw: string): string {
  return `OAuth ${raw.trim().replace(/^(oauth|bearer)\s+/i, '')}`;
}

/** `/a/b` → `disk:/a/b`; `disk:/`, `app:/`, `trash:/` pass through. */
export function normalizePath(p: string): string {
  const s = p.trim();
  if (/^(disk|app|trash):/i.test(s)) return s.replace(/^(\w+):/, (_m, a: string) => `${a.toLowerCase()}:`);
  return `disk:/${s.replace(/^\/+/, '')}`;
}

export class DiskClient {
  #auth: string;
  #fetch: typeof fetch;
  #base: string;

  constructor(token: string, fetchImpl: typeof fetch = fetch, base = DISK_BASE) {
    this.#auth = authHeader(token);
    this.#fetch = fetchImpl;
    this.#base = base;
  }

  async request(method: string, path: string, opts: RequestOptions = {}): Promise<unknown> {
    const label = `${method} ${path || "/"}`;
    const url = new URL(this.#base + path);
    for (const [k, v] of Object.entries(opts.query ?? {})) {
      if (v === undefined || v === '') continue;
      url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = { authorization: this.#auth, accept: 'application/json' };
    let body: string | undefined;
    if (opts.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(opts.json); }
    const write = method !== 'GET';
    let res: Response;
    try {
      res = await this.#fetch(url.toString(), { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      const timeout = err instanceof Error && err.name === 'TimeoutError';
      throw new DiskError(
        `${label}: ${timeout ? `Диск не ответил за ${TIMEOUT_MS / 1000} с` : `сетевая ошибка (${String(err)})`}. ` +
        (write ? 'Изменение могло дойти до Диска: перед повтором проверь текущее состояние (disk_get).' : 'Можно повторить через 10–30 секунд.'),
        504,
      );
    }
    const text = await res.text();
    if (!res.ok) throw new DiskError(describeFailure(res.status, text, label, write), res.status);
    if (!text) return { ok: true, status: res.status };
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { return { raw: text.slice(0, BODY_SNIPPET) }; }
    if (res.status === 202 && parsed && typeof parsed === 'object') return { ...(parsed as object), accepted: true };
    return parsed;
  }

  /** Poll an async operation (copy/move/delete of folders, upload-by-url) for up to `budgetMs`. */
  async waitOperation(res: unknown, budgetMs = 15_000): Promise<unknown> {
    const href = (res as { href?: string } | null)?.href;
    const accepted = (res as { accepted?: boolean } | null)?.accepted;
    if (!accepted || !href || !href.includes('/operations')) return res;
    const opId = href.split('/operations/')[1] ?? '';
    const deadline = Date.now() + budgetMs;
    let status = 'in-progress';
    while (Date.now() < deadline) {
      const r = await this.request('GET', `/operations/${opId}`) as { status?: string };
      status = r.status ?? 'unknown';
      if (status === 'success') return { status: 'success' };
      if (status === 'failed') throw new DiskError('Диск сообщил, что операция завершилась ошибкой (status=failed). Проверь состояние через disk_get/disk_list и повтори при необходимости.', 502);
      await new Promise((r2) => setTimeout(r2, 1000));
    }
    return { status, operation_id: opId, note: 'Операция ещё идёт на стороне Диска; статус — disk_operation_status.' };
  }

  /** Download a URL returned by Disk (no auth header needed), text only, capped. */
  async fetchText(href: string, limit = TEXT_LIMIT): Promise<{ text: string; truncated: boolean; bytes: number }> {
    const res = await this.#fetch(href, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new DiskError(`Скачивание файла не удалось (HTTP ${res.status}).`, res.status);
    const buf = new Uint8Array(await res.arrayBuffer());
    const truncated = buf.length > limit;
    return { text: new TextDecoder('utf-8').decode(truncated ? buf.subarray(0, limit) : buf), truncated, bytes: buf.length };
  }

  async put(href: string, body: BodyInit): Promise<void> {
    const res = await this.#fetch(href, { method: 'PUT', body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) throw new DiskError(`Загрузка файла не удалась (HTTP ${res.status}). ${(await res.text()).slice(0, 300)} Изменение могло не примениться: проверь disk_get.`, res.status);
  }
}

type DiskErrorBody = { error?: string; message?: string; description?: string };

export function describeFailure(status: number, body: string, label: string, write: boolean): string {
  let p: DiskErrorBody = {};
  try { p = JSON.parse(body); } catch { /* not JSON */ }
  const code = p.error ?? '';
  const snippet = (p.message || p.description || body).replace(/\s+/g, ' ').trim().slice(0, BODY_SNIPPET);
  const d = snippet ? ` Ответ Диска: ${code ? `${code}: ` : ''}${snippet}` : '';
  if (status === 401) return `${label}: Диск не принял токен (HTTP 401), запрос НЕ выполнен. Повтор не поможет: токен отозван или просрочен. Пусть пользователь переподключит Яндекс Диск в роутере.${d}`;
  if (status === 403) {
    if (code === 'DiskStorageQuotaExhaustedError') return `${label}: на Диске нет места (HTTP 403). Освободи место или очисти корзину (disk_trash_empty).${d}`;
    return `${label}: нет прав (HTTP 403). У токена нет нужного права: чтение — cloud_api:disk.read, запись — cloud_api:disk.write, информация о Диске — cloud_api:disk.info; либо у токена только папка приложения. Повтор не поможет.${d}`;
  }
  if (status === 404) return `${label}: не найдено (HTTP 404${code ? `, ${code}` : ''}). Проверь путь по disk_list (корень — «/»).${d}`;
  if (status === 409) {
    if (/AlreadyExists/i.test(code)) return `${label}: такой ресурс уже есть (409). Для файлов можно передать overwrite=true.${d}`;
    if (/PathPointsToExistentDirectory/i.test(code)) return `${label}: по этому пути уже есть папка (409).${d}`;
    return `${label}: конфликт (HTTP 409${code ? `, ${code}` : ''}): не существует родительская папка или ресурс уже есть. Создай папку (disk_mkdir) или проверь путь.${d}`;
  }
  if (status === 412) return `${label}: загрузка прервана (HTTP 412). Повтори загрузку.${d}`;
  if (status === 413) return `${label}: файл слишком большой для загрузки (HTTP 413).${d}`;
  if (status === 423) return `${label}: ресурс заблокирован другой операцией (HTTP 423). Повтори через 5–10 секунд.${d}`;
  if (status === 429) return `${label}: Диск ограничил частоту запросов (HTTP 429), запрос НЕ выполнен. Повтори через 30–60 секунд, не в цикле.${d}`;
  if (status === 507) return `${label}: на Диске не хватает места (HTTP 507). Освободи место или очисти корзину.${d}`;
  if (status === 400) return `${label}: Диск отклонил параметры (HTTP 400). Исправь по тексту ошибки; повтор без изменений не поможет.${d}`;
  if (status >= 400 && status < 500) return `${label}: Диск отклонил запрос (HTTP ${status}). Повтор без изменений не поможет.${d}`;
  return `${label}: ошибка на стороне Диска (HTTP ${status}).` + (write ? ' Изменение могло примениться: перед повтором проверь текущее состояние.' : ' Повтори через 30–60 секунд.') + d;
}
