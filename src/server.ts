import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { DiskClient } from './disk.ts';
import { register } from './tool.ts';
import { fileTools, infoTools, publicTools, transferTools, trashTools } from './tools/disk.ts';

export const ALL_TOOLS = [...infoTools, ...fileTools, ...transferTools, ...publicTools, ...trashTools];

const INSTRUCTIONS = 'Яндекс Диск пользователя: папки и файлы, чтение/запись текста, загрузка и скачивание, публичные ссылки, корзина. ' +
  'Начни с disk_list path="/" или disk_search. Пути — «/Папка/файл.txt». Бинарные файлы: disk_download_url (скачать) и disk_upload_link / disk_upload_from_url (залить); текст — disk_read_text / disk_write_text. ' +
  'Удаление, публикация и перезапись — только по просьбе пользователя; disk_delete по умолчанию кладёт в корзину. При ошибке читай её текст: там написано, можно ли повторить.';

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** The router sends the user's Yandex ID OAuth token as `Authorization: Bearer <t>` (OAuth login) or
 *  `X-Yandex-Oauth-Token` (BYOK); `Authorization: OAuth <t>` works for direct use. */
export function tokenFrom(req: Request): string | undefined {
  const byok = req.headers.get('x-yandex-oauth-token')?.trim();
  if (byok) return byok.replace(/^(?:OAuth|Bearer)\s+/i, '');
  const h = req.headers.get('authorization')?.trim();
  if (!h) return undefined;
  const m = /^(?:OAuth|Bearer)\s+(.+)$/i.exec(h);
  const t = (m ? m[1] : h).trim();
  return t || undefined;
}

/** One stateless MCP exchange. */
export async function handleMcp(req: Request, fetchImpl: typeof fetch = fetch): Promise<Response> {
  if (req.method !== 'POST') {
    return json(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: stateless server, POST only' }, id: null });
  }
  const token = tokenFrom(req);
  if (!token) {
    return json(401, {
      jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'Нет токена Яндекс Диска: нужен заголовок Authorization: Bearer <OAuth-токен Яндекс ID с правами cloud_api:disk.*> (роутер подставляет его после входа) или X-Yandex-Oauth-Token.' },
    });
  }
  const server = new McpServer({ name: 'yandex-disk', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  register(server, new DiskClient(token, fetchImpl), ALL_TOOLS);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(req);
  } finally {
    await server.close();
  }
}
