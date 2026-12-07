// The paid product: a short coaching answer from Gemini, with a deterministic template fallback,
// so a paid call is always answered even if the model is down or unconfigured.
const PROMPT =
  "You are Coach, a concise business coach for small merchants and informal traders in emerging markets. " +
  "Answer in at most 90 words: one clear recommendation, two concrete next steps, and one number to track this week. " +
  "Plain text, no markdown headings.";
const DEFAULT_QUESTION = "How do I grow my small shop?";
const MAX_QUESTION_CHARS = 500;

const templateAnswer = (q) =>
  `Coach: for "${q}" — pick one metric for this week, run one small experiment against it, and review the number on Friday.`;

export async function coachAnswer(question, { apiKey, model, timeoutMs, fetch: fetchImpl = fetch, log = console }) {
  const q = String(question ?? "").trim().slice(0, MAX_QUESTION_CHARS) || DEFAULT_QUESTION;
  if (!apiKey) return { answer: templateAnswer(q), source: "template" };
  try {
    const res = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: PROMPT }] },
        contents: [{ role: "user", parts: [{ text: q }] }],
        generationConfig: { maxOutputTokens: 300, temperature: 0.6, thinkingConfig: { thinkingBudget: 0 } },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const text = (await res.json()).candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim();
    if (!text) throw new Error("no text in response");
    return { answer: text, source: model };
  } catch (e) {
    log.warn(`Gemini failed (${e.message}); using the template answer`);
    return { answer: templateAnswer(q), source: "template" };
  }
}
