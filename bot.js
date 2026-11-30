const { Client, LocalAuth } = require("whatsapp-web.js");
const { GoogleGenerativeAI } = require("@google/generative-ai");
const admin = require("firebase-admin");
const axios = require("axios");
const cheerio = require("cheerio");
const fs = require("fs");
const path = require("path");

process.on("unhandledRejection", (reason) => {
  console.error("Unhandled Rejection:", reason && reason.message ? reason.message : reason);
});

process.on("uncaughtException", (err) => {
  console.error("Uncaught Exception:", err && err.message ? err.message : err);
});

// ============================================================================
// 1. INICIALIZAÇÃO MULTI-LOJA (LÊ loja.json + serviceAccountKey.json)
// ============================================================================
const lojaConfigPath = path.join(__dirname, "loja.json");
if (!fs.existsSync(lojaConfigPath)) {
  fs.writeFileSync(lojaConfigPath, JSON.stringify({ lojaId: "pastel_itu" }, null, 2));
}
const { lojaId } = JSON.parse(fs.readFileSync(lojaConfigPath, "utf8"));
const BASE_PATH = `mom_clientes/${lojaId}`;

console.log(`[${lojaId}] Iniciando MOM_Bot...`);

const serviceAccount = require("./serviceAccountKey.json");
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: "https://plataforma-mom-default-rtdb.firebaseio.com"
});
const db = admin.database();

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || fs.readFileSync(path.join(__dirname, "gemini.key"), "utf8").trim();

function esperar(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function montarCadeiaGemini() {
  return [
    { rotulo: "Rota 1 (gemini-3.8-flash padrão)", modelo: "gemini-3.8-flash", apiVersion: undefined, esperaMs: 1200 },
    { rotulo: "Rota 2 (gemini-3.8-flash v1beta)", modelo: "gemini-3.8-flash", apiVersion: "v1beta", esperaMs: 2000 },
    { rotulo: "Rota 3 (gemini-3.8-flash v1)", modelo: "gemini-3.8-flash", apiVersion: "v1", esperaMs: 2800 },
    { rotulo: "Rota 4 (gemini-3.8-flash nova instância)", modelo: "gemini-3.8-flash", apiVersion: undefined, esperaMs: 3600 },
    { rotulo: "Rota 5 (gemini-3.8-flash v1beta backoff)", modelo: "gemini-3.8-flash", apiVersion: "v1beta", esperaMs: 4800 },
    { rotulo: "Rota 6 (gemini-3.8-flash v1 final)", modelo: "gemini-3.8-flash", apiVersion: "v1", esperaMs: 0 }
  ];
}

async function gerarRespostaGemini(conteudoPrompt) {
  const cadeia = montarCadeiaGemini();
  let ultimoErro = null;

  for (let i = 0; i < cadeia.length; i++) {
    const etapa = cadeia[i];
    try {
      const clienteIA = new GoogleGenerativeAI(GEMINI_API_KEY);
      const opcoesModelo = { model: etapa.modelo };
      const opcoesChamada = etapa.apiVersion ? { apiVersion: etapa.apiVersion } : undefined;
      const modelo = clienteIA.getGenerativeModel(opcoesModelo, opcoesChamada);
      const result = await modelo.generateContent(conteudoPrompt);
      const texto = result && result.response ? result.response.text().trim() : "";
      if (texto) {
        if (i > 0) {
          console.log(`[IA] Resposta obtida na ${etapa.rotulo}`);
        }
        return texto;
      }
    } catch (err) {
      ultimoErro = err;
      const msgErro = err && err.message ? err.message : String(err);
      console.error(`[IA - ${etapa.rotulo} - ${i + 1}/${cadeia.length}] Falhou:`, msgErro);
      if (etapa.esperaMs > 0) {
        await esperar(etapa.esperaMs);
      }
    }
  }

  throw ultimoErro || new Error("Todas as 6 etapas da cadeia Gemini falharam.");
}

async function limparEstadoDigitando(chatObj) {
  try {
    if (chatObj && typeof chatObj.clearState === "function") {
      await chatObj.clearState();
    }
  } catch {}
}

let infoLoja = { nome: lojaId, nomeIA: "Méllani", dataVencimento: "2030-12-31", bloqueadoManual: false };
let configLoja = {};
let cardapioOnline = "";
let cardapioLocal = "";
let dashboardHeartbeat = 0;
let suporteWhatsappGlobal = "5519994489707";

const pausaHumanaAte = new Map();
const bufferMensagens = new Map();
const timersAgrupamento = new Map();
const historicoChats = new Map();
const followUpTimers = new Map();
const followUpJaEnviado = new Set();

function obterConfigAtendimento() {
  const at = configLoja.atendimento || {};
  const temAtendenteWhatsapp = at.temAtendenteWhatsapp === true;
  const pausaMin = Math.max(1, Number(at.pausaHumanaMin ?? configLoja.pausaHumanaMin ?? 20) || 20);
  const chamarHumanoAoFalhar = temAtendenteWhatsapp ? (at.chamarHumanoAoFalhar !== false) : false;
  const telefoneContato = (at.telefoneContato || configLoja.telefoneContato || "").trim();
  const enderecoContato = (at.enderecoContato || configLoja.infoEndereco || "").trim();
  const modoHorarioHumano = at.modoHorarioHumano || "mesmo_horario_loja";
  const horarioHumano = (
    modoHorarioHumano === "horario_especifico" && at.horarioHumano
      ? at.horarioHumano
      : "mesmo horário de funcionamento da loja"
  ).trim();
  const alertaSonoroHumano = temAtendenteWhatsapp ? (at.alertaSonoroHumano !== false) : false;

  return {
    temAtendenteWhatsapp,
    pausaMin,
    chamarHumanoAoFalhar,
    telefoneContato,
    enderecoContato,
    modoHorarioHumano,
    horarioHumano,
    alertaSonoroHumano
  };
}

function pausarChatPorMinutos(chatId, minutos) {
  const duracaoMs = Math.max(1, Number(minutos) || 20) * 60000;
  pausaHumanaAte.set(chatId, Date.now() + duracaoMs);
}

// ============================================================================
// 2. ESCUTAS EM TEMPO REAL NO FIREBASE
// ============================================================================
db.ref("mom_global/suporteWhatsapp").on("value", (s) => {
  if (s.exists()) suporteWhatsappGlobal = String(s.val()).replace(/\D/g, "");
});

db.ref(`${BASE_PATH}/info`).on("value", (s) => {
  if (s.exists()) infoLoja = { ...infoLoja, ...s.val() };
});

db.ref(`${BASE_PATH}/config`).on("value", (s) => {
  if (s.exists()) configLoja = s.val();
});

db.ref(`${BASE_PATH}/cardapio_online`).on("value", (s) => {
  cardapioOnline = s.val() || "";
});

db.ref(`${BASE_PATH}/cardapio_local`).on("value", (s) => {
  cardapioLocal = s.val() || "";
});

db.ref(`${BASE_PATH}/status/dashboardHeartbeat`).on("value", (s) => {
  dashboardHeartbeat = Number(s.val() || 0);
});

// ============================================================================
// 3. ASSINATURA, PAUSA DE EMERGÊNCIA & HORÁRIOS
// ============================================================================
function assinaturaValida() {
  if (infoLoja.bloqueadoManual) return false;
  if (!infoLoja.dataVencimento) return true;
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  const venc = new Date(infoLoja.dataVencimento + "T23:59:59");
  return venc >= hoje;
}

function verificarStatusLoja() {
  if (configLoja.pausaEmergenciaAte && Date.now() < configLoja.pausaEmergenciaAte) {
    const horaVolta = new Date(configLoja.pausaEmergenciaAte).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    return { aberta: false, motivo: `Estamos em uma pausa rápida na cozinha e retornamos às ${horaVolta}.` };
  }

  const agora = new Date();
  const dia = String(agora.getDay());
  const horarios = configLoja.horarios || {};
  const h = horarios[dia];

  if (!h || !h.ativo) return { aberta: false, motivo: "Hoje estamos fechados (folga semanal)." };

  const minAtual = agora.getHours() * 60 + agora.getMinutes();
  const [hi, mi] = h.inicio.split(":").map(Number);
  const [hf, mf] = h.fim.split(":").map(Number);
  const minIni = hi * 60 + mi;
  const minFim = hf * 60 + mf;

  if (configLoja.modoPresenca) {
    const painelAtivo = Date.now() - dashboardHeartbeat < 45000;
    if (painelAtivo && minAtual <= minFim) return { aberta: true };
    return { aberta: false, motivo: `No momento estamos fechados. Nosso horário hoje é das ${h.inicio} às ${h.fim}.` };
  }

  if (minAtual >= minIni && minAtual <= minFim) return { aberta: true };
  return { aberta: false, motivo: `No momento estamos fechados. Atendemos hoje das ${h.inicio} às ${h.fim}.` };
}

function obterPrazosComDemanda() {
  let prep = configLoja.tempoPreparo || "20 a 30 minutos";
  let env = configLoja.tempoEnvio || "35 a 50 minutos";
  if (configLoja.modoDemanda === "intenso") {
    prep += " (+15 min devido ao movimento intenso)";
    env += " (+15 min devido ao movimento intenso)";
  } else if (configLoja.modoDemanda === "chuva") {
    prep += " (+30 min devido à chuva / alta demanda)";
    env += " (+30 min devido à chuva / alta demanda)";
  }
  return { prep, env };
}

// ============================================================================
// 4. CÁLCULO DE FRETE POR KM VIA CEP (GRATUITO)
// ============================================================================
function calcularDistanciaKm(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLon / 2) ** 2;
  const distLinhaReta = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Number((distLinhaReta * 1.28).toFixed(1));
}

async function obterCoordenadasCep(cepRaw) {
  const cep = String(cepRaw).replace(/\D/g, "");
  if (cep.length !== 8) return null;
  try {
    const { data } = await axios.get(`https://brasilapi.com.br/api/cep/v2/${cep}`, { timeout: 6000 });
    if (data.location && data.location.coordinates && data.location.coordinates.latitude) {
      return {
        lat: Number(data.location.coordinates.latitude),
        lng: Number(data.location.coordinates.longitude),
        endereco: `${data.street || ""}, ${data.neighborhood || ""} - ${data.city || ""}`
      };
    }
    const query = encodeURIComponent(`${data.street || ""}, ${data.city || ""}, ${data.state || ""}, Brasil`);
    const nom = await axios.get(`https://nominatim.openstreetmap.org/search?format=json&q=${query}&limit=1`, {
      headers: { "User-Agent": "MOM-Atendimento/2.2" },
      timeout: 6000
    });
    if (nom.data && nom.data[0]) {
      return {
        lat: Number(nom.data[0].lat),
        lng: Number(nom.data[0].lon),
        endereco: `${data.street || ""}, ${data.neighborhood || ""} - ${data.city || ""}`
      };
    }
  } catch {}
  return null;
}

async function calcularTaxaPorCepCliente(cepCliente) {
  const ent = configLoja.entrega || {};
  if (ent.modo !== "km" || !ent.cepOrigem) return null;

  const orig = ent.latOrigem && ent.lngOrigem
    ? { lat: ent.latOrigem, lng: ent.lngOrigem }
    : await obterCoordenadasCep(ent.cepOrigem);
  const dest = await obterCoordenadasCep(cepCliente);

  if (!orig || !dest) return null;
  const km = calcularDistanciaKm(orig.lat, orig.lng, dest.lat, dest.lng);
  if (ent.raioMaxKm && km > Number(ent.raioMaxKm)) {
    return { foraDeArea: true, km, endereco: dest.endereco };
  }

  const faixas = (ent.faixasKm || "")
    .split("\n")
    .map((l) => l.split(":").map((x) => x.trim()))
    .filter((p) => p.length === 2 && !isNaN(Number(p[0])))
    .map(([maxKm, val]) => ({ maxKm: Number(maxKm), valor: Number(val.replace(",", ".")) }))
    .sort((a, b) => a.maxKm - b.maxKm);

  const faixaEncontrada = faixas.find((f) => km <= f.maxKm);
  if (!faixaEncontrada) return { foraDeArea: true, km, endereco: dest.endereco };
  return { foraDeArea: false, km, valor: faixaEncontrada.valor, endereco: dest.endereco };
}

// ============================================================================
// 5. PIX AUTOMÁTICO (MERCADO PAGO / ASAAS)
// ============================================================================
async function gerarCobrancaPix(valorTotal, descricao, pedidoId) {
  const pag = configLoja.pagamentos || {};
  const prov = pag.provedorPix || "mercadopago";
  const token = pag.apiToken;
  if (!token || prov === "chave_direta") return null;

  try {
    if (prov === "mercadopago") {
      const expira = new Date(Date.now() + (Number(pag.expiracaoMin || 15) * 60000)).toISOString();
      const { data } = await axios.post(
        "https://api.mercadopago.com/v1/payments",
        {
          transaction_amount: Number(valorTotal.toFixed(2)),
          description: descricao,
          payment_method_id: "pix",
          date_of_expiration: expira,
          payer: { email: `cliente_${pedidoId}@momdelivery.com.br` }
        },
        { headers: { Authorization: `Bearer ${token}`, "X-Idempotency-Key": pedidoId } }
      );
      return {
        txId: String(data.id),
        copiaECola: data.point_of_interaction.transaction_data.qr_code
      };
    }

    if (prov === "asaas") {
      const cust = await axios.post(
        "https://api.asaas.com/v3/customers",
        { name: `Cliente ${pedidoId}`, cpfCnpj: "00000000000" },
        { headers: { access_token: token } }
      );
      const cob = await axios.post(
        "https://api.asaas.com/v3/payments",
        {
          customer: cust.data.id,
          billingType: "PIX",
          value: Number(valorTotal.toFixed(2)),
          dueDate: new Date().toISOString().split("T")[0],
          description: descricao
        },
        { headers: { access_token: token } }
      );
      const qr = await axios.get(`https://api.asaas.com/v3/payments/${cob.data.id}/pixQrCode`, {
        headers: { access_token: token }
      });
      return { txId: cob.data.id, copiaECola: qr.data.payload };
    }
  } catch (err) {
    console.error("Erro ao gerar Pix:", err.response ? err.response.data : err.message);
  }
  return null;
}

async function consultarStatusPix(txId) {
  const pag = configLoja.pagamentos || {};
  const prov = pag.provedorPix || "mercadopago";
  const token = pag.apiToken;
  if (!token || !txId) return "PENDENTE";

  try {
    if (prov === "mercadopago") {
      const { data } = await axios.get(`https://api.mercadopago.com/v1/payments/${txId}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (data.status === "approved") return "PAGO";
      if (data.status === "cancelled" || data.status === "rejected") return "EXPIRADO";
    } else if (prov === "asaas") {
      const { data } = await axios.get(`https://api.asaas.com/v3/payments/${txId}`, {
        headers: { access_token: token }
      });
      if (data.status === "RECEIVED" || data.status === "CONFIRMED") return "PAGO";
    }
  } catch {}
  return "PENDENTE";
}

// ============================================================================
// 6. DETECÇÃO PADRÃO DE NAVEGADOR & CLIENTE WHATSAPP WEB
// ============================================================================
function resolverExecutavelChrome() {
  const userProfile = process.env.USERPROFILE || "";
  const localAppData = process.env.LOCALAPPDATA || "";

  const candidatos = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    localAppData ? path.join(localAppData, "Google\\Chrome\\Application\\chrome.exe") : "",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ];

  const cachePuppeteer = userProfile ? path.join(userProfile, ".cache\\puppeteer\\chrome") : "";
  if (cachePuppeteer && fs.existsSync(cachePuppeteer)) {
    try {
      const pastas = fs.readdirSync(cachePuppeteer).sort().reverse();
      for (const pasta of pastas) {
        const exe = path.join(cachePuppeteer, pasta, "chrome-win64", "chrome.exe");
        if (fs.existsSync(exe)) candidatos.unshift(exe);
      }
    } catch {}
  }

  for (const caminho of candidatos) {
    if (caminho && fs.existsSync(caminho)) {
      return caminho;
    }
  }

  return undefined;
}

const caminhoChrome = resolverExecutavelChrome();
console.log(`[${lojaId}] Navegador detectado:`, caminhoChrome || "padrão do Puppeteer");

const client = new Client({
  authStrategy: new LocalAuth({ clientId: `mom_${lojaId}` }),
  puppeteer: {
    headless: true,
    ...(caminhoChrome ? { executablePath: caminhoChrome } : {}),
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
  }
});

client.on("qr", (qr) => {
  db.ref(`${BASE_PATH}/whatsapp`).set({ conectado: false, trocando: false, qr });
  db.ref(`${BASE_PATH}/qrCode`).set(qr);
  db.ref(`${BASE_PATH}/status`).set("aguardando_qr");
});

client.on("ready", async () => {
  const numero = client.info && client.info.wid ? client.info.wid.user : "";
  await db.ref(`${BASE_PATH}/whatsapp`).set({ conectado: true, trocando: false, qr: "", numero });
  await db.ref(`${BASE_PATH}/qrCode`).set("");
  await db.ref(`${BASE_PATH}/status`).set("conectado");
  console.log(`[MOM - ${infoLoja.nome}] WhatsApp conectado (+${numero})`);
});

client.on("disconnected", () => {
  db.ref(`${BASE_PATH}/whatsapp`).update({ conectado: false, qr: "" });
  db.ref(`${BASE_PATH}/status`).set("desconectado");
});

setInterval(() => {
  db.ref(`${BASE_PATH}/status/botHeartbeat`).set(Date.now());
}, 30000);

// Verificador contínuo de Pix pago & notificações de saída para entrega
setInterval(async () => {
  const snap = await db.ref(`${BASE_PATH}/pedidos`).limitToLast(20).once("value");
  const pedidos = snap.val() || {};
  for (const [pid, p] of Object.entries(pedidos)) {
    if (p.statusPagamento === "AGUARDANDO_PIX" && p.txId) {
      const statusReal = await consultarStatusPix(p.txId);
      if (statusReal === "PAGO") {
        await db.ref(`${BASE_PATH}/pedidos/${pid}`).update({ statusPagamento: "PAGO", pagoEm: new Date().toLocaleTimeString("pt-BR") });
        const msgPago = (configLoja.pagamentos && configLoja.pagamentos.msgConfirmado)
          || "Pagamento confirmado com sucesso! ✅ Muito obrigada! Seu pedido já foi enviado para a cozinha e está sendo preparado. 😋";
        if (p.chatId) await client.sendMessage(p.chatId, msgPago);
      } else if (p.criadoTimestamp && Date.now() - p.criadoTimestamp > (Number((configLoja.pagamentos || {}).expiracaoMin || 15) * 60000)) {
        await db.ref(`${BASE_PATH}/pedidos/${pid}/statusPagamento`).set("EXPIRADO");
      }
    }

    if (p.notificarClientePago && p.chatId) {
      await db.ref(`${BASE_PATH}/pedidos/${pid}/notificarClientePago`).remove();
      const msgPago = (configLoja.pagamentos && configLoja.pagamentos.msgConfirmado)
        || "Pagamento confirmado com sucesso! ✅ Seu pedido já está na cozinha!";
      await client.sendMessage(p.chatId, msgPago);
    }

    if (p.dispararSaiuEntrega && p.chatId) {
      await db.ref(`${BASE_PATH}/pedidos/${pid}`).update({
        dispararSaiuEntrega: false,
        saiuEntregaNotificado: true
      });
      await client.sendMessage(
        p.chatId,
        "🛵 *Seu pedido acabou de sair para entrega!* Logo o entregador estará no seu endereço. Bom apetite! 😋"
      );
    }
  }
}, 6000);

// Chamados do botão "Suporte MOM" direto para o seu WhatsApp
db.ref("mom_suporte/chamados").on("child_added", async (snap) => {
  const c = snap.val();
  if (!c || c.notificadoWhatsapp || c.lojaId !== lojaId) return;
  try {
    if (client.info && suporteWhatsappGlobal) {
      const texto =
        `🛠️ *CHAMADO DE SUPORTE — MOM*\n` +
        `*Loja:* ${c.lojaNome}\n` +
        `*Usuário:* ${c.email}\n` +
        `*Data/Hora:* ${c.dataHora}\n` +
        `*Mensagem:* ${c.mensagem}`;
      await client.sendMessage(`${suporteWhatsappGlobal}@c.us`, texto);
      await snap.ref.update({ notificadoWhatsapp: true });
    }
  } catch (e) {
    console.error("Erro ao enviar chamado suporte:", e.message);
  }
});

function limparSessaoWhatsApp() {
  const pastasPossiveis = [
    path.join(__dirname, `.wwebjs_auth/session-mom_${lojaId}`),
    path.join(__dirname, ".wwebjs_auth")
  ];
  for (const p of pastasPossiveis) {
    try {
      if (fs.existsSync(p)) {
        fs.rmSync(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      }
    } catch (err) {
      console.error(`Aviso ao limpar sessão (${p}):`, err.message);
    }
  }
}

// Comandos remotos do painel
db.ref(`${BASE_PATH}/comandos`).on("value", async (snap) => {
  const cmd = snap.val() || {};

  if (cmd.reiniciarQr || cmd.trocarWhatsApp) {
    await db.ref(`${BASE_PATH}/comandos/reiniciarQr`).remove();
    await db.ref(`${BASE_PATH}/comandos/trocarWhatsApp`).remove();
    await db.ref(`${BASE_PATH}/whatsapp`).set({ conectado: false, trocando: true, qr: "" });
    await db.ref(`${BASE_PATH}/qrCode`).set("");
    await db.ref(`${BASE_PATH}/status`).set("reiniciando_qr");
    try {
      await client.destroy();
    } catch {}
    limparSessaoWhatsApp();
    process.exit(0);
  }

  if (cmd.extrairCardapioArquivo) {
    const arq = cmd.extrairCardapioArquivo;
    await db.ref(`${BASE_PATH}/comandos/extrairCardapioArquivo`).remove();
    try {
      const extraido = await gerarRespostaGemini([
        "Extraia todos os itens, sabores, tamanhos e preços deste cardápio em lista limpa organizada por categoria. Não invente preços.",
        { inlineData: { mimeType: arq.mimeType, data: arq.base64 } }
      ]);
      await db.ref(`${BASE_PATH}/cardapio_local`).set(extraido);
      incrementarMetrica("chamadasGemini");
    } catch (e) {
      console.error("Erro ao extrair cardápio por IA:", e.message);
    }
  }

  if (cmd.forcarSyncOnline && configLoja.urlCardapioOnline) {
    await db.ref(`${BASE_PATH}/comandos/forcarSyncOnline`).remove();
    try {
      const { data } = await axios.get(configLoja.urlCardapioOnline, { timeout: 10000 });
      const $ = cheerio.load(data);
      const textoSite = $("body").text().replace(/\s+/g, " ").trim().slice(0, 12000);
      const resTexto = await gerarRespostaGemini(
        `Organize os produtos e preços extraídos deste site de delivery em uma lista limpa por categoria:\n\n${textoSite}`
      );
      await db.ref(`${BASE_PATH}/cardapio_online`).set(resTexto);
      incrementarMetrica("chamadasGemini");
    } catch (e) {
      console.error("Erro sync online:", e.message);
    }
  }

  if (cmd.atualizarBot) {
    await db.ref(`${BASE_PATH}/comandos/atualizarBot`).remove();
    try {
      const repoRaw = "https://raw.githubusercontent.com/Miguel-Oliveira-de-Maria/plataforma-mom/main/bot.js";
      const { data } = await axios.get(repoRaw, { timeout: 10000 });
      fs.writeFileSync(path.join(__dirname, "bot.js"), data, "utf8");
      process.exit(0);
    } catch (e) {
      console.error("Erro auto-update:", e.message);
    }
  }
});

client.on("message_create", (msg) => {
  if (msg.fromMe && !msg.isStatus && msg.to && !msg.to.endsWith("@g.us")) {
    const { pausaMin } = obterConfigAtendimento();
    pausarChatPorMinutos(msg.to, pausaMin);
  }
});

client.on("message", async (msg) => {
  if (msg.fromMe || msg.isStatus) return;
  if (msg.from.endsWith("@g.us") || msg.from.endsWith("@broadcast")) return;
  if (!assinaturaValida()) return;

  const chatId = msg.from;
  if (pausaHumanaAte.has(chatId) && Date.now() < pausaHumanaAte.get(chatId)) return;

  let conteudo = msg.body || "";
  if (msg.hasMedia) {
    try {
      const media = await msg.downloadMedia();
      if (media && media.mimetype && media.mimetype.startsWith("audio/")) {
        conteudo = await gerarRespostaGemini([
          "Transcreva exatamente o que o cliente pediu neste áudio em português:",
          { inlineData: { mimeType: media.mimetype, data: media.data } }
        ]);
        incrementarMetrica("chamadasGemini");
      }
    } catch (e) {
      console.error("Erro ao transcrever áudio:", e.message);
    }
  }

  if (!conteudo || !conteudo.trim()) return;

  const atual = bufferMensagens.get(chatId) || [];
  atual.push(conteudo.trim());
  bufferMensagens.set(chatId, atual);

  if (timersAgrupamento.has(chatId)) clearTimeout(timersAgrupamento.get(chatId));
  timersAgrupamento.set(
    chatId,
    setTimeout(() => processarConversaAgrupada(chatId, msg), 3000)
  );
});

async function processarConversaAgrupada(chatId, msgOriginal) {
  const mensagens = bufferMensagens.get(chatId) || [];
  bufferMensagens.delete(chatId);
  timersAgrupamento.delete(chatId);
  if (mensagens.length === 0) return;

  const textoCliente = mensagens.join("\n");
  let nomeCliente = "Cliente";
  try {
    const contato = await msgOriginal.getContact();
    nomeCliente = contato.pushname || contato.name || "Cliente";
  } catch {}
  const telefone = chatId.replace(/@(c\.us|lid)/, "");

  const statusLoja = verificarStatusLoja();
  const nomeAtendente = infoLoja.nomeIA || "Méllani";
  const prazos = obterPrazosComDemanda();
  const atendCfg = obterConfigAtendimento();

  let infoFreteCep = "";
  const matchCep = textoCliente.match(/\b\d{5}-?\d{3}\b/);
  if (matchCep && configLoja.entrega && configLoja.entrega.modo === "km") {
    const calc = await calcularTaxaPorCepCliente(matchCep[0]);
    if (calc) {
      infoFreteCep = calc.foraDeArea
        ? `[CÁLCULO CEP ${matchCep[0]}]: Distância de ${calc.km} km (${calc.endereco}) — FORA DO RAIO MÁXIMO ATENDIDO.`
        : `[CÁLCULO CEP ${matchCep[0]}]: Distância de ${calc.km} km (${calc.endereco}) — TAXA DE ENTREGA EXATA: R$ ${calc.valor.toFixed(2)}.`;
    }
  }

  const hist = historicoChats.get(chatId) || [];
  hist.push(`Cliente: ${textoCliente}`);

  const regraAtendimentoHumano = atendCfg.temAtendenteWhatsapp
    ? `
- A loja POSSUI atendente humano no WhatsApp (disponibilidade: ${atendCfg.horarioHumano}).
- Quando o cliente pedir para falar com um atendente/humano, relatar um problema/reclamação ou quando você não conseguir resolver com segurança (${atendCfg.chamarHumanoAoFalhar ? "ATIVO" : "DESATIVADO"}): avise com simpatia que vai chamar/encaminhar para o atendente humano no WhatsApp e inclua no final da resposta a tag exata: [CHAMAR_HUMANO].
`
    : `
- A loja NÃO possui atendente humano dedicado no WhatsApp para resolver problemas ou ocorrências.
- Quando houver algum problema, reclamação ou caso que exija resolução direta/humana que você não consiga resolver, NÃO prometa atendente humano no WhatsApp: oriente o cliente com educação a entrar em contato pelo telefone da loja (${atendCfg.telefoneContato || "informado pela loja"}) ou ir pessoalmente até a loja (${atendCfg.enderecoContato || "endereço da loja"}).
`;

  const promptSistema = `
Você é ${nomeAtendente}, atendente virtual simpática, natural e objetiva do estabelecimento "${infoLoja.nome}".
Você SEMPRE responde a todas as mensagens do cliente, independentemente de a loja estar ABERTA ou FECHADA.

Status atual da loja: ${statusLoja.aberta ? "ABERTA" : `FECHADA (${statusLoja.motivo})`}.
Endereço/Telefone fixo da loja: ${configLoja.infoEndereco || "Não informado"}.
Avisos extras do dia: ${configLoja.avisoExtra || "Nenhum"}.
🚫 ITENS ESGOTADOS HOJE (NÃO VENDER, AVISAR QUE ACABOU E SUGERIR OUTRO): ${configLoja.itensEsgotados || "Nenhum"}.
Prazos atuais: Balcão/Retirada = ${prazos.prep} | Delivery = ${prazos.env}.

FONTES DE CARDÁPIO:
- Cardápio Online (${configLoja.urlCardapioOnline || "sem link"}):
${cardapioOnline || "(não configurado)"}
- Cardápio Local / Impresso / Catálogo:
${cardapioLocal || "(não configurado)"}

REGRAS DE ENTREGA (${(configLoja.entrega || {}).modo === "km" ? "POR KM VIA CEP" : "POR BAIRRO"}):
- Pedido mínimo para delivery (entrega): R$ ${(configLoja.entrega || {}).pedidoMinimo || 0} (não se aplica para retirada no balcão).
- Frete grátis acima de: R$ ${(configLoja.entrega || {}).freteGratisAcima || 0} (se 0, não há frete grátis automático).
- Tabela Bairros: ${(configLoja.entrega || {}).tabelaBairros || ""}
- Faixas KM: ${(configLoja.entrega || {}).faixasKm || ""}
${infoFreteCep}

CUPONS DE DESCONTO ATIVOS (APLICAR APENAS SE O CLIENTE INFORMAR O CÓDIGO, NUNCA SOBRE O FRETE):
${(configLoja.pagamentos || {}).cupons || "Nenhum cupom ativo."}

REGRAS DE PAGAMENTO, MAQUININHA & TROCO:
- Aceita Pix: ${(configLoja.pagamentos || {}).aceitaPix !== false ? "SIM" : "NÃO"}
- Aceita Cartão/Aproximação: ${(configLoja.pagamentos || {}).aceitaCartao !== false ? "SIM" : "NÃO"}
- Aceita Dinheiro: ${(configLoja.pagamentos || {}).aceitaDinheiro !== false ? "SIM" : "NÃO"}
- REGRA OBRIGATÓRIA DE MAQUININHA: Sempre que o cliente escolher CARTÃO (crédito ou débito) OU disser que não consegue pagar o Pix / só paga por aproximação, confirme que o entregador levará a maquininha, use FORMA_PAGAMENTO:CARTAO_MAQUININHA e inclua obrigatoriamente no RESUMO do pedido: "OBSERVACAO: ENVIAR MAQUININHA".
- REGRA OBRIGATÓRIA DE TROCO: Se o cliente escolher pagar em DINHEIRO, pergunte obrigatoriamente "Vai precisar de troco para quanto?" antes de finalizar o pedido, e deixe o valor do troco explícito no resumo do pedido!

REGRAS DE ATENDIMENTO HUMANO E CONTATO:
${regraAtendimentoHumano}

REGRAS DE ATENDIMENTO:
1. SEMPRE RESPONDA, mesmo com a loja FECHADA. Quando a loja estiver FECHADA: avise com simpatia que a loja está fechada no momento, informe o horário de funcionamento/reabertura e PERGUNTE SEMPRE ao cliente se ele quer deixar o pedido agendado para quando a loja abrir. Se ele quiser agendar, anote o pedido normalmente e coloque "AGENDADO PARA [HORÁRIO]" no RESUMO.
2. Quando a loja estiver ABERTA e houver link online ativo e o cliente quiser pedir delivery (sem fechar no chat), envie o link ${configLoja.urlCardapioOnline} com simpatia.
3. Quando o cliente confirmar o fechamento completo do pedido (normal ou agendado) no chat, inclua no final da sua resposta a tag oculta exata:
[PEDIDO_FECHADO|VALOR_TOTAL:00.00|FORMA_PAGAMENTO:PIX_OU_CARTAO_MAQUININHA_OU_DINHEIRO|RESUMO:itens, cupom se houver, endereco, pagamento, maquininha, troco e agendamento se houver aqui]

Histórico recente:
${hist.slice(-8).join("\n")}
`;

  let chatObj = null;
  try {
    chatObj = await msgOriginal.getChat();
    if (chatObj && typeof chatObj.sendStateTyping === "function") {
      await chatObj.sendStateTyping().catch(() => {});
    }

    let resposta = await gerarRespostaGemini(promptSistema);
    incrementarMetrica("chamadasGemini");
    incrementarMetrica("atendimentos");

    let acionarHumano = false;
    if (/\[CHAMAR_HUMANO\]/i.test(resposta)) {
      resposta = resposta.replace(/\[CHAMAR_HUMANO\]/gi, "").trim();
      if (atendCfg.temAtendenteWhatsapp) {
        acionarHumano = true;
        pausarChatPorMinutos(chatId, atendCfg.pausaMin);
      }
    }

    const matchPedido = resposta.match(/\[PEDIDO_FECHADO\|VALOR_TOTAL:([\d.,]+)\|FORMA_PAGAMENTO:([^|]+)\|RESUMO:([\s\S]+?)\]/);
    if (matchPedido) {
      resposta = resposta.replace(matchPedido[0], "").trim();
      const valorTotal = Number(matchPedido[1].replace(",", ".")) || 0;
      const formaPag = matchPedido[2].trim().toUpperCase();
      let resumoPedido = matchPedido[3].trim();
      const pedidoId = `ped_${Date.now()}`;

      const precisaMaquininha =
        formaPag.includes("CARTAO") ||
        formaPag.includes("CREDITO") ||
        formaPag.includes("DEBITO") ||
        formaPag.includes("MAQUININHA") ||
        /aproxima[çc][ãa]o|maquininha|cart[ãa]o/i.test(resumoPedido);

      if (precisaMaquininha && !/ENVIAR MAQUININHA/i.test(resumoPedido)) {
        resumoPedido = `⚠️ OBSERVAÇÃO: ENVIAR MAQUININHA\n${resumoPedido}`;
      }

      let statusPagamento = "NAO_PIX";
      let txId = "";

      if (formaPag.includes("PIX") && !precisaMaquininha && valorTotal > 0) {
        const cobPix = await gerarCobrancaPix(valorTotal, `Pedido ${infoLoja.nome}`, pedidoId);
        if (cobPix) {
          statusPagamento = "AGUARDANDO_PIX";
          txId = cobPix.txId;
          resposta += `\n\nTotal: *R$ ${valorTotal.toFixed(2)}*\nSegue o código *Pix Copia e Cola* (válido por ${(configLoja.pagamentos || {}).expiracaoMin || 15} min):\n\n${cobPix.copiaECola}\n\nAssim que o banco confirmar o pagamento, já te aviso por aqui e mando direto para a cozinha! 😊`;
        } else if ((configLoja.pagamentos || {}).chaveManual) {
          statusPagamento = "AGUARDANDO_PIX";
          resposta += `\n\nTotal: *R$ ${valorTotal.toFixed(2)}*\nChave Pix: *${configLoja.pagamentos.chaveManual}* (${configLoja.pagamentos.favorecidoManual || infoLoja.nome})\nAssim que confirmar no caixa, já enviamos para a cozinha!`;
        }
      }

      await db.ref(`${BASE_PATH}/pedidos/${pedidoId}`).set({
        cliente: nomeCliente,
        telefone,
        chatId,
        valorTotal,
        formaPagamento: precisaMaquininha ? "CARTAO_MAQUININHA" : formaPag,
        enviarMaquininha: precisaMaquininha,
        statusPagamento,
        txId,
        resumo: resumoPedido,
        hora: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
        criadoTimestamp: Date.now()
      });
      incrementarMetrica("linksEnviados");
    } else if (configLoja.urlCardapioOnline && resposta.includes(configLoja.urlCardapioOnline)) {
      incrementarMetrica("linksEnviados");
      agendarFollowUp15Min(chatId, nomeCliente);
    }

    hist.push(`${nomeAtendente}: ${resposta}`);
    historicoChats.set(chatId, hist);

    await limparEstadoDigitando(chatObj);
    await client.sendMessage(chatId, resposta);
    await db.ref(`${BASE_PATH}/logs`).push({
      cliente: nomeCliente,
      telefone,
      pergunta: textoCliente,
      resposta,
      ocorrencia: acionarHumano,
      solicitouHumano: acionarHumano,
      alertaSonoroHumano: acionarHumano ? atendCfg.alertaSonoroHumano : false,
      pausaHumanaMin: acionarHumano ? atendCfg.pausaMin : 0,
      hora: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
    });
  } catch (err) {
    await limparEstadoDigitando(chatObj);
    console.error("Erro no processamento IA:", err.message);
  }
}

function agendarFollowUp15Min(chatId, nomeCliente) {
  if (configLoja.followUpAtivo === false || followUpJaEnviado.has(chatId)) return;
  if (followUpTimers.has(chatId)) clearTimeout(followUpTimers.get(chatId));

  followUpTimers.set(
    chatId,
    setTimeout(async () => {
      if (!verificarStatusLoja().aberta || !assinaturaValida()) return;
      followUpJaEnviado.add(chatId);
      try {
        await client.sendMessage(
          chatId,
          `Oi, ${nomeCliente}! Passando só para confirmar se conseguiu finalizar seu pedido pelo link ou se ficou alguma dúvida nos sabores 😊`
        );
        incrementarMetrica("carrinhosRecuperados");
      } catch {}
    }, 15 * 60 * 1000)
  );
}

function incrementarMetrica(campo) {
  db.ref(`${BASE_PATH}/metricas/${campo}`).transaction((atual) => (atual || 0) + 1);
}

client.initialize();
