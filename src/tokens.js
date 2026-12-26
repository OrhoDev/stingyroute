// The one place request size is estimated. Text is about three characters a token. Base64 image bytes are not text,
// so each image counts as a fixed amount.
export const IMAGE_TOKEN_ESTIMATE = 800;

const DATA_IMAGE_URL = /^data:image\/[a-z0-9+.-]+(?:;[^;,]*)*;base64,/i;
const URL_PART_TYPES = new Set(["image_url", "input_image", "computer_screenshot"]);

export function estimateTokensFromText(text) {
  return Math.ceil(String(text || "").length / 3);
}

// An Anthropic image, or an OpenAI part that carries one. A tool schema property named `image_url` is neither.
const isImagePart = (value) => (value.type === "image" && Boolean(value.source || value.data || value.image_url)) || (URL_PART_TYPES.has(value.type) && Boolean(value.image_url));

export function estimateTokensFromBody(body) {
  let images = 0;
  const image = () => {
    images += 1;
    return "[image]";
  };
  const text = JSON.stringify(body, (key, value) => {
    if (typeof value === "string") return DATA_IMAGE_URL.test(value) ? image() : value;
    if (!value || typeof value !== "object") return value;
    // Gemini inline data of any type.
    if ((key === "inlineData" || key === "inline_data") && typeof value.data === "string") return image();
    return isImagePart(value) ? image() : value;
  });
  return estimateTokensFromText(text) + images * IMAGE_TOKEN_ESTIMATE;
}
