import { describe, expect, test } from "bun:test";
import { aiRoute, telegramRoute, telegramWebhookSeed } from "./outside-services.server";

const env = (v: Record<string, string>) => v as NodeJS.ProcessEnv;

describe("telegramRoute", () => {
  test("a bot token goes straight to Telegram and needs no Lovable key", () => {
    const r = telegramRoute(env({ TELEGRAM_BOT_TOKEN: "123:abc" }))!;
    expect(r.url("sendMessage")).toBe("https://api.telegram.org/bot123:abc/sendMessage");
    expect(r.headers).toEqual({ "Content-Type": "application/json" });
    expect(r.webhookSeed).toBe("123:abc");
  });
  test("the bot token wins when both routes are configured", () => {
    const r = telegramRoute(env({ TELEGRAM_BOT_TOKEN: "123:abc", TELEGRAM_API_KEY: "k", LOVABLE_API_KEY: "l" }))!;
    expect(r.url("getMe")).toContain("api.telegram.org");
  });
  test("without a bot token the Lovable gateway is used, and needs both of its keys", () => {
    const r = telegramRoute(env({ TELEGRAM_API_KEY: "k", LOVABLE_API_KEY: "l" }))!;
    expect(r.url("sendMessage")).toBe("https://connector-gateway.lovable.dev/telegram/sendMessage");
    expect(r.headers.Authorization).toBe("Bearer l");
    expect(r.headers["X-Connection-Api-Key"]).toBe("k");
    expect(telegramRoute(env({ TELEGRAM_API_KEY: "k" }))).toBeNull();
    expect(telegramRoute(env({}))).toBeNull();
  });
  test("the webhook check follows the credential in use", () => {
    expect(telegramWebhookSeed(env({ TELEGRAM_BOT_TOKEN: "t", TELEGRAM_API_KEY: "k" }))).toBe("t");
    expect(telegramWebhookSeed(env({ TELEGRAM_API_KEY: "k" }))).toBe("k");
    expect(telegramWebhookSeed(env({}))).toBeNull();
  });
});

describe("aiRoute", () => {
  test("an OpenAI key goes straight to OpenAI with plain model names", () => {
    const r = aiRoute(env({ OPENAI_API_KEY: "sk", LOVABLE_API_KEY: "l" }))!;
    expect(r.baseURL).toBe("https://api.openai.com/v1");
    expect(r.headers).toEqual({ Authorization: "Bearer sk" });
    expect(r.viaLovable).toBe(false);
    expect(r.model("openai/gpt-4o-mini-transcribe")).toBe("gpt-4o-mini-transcribe");
  });
  test("otherwise the Lovable gateway keeps its own key header and model names", () => {
    const r = aiRoute(env({ LOVABLE_API_KEY: "l" }))!;
    expect(r.baseURL).toBe("https://ai.gateway.lovable.dev/v1");
    expect(r.headers).toEqual({ "Lovable-API-Key": "l" });
    expect(r.viaLovable).toBe(true);
    expect(r.model("openai/gpt-4o-mini-transcribe")).toBe("openai/gpt-4o-mini-transcribe");
  });
  test("no key, no route", () => {
    expect(aiRoute(env({}))).toBeNull();
  });
});
