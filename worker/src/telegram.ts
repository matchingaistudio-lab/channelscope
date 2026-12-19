/**
 * Minimal Telegram Bot API client (sendMessage, answerCallbackQuery, answerInlineQuery).
 * The bot token is never included in error messages or logs.
 */

export interface TelegramUser {
  id: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type?: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  text?: string;
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  data?: string;
  message?: TelegramMessage;
}

export interface TelegramInlineQuery {
  id: string;
  from: TelegramUser;
  query?: string;
  offset?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
  inline_query?: TelegramInlineQuery;
}

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface SendMessagePayload {
  chat_id: number;
  text: string;
  parse_mode?: "HTML";
  disable_web_page_preview?: boolean;
  reply_markup?: {
    inline_keyboard: InlineKeyboardButton[][];
  };
}

export interface AnswerCallbackQueryPayload {
  callback_query_id: string;
  text?: string;
  show_alert?: boolean;
}

export interface InlineQueryResultArticle {
  type: "article";
  id: string;
  title: string;
  description?: string;
  input_message_content: {
    message_text: string;
    parse_mode?: "HTML";
    disable_web_page_preview?: boolean;
  };
  reply_markup?: {
    inline_keyboard: InlineKeyboardButton[][];
  };
}

export interface AnswerInlineQueryPayload {
  inline_query_id: string;
  results: InlineQueryResultArticle[];
  cache_time?: number;
  is_personal?: boolean;
  switch_pm_text?: string;
  switch_pm_parameter?: string;
}

export interface TelegramSender {
  sendMessage(payload: SendMessagePayload): Promise<void>;
  answerCallbackQuery(payload: AnswerCallbackQueryPayload): Promise<void>;
  answerInlineQuery(payload: AnswerInlineQueryPayload): Promise<void>;
}

export interface TelegramSenderOptions {
  token: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}

const DEFAULT_TELEGRAM_API_BASE = "https://api.telegram.org";
const TELEGRAM_TIMEOUT_MS = 10_000;

export function createTelegramSender(options: TelegramSenderOptions): TelegramSender {
  const token = options.token.trim();
  if (!token) throw new Error("TELEGRAM_BOT_TOKEN is not configured");
  const apiBase = (options.apiBase?.trim() || DEFAULT_TELEGRAM_API_BASE).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  async function callApi(method: string, payload: Record<string, unknown>): Promise<void> {
    let response: Response;
    try {
      response = await fetchImpl(`${apiBase}/bot${token}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Telegram ${method} request failed: ${message}`);
    }

    let parsed: unknown = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    }

    if (!response.ok) {
      const description =
        parsed && typeof parsed === "object" && typeof (parsed as { description?: unknown }).description === "string"
          ? (parsed as { description: string }).description
          : "request rejected";
      throw new Error(`Telegram ${method} failed (HTTP ${response.status}): ${description}`);
    }

    if (parsed && typeof parsed === "object" && (parsed as { ok?: unknown }).ok === false) {
      const description =
        typeof (parsed as { description?: unknown }).description === "string"
          ? (parsed as { description: string }).description
          : "request rejected";
      throw new Error(`Telegram ${method} failed: ${description}`);
    }
  }

  return {
    async sendMessage(payload: SendMessagePayload): Promise<void> {
      await callApi("sendMessage", payload as unknown as Record<string, unknown>);
    },
    async answerCallbackQuery(payload: AnswerCallbackQueryPayload): Promise<void> {
      await callApi("answerCallbackQuery", payload as unknown as Record<string, unknown>);
    },
    async answerInlineQuery(payload: AnswerInlineQueryPayload): Promise<void> {
      await callApi("answerInlineQuery", payload as unknown as Record<string, unknown>);
    },
  };
}
