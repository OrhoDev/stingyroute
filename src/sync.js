import { requestUpstream, readStream, joinUrl } from "./adapters/http.js";
import { atomicWriteJson, openRouterModelsCachePath } from "./config.js";

function isFreeModel(model) {
  const prompt = Number(model?.pricing?.prompt ?? model?.pricing?.input ?? 1);
  const completion = Number(model?.pricing?.completion ?? model?.pricing?.output ?? 1);
  const id = String(model?.id || "");
  return (prompt === 0 && completion === 0) || id.endsWith(":free") || id === "openrouter/free";
}

function supportsTools(model) {
  const params = model?.supported_parameters || [];
  return params.includes("tools") || params.includes("tool_choice") || Boolean(model?.supported_parameters == null);
}

function supportsVision(model) {
  const mods = model?.architecture?.input_modalities || model?.input_modalities || [];
  return mods.includes("image") || mods.includes("images");
}

export async function fetchOpenRouterModels(baseUrl = "https://openrouter.ai/api/v1") {
  const url = joinUrl(baseUrl, "models");
  const { res } = await requestUpstream({ url, method: "GET", headers: { accept: "application/json" }, timeoutMs: 30000 });
  const text = await readStream(res);
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`OpenRouter models HTTP ${res.statusCode}: ${text.slice(0, 200)}`);
  }
  const json = JSON.parse(text);
  return Array.isArray(json.data) ? json.data : [];
}

export async function runSync(config) {
  const openrouter = config.providers.find((p) => String(p.baseUrl).includes("openrouter.ai")) || {
    baseUrl: "https://openrouter.ai/api/v1",
  };
  const models = await fetchOpenRouterModels(openrouter.baseUrl);
  const free = models.filter(isFreeModel);
  const ranked = free
    .map((model) => ({
      id: model.id,
      tools: supportsTools(model),
      vision: supportsVision(model),
      name: model.name || model.id,
    }))
    .sort((a, b) => Number(b.tools) - Number(a.tools) || Number(b.vision) - Number(a.vision) || a.id.localeCompare(b.id));

  console.log("Active $0 OpenRouter models (tools/vision first):");
  for (const model of ranked.slice(0, 25)) {
    console.log(`- ${model.id}  tools:${model.tools ? "yes" : "no"}  vision:${model.vision ? "yes" : "no"}`);
  }

  const byId = new Map(models.map((m) => [m.id, m]));
  for (const provider of config.providers) {
    if (!String(provider.baseUrl).includes("openrouter.ai")) continue;
    const live = byId.get(provider.model);
    if (!live) {
      console.log(`WARN ${provider.id}: configured slug ${provider.model} no longer exists`);
      continue;
    }
    if (provider.isFree && !isFreeModel(live) && provider.model !== "openrouter/free") {
      console.log(`WARN ${provider.id}: ${provider.model} is no longer free`);
    }
  }
  try {
    atomicWriteJson(openRouterModelsCachePath(), {
      updatedAt: new Date().toISOString(),
      models: models.map((model) => model.id).filter((id) => typeof id === "string" && id),
    });
  } catch {
    // Catalog listing still succeeds if the cache file cannot be written.
  }
  return { models, free: ranked };
}
