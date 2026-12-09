const express = require("express");
const cors = require("cors");
const { GoogleGenerativeAI } = require("@google/generative-ai");

const app = express();
app.use(cors());
app.use(express.json({ limit: "25mb" }));

const PORT = process.env.PORT || 3000;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
const MOM_BACKEND_TOKEN = process.env.MOM_BACKEND_TOKEN || "";

const genAI = new GoogleGenerativeAI(GEMINI_API_KEY);

// Rota de saúde para manter o servidor ativo
app.get("/", (req, res) => res.status(200).send("MOM Backend Online"));
app.get("/health", (req, res) => res.status(200).json({ ok: true, status: "online" }));

// Middleware de autenticação pelo Token configurado na Torre Master
function validarToken(req, res, next) {
  if (!MOM_BACKEND_TOKEN) return next();
  const authHeader = req.headers.authorization || "";
  const tokenHeader = req.headers["x-mom-token"] || authHeader.replace(/^Bearer\s+/i, "");
  const tokenBody = req.body?.token || "";
  if (tokenHeader === MOM_BACKEND_TOKEN || tokenBody === MOM_BACKEND_TOKEN) {
    return next();
  }
  return res.status(401).json({ error: "Token inválido ou não autorizado." });
}

// Endpoint principal de IA (atende texto, histórico e imagens/cardápios)
app.post(["/api/chat", "/api/gerar", "/gerar", "/chat"], validarToken, async (req, res) => {
  try {
    if (!GEMINI_API_KEY) {
      return res.status(500).json({ error: "GEMINI_API_KEY não configurada no servidor." });
    }

    const {
      prompt,
      systemInstruction,
      model: requestedModel,
      imageBase64,
      mimeType,
      contents
    } = req.body || {};

    const modelName = requestedModel || "gemini-3.5-flash-lite";
    const model = genAI.getGenerativeModel({
      model: modelName,
      ...(systemInstruction ? { systemInstruction } : {})
    });

    let result;
    if (Array.isArray(contents) && contents.length > 0) {
      result = await model.generateContent({ contents });
    } else if (imageBase64) {
      const cleanBase64 = imageBase64.replace(/^data:[^;]+;base64,/, "");
      result = await model.generateContent([
        prompt || "Analise esta imagem.",
        {
          inlineData: {
            data: cleanBase64,
            mimeType: mimeType || "image/jpeg"
          }
        }
      ]);
    } else {
      if (!prompt) {
        return res.status(400).json({ error: "Campo 'prompt' obrigatório." });
      }
      result = await model.generateContent(prompt);
    }

    const text = result.response.text();
    return res.json({ ok: true, text, reply: text, resposta: text });
  } catch (err) {
    console.error("Erro no backend MOM:", err);
    return res.status(500).json({ error: err.message || "Erro interno na IA." });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Servidor MOM Backend rodando na porta ${PORT}`);
});
