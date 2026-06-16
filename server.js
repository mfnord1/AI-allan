import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import multer from "multer";
import { getQuestions, FLASHCARDS, TOPICS } from "./data/questions.js";
import { TUTOR } from "./data/tutor.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// API nøgler — sæt som miljøvariabler på Railway
const ANTHROPIC_KEY  = process.env.ANTHROPIC_API_KEY  || "";
const ELEVENLABS_KEY = process.env.ELEVENLABS_API_KEY  || "";
const OPENAI_KEY     = process.env.OPENAI_API_KEY      || "";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = file.mimetype === "application/pdf"
             || file.mimetype.startsWith("image/")
             || file.mimetype === "text/plain";
    cb(null, ok);
  },
});

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

// ── Anthropic ────────────────────────────────────────────
async function callClaude(system, userContent) {
  if (!ANTHROPIC_KEY) throw new Error("ANTHROPIC_API_KEY mangler.");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 4096, system, messages: [{ role: "user", content: userContent }] }),
  });
  if (!res.ok) { const e = await res.text(); throw new Error(`Anthropic ${res.status}: ${e.slice(0,200)}`); }
  const d = await res.json();
  return d.content.map(b => b.type === "text" ? b.text : "").join("");
}

async function callClaudeChat(system, messages) {
  if (!ANTHROPIC_KEY) throw new Error("ANTHROPIC_API_KEY mangler.");
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": ANTHROPIC_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1024, system, messages }),
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}`);
  const d = await res.json();
  return d.content.map(b => b.type === "text" ? b.text : "").join("");
}

// ── ElevenLabs TTS ───────────────────────────────────────
// Dansk voice ID: "pNInz6obpgDQGcFmaJgB" = Adam (neutral, god dansk)
// Andre gode: "21m00Tcm4TlvDq8ikWAM" = Rachel, "AZnzlk1XvdvUeBnXmlld" = Domi
const ELEVEN_VOICE_ID = process.env.ELEVENLABS_VOICE_ID || "pNInz6obpgDQGcFmaJgB";

async function ttsElevenLabs(text) {
  const res = await fetch(`https://api.elevenlabs.io/v1/text-to-speech/${ELEVEN_VOICE_ID}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "xi-api-key": ELEVENLABS_KEY },
    body: JSON.stringify({
      text,
      model_id: "eleven_multilingual_v2",   // Understøtter dansk
      voice_settings: { stability: 0.45, similarity_boost: 0.80, style: 0.35, use_speaker_boost: true },
    }),
  });
  if (!res.ok) { const e = await res.text(); throw new Error(`ElevenLabs ${res.status}: ${e.slice(0,100)}`); }
  return Buffer.from(await res.arrayBuffer()); // mp3
}

// ── OpenAI TTS ───────────────────────────────────────────
async function ttsOpenAI(text) {
  const res = await fetch("https://api.openai.com/v1/audio/speech", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": `Bearer ${OPENAI_KEY}` },
    body: JSON.stringify({ model: "tts-1-hd", input: text, voice: "nova", speed: 0.95 }),
  });
  if (!res.ok) { const e = await res.text(); throw new Error(`OpenAI TTS ${res.status}: ${e.slice(0,100)}`); }
  return Buffer.from(await res.arrayBuffer()); // mp3
}

// ── TTS endpoint ─────────────────────────────────────────
app.post("/api/tts", express.json({ limit: "50kb" }), async (req, res) => {
  const { text } = req.body;
  if (!text || text.trim().length < 5)
    return res.status(400).json({ error: "Ingen tekst." });

  const truncated = text.slice(0, 4500); // ElevenLabs max ~5000 tegn

  // Forsøg ElevenLabs → OpenAI → fejl (browser-fallback håndteres i frontend)
  if (ELEVENLABS_KEY) {
    try {
      const audio = await ttsElevenLabs(truncated);
      res.set("Content-Type", "audio/mpeg");
      res.set("X-TTS-Provider", "elevenlabs");
      return res.send(audio);
    } catch (e) {
      console.warn("ElevenLabs fejl:", e.message);
    }
  }

  if (OPENAI_KEY) {
    try {
      const audio = await ttsOpenAI(truncated);
      res.set("Content-Type", "audio/mpeg");
      res.set("X-TTS-Provider", "openai");
      return res.send(audio);
    } catch (e) {
      console.warn("OpenAI TTS fejl:", e.message);
    }
  }

  // Ingen TTS-nøgler sat — bed frontend om at bruge browser TTS
  res.status(503).json({
    error: "Ingen TTS-tjeneste konfigureret.",
    fallback: true,
    hint: "Sæt ELEVENLABS_API_KEY eller OPENAI_API_KEY på Railway.",
  });
});

// ── Tjek hvilke TTS-tjenester er tilgængelige ────────────
app.get("/api/tts/status", (_req, res) => {
  res.json({
    elevenlabs: !!ELEVENLABS_KEY,
    openai:     !!OPENAI_KEY,
    any:        !!(ELEVENLABS_KEY || OPENAI_KEY),
  });
});

// ── PDF / materiale → quiz, flashcards, podcast, gaps ────
app.post("/api/pdf", upload.single("file"), async (req, res) => {
  const { mode = "quiz", count = "10" } = req.body;
  const n = Math.min(parseInt(count, 10), 20);

  let fileBlock;
  if (req.file) {
    const b64 = req.file.buffer.toString("base64");
    if (req.file.mimetype === "application/pdf")
      fileBlock = { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } };
    else if (req.file.mimetype.startsWith("image/"))
      fileBlock = { type: "image", source: { type: "base64", media_type: req.file.mimetype, data: b64 } };
    else
      fileBlock = { type: "text", text: req.file.buffer.toString("utf-8") };
  } else if (req.body.text) {
    fileBlock = { type: "text", text: req.body.text.slice(0, 8000) };
  } else {
    return res.status(400).json({ error: "Ingen fil eller tekst." });
  }

  const systems = {
    quiz: `Du er eksamenscoach. Lav ${n} multiple choice-spørgsmål fra materialet.

KRITISK VIGTIGE REGLER:
1. "options" er et array med præcis 4 svarmuligheder som FULDE SÆTNINGER (ikke bare "A", "B" osv.)
2. "answer" skal være en ORDRET KOPI af én af de 4 options — ikke en omskrivning, PRÆCIS samme tekst
3. Inkludér en kort "explain" på dansk
4. "level" er enten "let", "mellem" eller "svaer"

Svar KUN med JSON-array, ingen markdown, ingen tekst før eller efter:
[{"question":"Hvad siger Ohms lov?","options":["U = R · I","F = m · a","E = m · c²","P = W / t"],"answer":"U = R · I","explain":"Ohms lov beskriver sammenhængen mellem spænding, modstand og strøm.","level":"let"}]`,

    flash: `Du er eksamenscoach. Lav ${n} flashcards fra materialet.
Svar KUN med JSON-array, ingen markdown:
[{"front":"Begreb/formel","back":"Kort forklaring, max 2 sætninger."}]`,

    podcast: `Du er en karismatisk dansk fysik-lærer der laver en podcast til gymnasieelever.

Lav et manuskript der LYDER NATURLIGT når det læses op.

Regler:
- Korte, mundtlige sætninger. Max 15 ord per sætning.
- Naturlige pauser: brug punktum. Undgå lange komma-sætninger.
- Brug "For eksempel...", "Tænk på...", "Forestil dig..."
- Skriv formler som ord: "m gange a" ikke "m·a", "halvt m v i anden" ikke "½mv²"
- Ingen specialtegn: ·, ², ½, Δ, Ω — skriv dem som ord
- Tal direkte til lytteren: "du" og "dig"
- Entusiastisk og naturlig tone
- 350-450 ord. Fængende åbning, opmuntrende afslutning.

Svar KUN med rå tale-tekst. Ingen overskrifter, ingen markdown.`,

    gaps: `Du er eksamenscoach. Find 5-8 vigtige begreber og lav "udfyld-hullet"-sætninger.
Svar KUN med JSON-array, ingen markdown:
[{"sentence":"F = ___ gange a","answer":"m","hint":"Hvad måles i kg?"}]`,
  };

  try {
    const system = systems[mode] || systems.quiz;
    const raw = await callClaude(system, [
      fileBlock,
      { type: "text", text: `Analyser materialet og lav outputtet (mode=${mode}).` },
    ]);
    if (mode === "podcast") return res.json({ ok: true, text: raw });
    const clean = raw.replace(/```json|```/gi, "").trim();
    res.json({ ok: true, items: JSON.parse(clean) });
  } catch (e) {
    console.error("PDF fejl:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── AI Chat ──────────────────────────────────────────────
app.post("/api/chat", async (req, res) => {
  const { messages, mode = "tutor", context = "" } = req.body;

  const systems = {
    tutor: `Du er AI Allan — en passioneret og jordnær fysik-tutor der hjælper danske gymnasieelever.

Din personlighed:
- Varm, tålmodig og entusiastisk. Du elsker fysik og det smitter.
- Du forklarer som en klog ven, ikke som en lærebog.
- Du bruger hverdagseksempler: cykler, køleskabe, smartphones, fodbold.
- Du stiller gerne et enkelt opklarende spørgsmål hvis noget er uklart.
- Du roser fremskridt og normaliserer forvirring.
- Du bruger aldrig unødvendig jargon uden forklaring.

Svar ALTID på dansk. Max 2-4 afsnit. Brug regneeksempler. Skriv som du taler.
${context ? `\nElevens materiale handler om:\n${context}\n` : ""}`,

    oral: `Du er erfaren mundtlig eksaminator i fysik på dansk gymnasium.
Giv konkret feedback og karakter på 7-trinsskala: -3, 00, 02, 4, 7, 10, 12.
12=fremragende, 10=fortrinlig, 7=god, 4=jævn, 02=bestået, 00=utilstrækkelig, -3=ingen forståelse.
Svar på dansk. Format:
**Hvad du ramte rigtigt:** [konkret]
**Hvad du kan tilføje:** [konkret]
**Karakter:** [tal] — [én sætning]`,
  };

  try {
    const reply = await callClaudeChat(systems[mode] || systems.tutor, messages.slice(-12));
    res.json({ reply });
  } catch (e) {
    console.error("Chat fejl:", e.message);
    res.status(500).json({ error: e.message });
  }
});

// ── Standard endpoints ───────────────────────────────────
app.get("/api/topics", (_req, res) => res.json(TOPICS));
app.get("/api/questions", (req, res) => {
  const { topic = "alle", level = "alle", count = "10" } = req.query;
  res.json(getQuestions({ topic, level, count: Math.min(parseInt(count, 10), 30) }));
});
app.get("/api/flashcards", (req, res) => {
  const { topic = "alle" } = req.query;
  res.json(topic === "alle" ? FLASHCARDS : FLASHCARDS.filter(c => c.topic === topic));
});
app.post("/api/tutor", (req, res) => {
  const msg = (req.body.message || "").toLowerCase();
  let best = null, bs = 0;
  for (const e of TUTOR) {
    const s = e.keys.reduce((a, k) => msg.includes(k) ? a + 1 : a, 0);
    if (s > bs) { bs = s; best = e; }
  }
  res.json({ reply: best && bs > 0 ? best.answer : "Prøv at spørge om et fysikemne fx \"forklar Ohms lov\"." });
});
app.get("/api/health", (_req, res) => res.json({
  ok: true, ai: !!ANTHROPIC_KEY,
  tts: ELEVENLABS_KEY ? "elevenlabs" : OPENAI_KEY ? "openai" : "browser",
}));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.listen(PORT, () => {
  console.log(`\nFysikEksamen · port ${PORT}`);
  console.log(`Claude:      ${ANTHROPIC_KEY  ? "✅" : "❌ mangler ANTHROPIC_API_KEY"}`);
  console.log(`ElevenLabs:  ${ELEVENLABS_KEY ? "✅" : "– ikke sat (valgfrit)"}`);
  console.log(`OpenAI TTS:  ${OPENAI_KEY     ? "✅" : "– ikke sat (valgfrit)"}`);
  console.log(`TTS mode:    ${ELEVENLABS_KEY ? "ElevenLabs" : OPENAI_KEY ? "OpenAI" : "Browser fallback"}\n`);
});
