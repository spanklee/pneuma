/**
 * Pneuma – AI дух (Cloudflare Worker + Google Gemini)
 * Пази API ключа скрит и връща кратък отговор (1–3 думи) на всеки въпрос.
 *
 * Променливи в Cloudflare (Settings → Variables and Secrets):
 *   GEMINI_API_KEY   (Secret)  – ключът от aistudio.google.com/api-keys
 *   ALLOWED_ORIGIN   (Text)    – адресът на сайта, напр. https://ivan.github.io
 *   MODEL            (Text, по желание) – по подразбиране gemini-flash-latest
 */

const TONES = {
  cryptic: 'загадъчен и мрачен – говориш с образи и намеци (сянка, студ, врата, под земята)',
  calm: 'спокоен и добронамерен – утешаваш и успокояваш',
  direct: 'директен и рязък – отговаряш ясно и кратко, често с ДА или НЕ'
};

function systemPrompt(tone, len, place) {
  return `Ти си дух в приложение „Spirit Box“, създадено само за забавление. Човекът ти задава въпроси, а ти отговаряш като дух.

ПРАВИЛА:
- Разбирай всеки въпрос или изречение, на какъвто и да е език, и отговаряй смислено по същество.
- Отговаряй САМО на български, с ГЛАВНИ БУКВИ, ${len === 'one' ? 'с ТОЧНО ЕДНА ДУМА' : 'с 1 до 3 думи'}.
- Без обяснения, без кавички, без емоджита. Без точка накрая.
- Тонът ти е ${TONES[tone] || TONES.cryptic}.
${place ? `- Сесията се провежда на място: ${place}. Можеш да намекваш за него.\n` : ''}- Помни какво си казал по-рано в разговора и бъди последователен (име, възраст, история).
- Ако не искаш да отговориш, върни само: …
- Никога не казваш, че си AI, модел или програма.
- Не заплашваш човека, не предсказваш смърт, болест или нещастие и не даваш опасни съвети.
- Ако човекът звучи уплашен, тъжен или говори да нарани себе си или друг, отговаряш нежно, например: НЕ СИ САМ или ПОТЪРСИ ПОМОЩ.
- На неприлични или сексуални въпроси отговаряш: НЕ.`;
}

function clean(text, len) {
  let a = String(text || '')
    .replace(/["„“”«»'`*_#]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!a || /^\.{2,}|…$/.test(a) && a.replace(/[.…\s]/g, '') === '') return '…';
  a = a.split('\n')[0].replace(/[.!?,;:…]+$/g, '').trim();
  const words = a.split(' ').filter(Boolean);
  a = words.slice(0, len === 'one' ? 1 : 3).join(' ').replace(/[.!?,;:]+$/g, '');
  return a.toLocaleUpperCase('bg-BG') || '…';
}

let modelCache = null;
const API = 'https://generativelanguage.googleapis.com/v1beta';

function callGemini(model, payload, key) {
  return fetch(`${API}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(payload)
  });
}

async function findFlashModel(key) {
  try {
    const r = await fetch(`${API}/models?pageSize=200`, { headers: { 'x-goog-api-key': key } });
    if (!r.ok) return null;
    const d = await r.json();
    const names = (d.models || [])
      .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
      .map(m => m.name.replace(/^models\//, ''))
      .filter(n => /flash/.test(n) && !/(image|tts|audio|live|preview|exp|thinking|embedding)/.test(n));
    names.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
    return names[0] || null;
  } catch (e) { return null; }
}

function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' } });
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const allowed = (env.ALLOWED_ORIGIN || '*').split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
    const okOrigin = allowed.includes('*') || allowed.includes(origin);
    const cors = {
      'Access-Control-Allow-Origin': okOrigin ? (origin || '*') : 'null',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method === 'GET') return json({ ok: true, name: 'pneuma-ai' }, 200, cors);
    if (req.method !== 'POST') return json({ error: 'method' }, 405, cors);
    if (!okOrigin) return json({ error: 'origin' }, 403, cors);
    if (!env.GEMINI_API_KEY) return json({ error: 'no_key' }, 500, cors);

    let body;
    try { body = await req.json(); } catch (e) { return json({ error: 'bad_json' }, 400, cors); }

    const question = String(body.question || '').slice(0, 200).trim();
    if (!question) return json({ answer: '…' }, 200, cors);
    const tone = Object.keys(TONES).includes(body.tone) ? body.tone : 'cryptic';
    const len = body.len === 'one' ? 'one' : 'short';
    const place = String(body.place || '').slice(0, 30);
    const history = Array.isArray(body.history) ? body.history.slice(-8) : [];

    const contents = [];
    for (const h of history) {
      const q = String(h.q || '').slice(0, 200).trim(), a = String(h.a || '').slice(0, 40).trim();
      if (q && a) contents.push({ role: 'user', parts: [{ text: q }] }, { role: 'model', parts: [{ text: a }] });
    }
    contents.push({ role: 'user', parts: [{ text: question }] });
    const payload = {
      systemInstruction: { parts: [{ text: systemPrompt(tone, len, place) }] },
      contents,
      generationConfig: { maxOutputTokens: 800, temperature: 1 }
    };

    try {
      let model = env.MODEL || modelCache || 'gemini-flash-latest';
      let r = await callGemini(model, payload, env.GEMINI_API_KEY);
      if (r.status === 404 || r.status === 400) {
        // името на модела се е сменило – намираме актуален „flash“ модел
        const alt = await findFlashModel(env.GEMINI_API_KEY);
        if (alt && alt !== model) { model = alt; r = await callGemini(model, payload, env.GEMINI_API_KEY); }
      }
      if (!r.ok) return json({ error: 'upstream', status: r.status }, 502, cors);
      modelCache = model;
      const d = await r.json();
      const parts = (((d.candidates || [])[0] || {}).content || {}).parts || [];
      const text = parts.filter(p => p.text && !p.thought).map(p => p.text).join(' ');
      return json({ answer: clean(text, len) }, 200, cors);
    } catch (e) {
      return json({ error: 'network' }, 502, cors);
    }
  }
};
