// Where the site reaches Telegram and the AI service.
//
// On Lovable both go through Lovable's gateways, paid for and signed with
// LOVABLE_API_KEY. On our own server there is no such key, so the site talks to
// Telegram and OpenAI directly with its own credentials:
//
//   TELEGRAM_BOT_TOKEN  the bot's token from BotFather  -> api.telegram.org
//   OPENAI_API_KEY      an OpenAI key                   -> api.openai.com
//
// A direct credential wins when it is set; otherwise the Lovable route is used
// when its keys are present. With neither, the feature reports itself as not
// set up, exactly as before.

const LOVABLE_TELEGRAM = "https://connector-gateway.lovable.dev/telegram";
const LOVABLE_AI = "https://ai.gateway.lovable.dev/v1";
const OPENAI = "https://api.openai.com/v1";

export interface TelegramRoute {
  /** Full address for one Bot API method, e.g. sendMessage. */
  url(method: string): string;
  headers: Record<string, string>;
  /** The secret this route's webhook check is derived from. */
  webhookSeed: string;
}

export function telegramRoute(env: NodeJS.ProcessEnv = process.env): TelegramRoute | null {
  const botToken = env.TELEGRAM_BOT_TOKEN?.trim();
  if (botToken) {
    return {
      url: (method) => `https://api.telegram.org/bot${botToken}/${method}`,
      headers: { "Content-Type": "application/json" },
      webhookSeed: botToken,
    };
  }
  const apiKey = env.TELEGRAM_API_KEY?.trim();
  const lovableKey = env.LOVABLE_API_KEY?.trim();
  if (apiKey && lovableKey) {
    return {
      url: (method) => `${LOVABLE_TELEGRAM}/${method}`,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${lovableKey}`,
        "X-Connection-Api-Key": apiKey,
      },
      webhookSeed: apiKey,
    };
  }
  return null;
}

/** The secret Telegram's webhook calls are checked against, or null when Telegram isn't set up. */
export function telegramWebhookSeed(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.TELEGRAM_BOT_TOKEN?.trim() || env.TELEGRAM_API_KEY?.trim() || null;
}

export interface AiRoute {
  baseURL: string;
  apiKey: string;
  headers: Record<string, string>;
  /** True when calls go through Lovable's gateway. */
  viaLovable: boolean;
  /** The model name this route expects for a "provider/model" name. */
  model(name: string): string;
}

export function aiRoute(env: NodeJS.ProcessEnv = process.env): AiRoute | null {
  const openaiKey = env.OPENAI_API_KEY?.trim();
  if (openaiKey) {
    return {
      baseURL: OPENAI,
      apiKey: openaiKey,
      headers: { Authorization: `Bearer ${openaiKey}` },
      viaLovable: false,
      // OpenAI itself knows its models without the "openai/" prefix the gateway uses.
      model: (name) => name.replace(/^openai\//, ""),
    };
  }
  const lovableKey = env.LOVABLE_API_KEY?.trim();
  if (lovableKey) {
    return {
      baseURL: LOVABLE_AI,
      apiKey: lovableKey,
      headers: { "Lovable-API-Key": lovableKey },
      viaLovable: true,
      model: (name) => name,
    };
  }
  return null;
}
