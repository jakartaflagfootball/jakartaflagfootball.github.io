// Photo Room AI search: turns typed words into a CLIP fingerprint, away from the page's own thread.
// The model (about 125 MB) comes free from Hugging Face the first time and is then kept by the browser.
import * as T from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.0.2';

let ready = null;
const load = (id, dtype) => (ready ||= Promise.all([T.AutoTokenizer.from_pretrained(id), T.CLIPTextModelWithProjection.from_pretrained(id, { dtype })]));

self.onmessage = async ({ data: { text, model, dtype } }) => {
  try {
    const [tok, net] = await load(model, dtype);
    const { text_embeds: e } = await net(tok([text], { padding: true, truncation: true }));
    const v = Float32Array.from(e.data), n = Math.hypot(...v);
    self.postMessage({ text, v: v.map((x) => x / n) });
  } catch (err) { self.postMessage({ text, error: String(err?.message || err) }); }
};
