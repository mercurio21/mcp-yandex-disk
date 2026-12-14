import { z } from 'zod';
import { tool } from '../tool.ts';
import { normalizePath, type DiskClient } from '../disk.ts';

const path = z.string().describe('Путь на Диске: «/Папка/файл.txt» (корень — «/»); также «app:/…» (папка приложения) и «trash:/…» (корзина)');
const R = '/resources';

const ITEM_KEYS = ['name', 'path', 'type', 'size', 'created', 'modified', 'mime_type', 'media_type', 'md5', 'public_url', 'public_key', 'resource_id', 'preview'];
type Item = Record<string, unknown>;
const slim = (i: Item): Item => Object.fromEntries(ITEM_KEYS.filter((k) => i[k] !== undefined).map((k) => [k, i[k]]));
const flag = (v: boolean | undefined) => (v ? 'true' : 'false');

async function done(d: DiskClient, res: unknown): Promise<unknown> {
  return d.waitOperation(res);
}

export const infoTools = [
  tool({
    name: 'disk_info', title: 'Диск: объём', kind: 'read',
    description: 'Сведения о Диске пользователя: общий объём, занято, размер корзины, системные папки (скриншоты, фото, загрузки…).',
    input: {},
    run: (_a, d) => d.request('GET', ''),
  }),
  tool({
    name: 'disk_list', title: 'Содержимое папки', kind: 'read',
    description: 'Файлы и папки внутри папки. Начни с path="/". Для большой папки листай через offset.',
    input: {
      path: path.default('/'),
      limit: z.number().int().min(1).max(500).optional().describe('По умолчанию 100'),
      offset: z.number().int().min(0).optional(),
      sort: z.enum(['name', '-name', 'path', '-path', 'created', '-created', 'modified', '-modified', 'size', '-size']).optional(),
      media_type: z.string().optional().describe('Фильтр по типу через запятую: image, video, audio, document, text, spreadsheet, book, compressed…'),
    },
    run: async (a, d) => {
      const r = await d.request('GET', R, { query: { path: normalizePath(a.path), limit: a.limit ?? 100, offset: a.offset, sort: a.sort, media_type: a.media_type } }) as Item & { _embedded?: { items?: Item[]; total?: number; limit?: number; offset?: number } };
      const e = r._embedded ?? {};
      if (r.type === 'file') return slim(r);
      return { path: r.path, total: e.total, offset: e.offset, items: (e.items ?? []).map(slim) };
    },
  }),
  tool({
    name: 'disk_get', title: 'Метаданные ресурса', kind: 'read',
    description: 'Метаданные файла или папки: размер, даты, тип, md5, публичная ссылка, custom_properties.',
    input: { path },
    run: async (a, d) => {
      const r = await d.request('GET', R, { query: { path: normalizePath(a.path), limit: 0 } }) as Item;
      delete r._embedded;
      return r;
    },
  }),
  tool({
    name: 'disk_files', title: 'Все файлы Диска', kind: 'read',
    description: 'Плоский список файлов со всего Диска (без папок), удобно для «найди все фото/документы». Фильтр media_type и сортировка.',
    input: {
      media_type: z.string().optional().describe('Через запятую: audio, backup, book, compressed, data, development, diskimage, document, encoded, executable, flash, font, image, settings, spreadsheet, text, unknown, video, web'),
      limit: z.number().int().min(1).max(500).optional(),
      offset: z.number().int().min(0).optional(),
      sort: z.enum(['name', '-name', 'path', '-path', 'created', '-created', 'modified', '-modified', 'size', '-size']).optional().describe('По умолчанию -modified'),
    },
    run: async (a, d) => {
      const r = await d.request('GET', `${R}/files`, { query: { media_type: a.media_type, limit: a.limit ?? 100, offset: a.offset, sort: a.sort ?? '-modified' } }) as { items?: Item[] };
      return { items: (r.items ?? []).map(slim) };
    },
  }),
  tool({
    name: 'disk_recent', title: 'Последние загруженные', kind: 'read',
    description: 'Последние загруженные на Диск файлы.',
    input: { limit: z.number().int().min(1).max(100).optional(), media_type: z.string().optional() },
    run: async (a, d) => {
      const r = await d.request('GET', `${R}/last-uploaded`, { query: { limit: a.limit ?? 20, media_type: a.media_type } }) as { items?: Item[] };
      return { items: (r.items ?? []).map(slim) };
    },
  }),
  tool({
    name: 'disk_search', title: 'Поиск по имени', kind: 'read',
    description: 'Ищет файлы по подстроке имени (без регистра). API Диска не умеет искать по имени, поэтому сервер просматривает плоский список файлов (до 2000 штук, самые свежие первыми). На очень большом Диске старые файлы могут не попасть: тогда сузь media_type или листай disk_list.',
    input: {
      query: z.string().min(1).describe('Подстрока имени файла'),
      folder: z.string().optional().describe('Искать только внутри этой папки (например «/Документы»)'),
      media_type: z.string().optional(),
      max_results: z.number().int().min(1).max(200).optional(),
    },
    run: async (a, d) => {
      const q = a.query.toLowerCase();
      const root = a.folder ? normalizePath(a.folder).replace(/\/+$/, '') + '/' : '';
      const found: Item[] = [];
      let scanned = 0;
      for (let offset = 0; offset < 2000 && found.length < (a.max_results ?? 50); offset += 200) {
        const r = await d.request('GET', `${R}/files`, { query: { limit: 200, offset, sort: '-modified', media_type: a.media_type } }) as { items?: Item[] };
        const items = r.items ?? [];
        if (!items.length) break;
        scanned += items.length;
        for (const i of items) {
          if (String(i.name ?? '').toLowerCase().includes(q) && (!root || String(i.path ?? '').startsWith(root))) found.push(slim(i));
        }
        if (items.length < 200) break;
      }
      return { scanned, truncated_scan: scanned >= 2000, items: found.slice(0, a.max_results ?? 50) };
    },
  }),
];

export const fileTools = [
  tool({
    name: 'disk_mkdir', title: 'Создать папку', kind: 'write',
    description: 'Создаёт одну папку. Родительская должна существовать (вложенные создавай по одной). 409 «уже существует» — не ошибка по сути.',
    input: { path },
    run: (a, d) => d.request('PUT', R, { query: { path: normalizePath(a.path) } }),
  }),
  tool({
    name: 'disk_copy', title: 'Копировать', kind: 'write',
    description: 'Копирует файл или папку. Папки копируются асинхронно: сервер ждёт до 15 с и вернёт статус.',
    input: { from: path, to: path.describe('Куда: полный путь нового ресурса, включая имя'), overwrite: z.boolean().optional() },
    run: async (a, d) => done(d, await d.request('POST', `${R}/copy`, { query: { from: normalizePath(a.from), path: normalizePath(a.to), overwrite: flag(a.overwrite) } })),
  }),
  tool({
    name: 'disk_move', title: 'Переместить / переименовать', kind: 'write',
    description: 'Перемещает или переименовывает файл/папку (новый путь с другим именем = переименование).',
    input: { from: path, to: path.describe('Новый полный путь, включая имя'), overwrite: z.boolean().optional() },
    run: async (a, d) => done(d, await d.request('POST', `${R}/move`, { query: { from: normalizePath(a.from), path: normalizePath(a.to), overwrite: flag(a.overwrite) } })),
  }),
  tool({
    name: 'disk_delete', title: 'Удалить', kind: 'destructive',
    description: 'Удаляет файл или папку. По умолчанию — в корзину (можно вернуть disk_trash_restore). permanently=true удаляет безвозвратно. Выполняй только по просьбе пользователя.',
    input: { path, permanently: z.boolean().optional().describe('true — минуя корзину, необратимо') },
    run: async (a, d) => done(d, await d.request('DELETE', R, { query: { path: normalizePath(a.path), permanently: flag(a.permanently) } })),
  }),
  tool({
    name: 'disk_set_properties', title: 'Свойства ресурса', kind: 'write',
    description: 'Задаёт custom_properties (произвольные строковые пары, до 1024 байт) у файла/папки. Значение null удаляет ключ.',
    input: { path, properties: z.record(z.string(), z.string().nullable()) },
    run: (a, d) => d.request('PATCH', R, { query: { path: normalizePath(a.path) }, json: { custom_properties: a.properties } }),
  }),
  tool({
    name: 'disk_operation_status', title: 'Статус операции', kind: 'read',
    description: 'Статус асинхронной операции (копирование/перемещение/удаление папки, загрузка по URL): success / failed / in-progress.',
    input: { operation_id: z.string() },
    run: (a, d) => d.request('GET', `/operations/${encodeURIComponent(a.operation_id)}`),
  }),
];

export const transferTools = [
  tool({
    name: 'disk_download_url', title: 'Ссылка на скачивание', kind: 'read',
    description: 'Временная прямая ссылка на скачивание файла (живёт недолго). Саму ссылку можно отдать пользователю или скачать curl-ом.',
    input: { path },
    run: (a, d) => d.request('GET', `${R}/download`, { query: { path: normalizePath(a.path) } }),
  }),
  tool({
    name: 'disk_read_text', title: 'Прочитать текстовый файл', kind: 'read',
    description: 'Возвращает содержимое файла как UTF-8 текст (до ~1 МБ, дальше обрезка). Для бинарных файлов, больших файлов и архивов используй disk_download_url.',
    input: { path },
    run: async (a, d) => {
      const link = await d.request('GET', `${R}/download`, { query: { path: normalizePath(a.path) } }) as { href: string };
      return d.fetchText(link.href);
    },
  }),
  tool({
    name: 'disk_write_text', title: 'Записать текстовый файл', kind: 'write',
    description: 'Создаёт или перезаписывает файл с текстом (UTF-8). Родительская папка должна существовать. Для бинарных файлов: disk_upload_link или disk_upload_from_url.',
    input: { path, content: z.string().describe('Текст файла (до ~1 МБ)'), overwrite: z.boolean().optional().describe('Перезаписать, если файл есть') },
    run: async (a, d) => {
      const link = await d.request('GET', `${R}/upload`, { query: { path: normalizePath(a.path), overwrite: flag(a.overwrite) } }) as { href: string };
      await d.put(link.href, a.content);
      return { ok: true, path: normalizePath(a.path), bytes: new TextEncoder().encode(a.content).length };
    },
  }),
  tool({
    name: 'disk_upload_link', title: 'Ссылка для загрузки файла', kind: 'write',
    description: 'Выдаёт одноразовую ссылку для загрузки (HTTP PUT тела файла без заголовка Authorization) в указанный путь. Нужна, чтобы залить бинарный файл с машины агента: `curl -T file "<href>"`. Ссылка живёт ~30 минут.',
    input: { path, overwrite: z.boolean().optional() },
    run: (a, d) => d.request('GET', `${R}/upload`, { query: { path: normalizePath(a.path), overwrite: flag(a.overwrite) } }),
  }),
  tool({
    name: 'disk_upload_from_url', title: 'Загрузить по URL', kind: 'write',
    description: 'Диск сам скачивает файл по публичному URL и сохраняет по указанному пути. Ждёт до 15 с, дальше смотри disk_operation_status.',
    input: { url: z.string().url(), path },
    run: async (a, d) => done(d, await d.request('POST', `${R}/upload`, { query: { url: a.url, path: normalizePath(a.path) } })),
  }),
];

export const publicTools = [
  tool({
    name: 'disk_publish', title: 'Опубликовать', kind: 'write',
    description: 'Открывает публичный доступ к файлу/папке и возвращает публичную ссылку. Любой, у кого она есть, сможет открыть ресурс: делай это только по просьбе пользователя.',
    input: { path },
    run: async (a, d) => {
      const p = normalizePath(a.path);
      await d.request('PUT', `${R}/publish`, { query: { path: p } });
      const r = await d.request('GET', R, { query: { path: p, limit: 0 } }) as Item;
      return { path: p, public_url: r.public_url, public_key: r.public_key };
    },
  }),
  tool({
    name: 'disk_unpublish', title: 'Закрыть публичный доступ', kind: 'write',
    description: 'Закрывает публичную ссылку на файл/папку.',
    input: { path },
    run: (a, d) => d.request('PUT', `${R}/unpublish`, { query: { path: normalizePath(a.path) } }),
  }),
  tool({
    name: 'disk_public_list', title: 'Опубликованные ресурсы', kind: 'read',
    description: 'Ресурсы пользователя, к которым открыт публичный доступ.',
    input: { limit: z.number().int().min(1).max(200).optional(), offset: z.number().int().min(0).optional() },
    run: async (a, d) => {
      const r = await d.request('GET', `${R}/public`, { query: { limit: a.limit ?? 50, offset: a.offset } }) as { items?: Item[] };
      return { items: (r.items ?? []).map(slim) };
    },
  }),
  tool({
    name: 'disk_public_get', title: 'Чужая публичная ссылка: содержимое', kind: 'read',
    description: 'Метаданные и содержимое папки по публичной ссылке (disk.yandex.ru/d/… или /i/…). Не требует доступа к своему Диску. Для вложенной папки передай path внутри ссылки.',
    input: { public_url: z.string(), path: z.string().optional().describe('Путь внутри публичной папки, например «/подпапка»'), limit: z.number().int().min(1).max(200).optional() },
    run: async (a, d) => {
      const r = await d.request('GET', '/public/resources', { query: { public_key: a.public_url, path: a.path, limit: a.limit ?? 50 } }) as Item & { _embedded?: { items?: Item[]; total?: number } };
      const e = r._embedded;
      return e ? { ...slim(r), total: e.total, items: (e.items ?? []).map(slim) } : slim(r);
    },
  }),
  tool({
    name: 'disk_public_download_url', title: 'Чужая публичная ссылка: скачать', kind: 'read',
    description: 'Прямая ссылка на скачивание файла по публичной ссылке Диска (в том числе «/i/…» — получишь ссылку именно на файл).',
    input: { public_url: z.string(), path: z.string().optional() },
    run: (a, d) => d.request('GET', '/public/resources/download', { query: { public_key: a.public_url, path: a.path } }),
  }),
  tool({
    name: 'disk_public_save', title: 'Сохранить публичный файл к себе', kind: 'write',
    description: 'Копирует ресурс по публичной ссылке на Диск пользователя (в «Загрузки», либо по save_path).',
    input: { public_url: z.string(), path: z.string().optional().describe('Путь внутри публичной папки'), name: z.string().optional().describe('Имя сохранённого файла'), save_path: z.string().optional().describe('Папка на своём Диске') },
    run: async (a, d) => done(d, await d.request('POST', '/public/resources/save-to-disk', { query: { public_key: a.public_url, path: a.path, name: a.name, save_path: a.save_path ? normalizePath(a.save_path) : undefined } })),
  }),
];

export const trashTools = [
  tool({
    name: 'disk_trash_list', title: 'Корзина', kind: 'read',
    description: 'Содержимое корзины. Пути вида «trash:/имя».',
    input: { path: z.string().default('/'), limit: z.number().int().min(1).max(500).optional(), offset: z.number().int().min(0).optional() },
    run: async (a, d) => {
      const p = a.path === '/' ? 'trash:/' : normalizePath(a.path.startsWith('trash:') ? a.path : `trash:${a.path}`);
      const r = await d.request('GET', '/trash/resources', { query: { path: p, limit: a.limit ?? 100, offset: a.offset } }) as Item & { _embedded?: { items?: Item[]; total?: number } };
      return { total: r._embedded?.total, items: (r._embedded?.items ?? []).map(slim) };
    },
  }),
  tool({
    name: 'disk_trash_restore', title: 'Восстановить из корзины', kind: 'write',
    description: 'Возвращает ресурс из корзины на прежнее место (path из disk_trash_list, вида «trash:/имя»).',
    input: { path: z.string(), name: z.string().optional().describe('Новое имя при восстановлении'), overwrite: z.boolean().optional() },
    run: async (a, d) => done(d, await d.request('PUT', '/trash/resources/restore', { query: { path: a.path, name: a.name, overwrite: flag(a.overwrite) } })),
  }),
  tool({
    name: 'disk_trash_empty', title: 'Очистить корзину', kind: 'destructive',
    description: 'БЕЗВОЗВРАТНО удаляет один элемент корзины (path) либо всю корзину (без path). Только по прямой просьбе пользователя.',
    input: { path: z.string().optional() },
    run: async (a, d) => done(d, await d.request('DELETE', '/trash/resources', { query: { path: a.path } })),
  }),
];
