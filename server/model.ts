import OpenAI from "openai";

const DEFAULT_BASE_URL = "https://api.deepseek.com";

/**
 * 默认接 DeepSeek。另外支持用 MODEL_* 覆盖，方便接其它兼容 OpenAI 协议的服务
 * （比如阿里云百炼的 compatible-mode），本地联调时不用改代码。
 */
const apiKey = process.env.MODEL_API_KEY || process.env.DEEPSEEK_API_KEY;
const baseURL = process.env.MODEL_BASE_URL || DEFAULT_BASE_URL;

export const model = process.env.MODEL_NAME || process.env.DEEPSEEK_MODEL || "deepseek-flash";

export function isModelConfigured(): boolean {
  return Boolean(apiKey);
}

export function getModelClient(): OpenAI {
  if (!apiKey) throw new Error("请在 .env 中设置 DEEPSEEK_API_KEY 后重启服务。");
  return new OpenAI({ apiKey, baseURL });
}
