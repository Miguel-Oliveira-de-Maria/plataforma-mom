const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const { Client, LocalAuth } = require("whatsapp-web.js");
const qrcodeTerminal = require("qrcode-terminal");
const admin = require("firebase-admin");

// Carrega .env se o pacote dotenv estiver disponível na pasta do bot
try {
  require("dotenv").config();
} catch (_) {}

// ============================================================================
// 0. CONFIGURAÇÃO DO BACKEND CENTRALIZADO E NAVEGADOR LOCAL
// ============================================================================
const PASTA_BASE = __dirname;
const DEFAULT_BACKEND_URL = "https://mom-backend-01af.onrender.com";
const BACKEND_API_URL = (process.env.MOM_BACKEND_URL || DEFAULT_BACKEND_URL)
  .trim()
  .replace(/\/+$/, "");
const BACKEND_TOKEN = (process.env.MOM_BACKEND_TOKEN || "").trim();
const INTERVALO_KEEPALIVE_MS = 12 * 60 * 1000; // 12 minutos

function resolverExecutavelNavegador() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH && fs.existsSync(process.env.PUPPETEER_EXECUTABLE_PATH)) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  const candidatos = [
    "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
    "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
    process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe")
      : "",
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
  ].filter(Boolean);

  const encontrado = candidatos.find((caminho) => fs.existsSync(caminho));
  if (encontrado) {
    process.env.PUPPETEER_EXECUTABLE_PATH = encontrado;
    return encontrado;
  }
  return "";
}

const NAVEGADOR_DETECTADO = resolverExecutavelNavegador();

// ============================================================================
// 1. IDENTIFICAÇÃO OBRIGATÓRIA DA UNIDADE (SEM FALLBACK DE OUTRA LOJA)
// ============================================================================
function carregarLojaId() {
  const argIdx = process.argv.indexOf("--loja");
  if (argIdx !== -1 && process.argv[argIdx + 1]) {
    const idArg = String(process.argv[argIdx + 1]).trim();
    if (idArg) return idArg;
  }
  if (process.env.MOM_LOJA_ID && String(process.env.MOM_LOJA_ID).trim()) {
    return String(process.env.MOM_LOJA_ID).trim();
  }
  const lojaJsonPath = path.join(PASTA_BASE, "loja.json");
  if (fs.existsSync(lojaJsonPath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(lojaJsonPath, "utf8"));
      if (raw && raw.lojaId && String(raw.lojaId).trim()) {
        return String(raw.lojaId).trim();
      }
    } catch (err) {
      throw new Error(`Falha ao ler loja.json em ${lojaJsonPath}: ${err.message}`);
    }
  }
  throw new Error(
    "Unidade (lojaId) não informada. Configure loja.json na pasta do bot, passe --loja <id> ou defina MOM_LOJA_ID."
  );
}

const LOJA_ID = carregarLojaId();
const BASE_PATH = `mom_clientes/${LOJA_ID}`;

function resolverCredencialFirebase() {
  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    try {
      const parsed = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
      return admin.credential.cert(parsed);
    } catch (err) {
      console.warn("[FIREBASE] FIREBASE_SERVICE_ACCOUNT_JSON inválido, tentando fallback:", err.message);
    }
  }
  const keyPath = path.join(PASTA_BASE, "serviceAccountKey.json");
  if (fs.existsSync(keyPath)) {
    try {
      const serviceAccount = require(keyPath);
      return admin.credential.cert(serviceAccount);
    } catch (err) {
      console.warn("[FIREBASE] Falha ao ler serviceAccountKey.json local, usando applicationDefault:", err.message);
    }
  }
  return admin.credential.applicationDefault();
}

if (!admin.apps.length) {
  admin.initializeApp({
    credential: resolverCredencialFirebase(),
    databaseURL: process.env.FIREBASE_DB_URL || "https://plataforma-mom-default-rtdb.firebaseio.com"
  });
}

const db = admin.database();

// ============================================================================
// 2. ESTADO EM MEMÓRIA DA UNIDADE
// ============================================================================
let estadoLoja = {
  info: {
    nome: LOJA_ID,
    nomeIA: "Méllani",
    plano: "pro",
    dataVencimento: "",
    bloqueadoManual: false
  },
  config: {
    modoPresenca: true,
    modoDemanda: "normal",
    pausaEmergenciaAte: 0,
    tempoPreparo: "20 a 30 minutos",
    tempoEnvio: "35 a 50 minutos",
    pausaHumanaMin: 20,
    followUpAtivo: true,
    aceitarAgendamento: true,
    itensEsgotados: "",
    avisoExtra: "",
    infoEndereco: "",
    urlCardapioOnline: "",
    msgAniversario: "Feliz aniversário, {nome}! 🎂🎉 A equipe da loja deseja um dia incrível e cheio de coisas boas. Se for pedir hoje, manda um oi aqui!",
    atendimento: {
      temAtendenteWhatsapp: false,
      pausaHumanaMin: 20,
      chamarHumanoAoFalhar: true,
      modoHorarioHumano: "mesmo_horario_loja",
      horarioHumano: "18:00 às 23:00",
      alertaSonoroHumano: true,
      telefoneContato: "",
      enderecoContato: ""
    },
    fontes: {
      linkOnline: true,
      fotoImpresso: false,
      catalogoWpp: true,
      precosDuplos: true,
      fecharPedidoNoChat: false
    },
    entrega: {
      modo: "bairro",
      cepOrigem: "",
      enderecoOrigem: "",
      pedidoMinimo: 0,
      freteGratisAcima: 0,
      raioMaxKm: 10,
      tabelaBairros: "",
      faixasKm: ""
    },
    pagamentos: {
      aceitaPix: true,
      aceitaCartao: true,
      aceitaDinheiro: true,
      provedorPix: "mercadopago",
      apiToken: "",
      expiracaoMin: 15,
      chaveManual: "",
      favorecidoManual: "",
      msgConfirmado: "Pagamento confirmado com sucesso! ✅ Muito obrigada! Seu pedido já foi enviado para a cozinha e está sendo preparado. 😋",
      cupons: ""
    },
    horarios: {}
  },
  cardapioOnline: "",
  cardapioLocal: "",
  produtosSincronizados: [],
  clientes: {},
  status: {
    dashboardHeartbeat: 0
  }
};

const filaMensagensPorChat = new Map();
const pausaHumanaAtePorChat = new Map();
const followUpTimerPorChat = new Map();
const sugestaoAniversarioTimerPorChat = new Map();
const historicoConversaPorChat = new Map();
const pedidosMonitoradosPix = new Set();

let wppClient = null;
let wppConectado = false;
let wppNumero = "";
let wppQrAtual = "";
let processandoComando = false;
let ultimoEstadoLojaAberta = null;
let keepAliveIntervalId = null;

// ============================================================================
// 3. UTILITÁRIOS DE TEMPO, HORÁRIO, ANIVERSÁRIO E KEEP-ALIVE DO RENDER
// ============================================================================
function horaFormatadaBR(date = new Date()) {
  return date.toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" });
}

function ddMmHojeBR() {
  const agora = new Date();
  const partes = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    day: "2-digit",
    month: "2-digit"
  }).formatToParts(agora);
  const dia = partes.find((p) => p.type === "day")?.value || "01";
  const mes = partes.find((p) => p.type === "month")?.value || "01";
  return `${dia}/${mes}`;
}

function extrairDataDDMM(texto = "") {
  const match = String(texto || "").match(/\b([0-2]\d|3[01])\/(0\d|1[0-2])\b/);
  return match ? `${match[1]}/${match[2]}` : null;
}

function limparTelefone(raw = "") {
  return String(raw || "").replace(/\D/g, "");
}

function minutosDeHojeBR() {
  const agora = new Date();
  const str = agora.toLocaleTimeString("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  });
  const [h, m] = str.split(":").map(Number);
  return (h || 0) * 60 + (m || 0);
}

function diaSemanaHojeBR() {
  const diaNome = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    weekday: "short"
  }).format(new Date()).toLowerCase();
  const mapa = { sun: "0", mon: "1", tue: "2", wed: "3", thu: "4", fri: "5", sat: "6" };
  return mapa[diaNome] || String(new Date().getDay());
}

function parseHoraMinutos(hhmm = "00:00") {
  const [h, m] = String(hhmm).split(":").map(Number);
  return (isNaN(h) ? 0 : h) * 60 + (isNaN(m) ? 0 : m);
}

function verificarAssinaturaAtiva() {
  const info = estadoLoja.info || {};
  if (info.bloqueadoManual) return { ativa: false, motivo: "bloqueado_manual" };
  if (!info.dataVencimento) return { ativa: true, motivo: "sem_data_limite" };
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  const venc = new Date(`${info.dataVencimento}T23:59:59`);
  if (isNaN(venc.getTime()) || venc < hoje) {
    return { ativa: false, motivo: "vencida" };
  }
  return { ativa: true, motivo: "ok" };
}

function verificarLojaAberta() {
  const cfg = estadoLoja.config || {};
  if (cfg.pausaEmergenciaAte && Date.now() < Number(cfg.pausaEmergenciaAte)) {
    const horaVolta = new Date(Number(cfg.pausaEmergenciaAte)).toLocaleTimeString("pt-BR", {
      timeZone: "America/Sao_Paulo",
      hour: "2-digit",
      minute: "2-digit"
    });
    return { aberta: false, motivo: `pausa_emergencia (até ${horaVolta})` };
  }

  const dia = diaSemanaHojeBR();
  const grade = (cfg.horarios && cfg.horarios[dia]) || { ativo: true, inicio: "18:00", fim: "23:00" };

  if (!grade.ativo) {
    return { aberta: false, motivo: "dia_fechado" };
  }

  const agoraMin = minutosDeHojeBR();
  const iniMin = parseHoraMinutos(grade.inicio || "18:00");
  const fimMin = parseHoraMinutos(grade.fim || "23:00");

  if (cfg.modoPresenca) {
    const hbDash = Number((estadoLoja.status && estadoLoja.status.dashboardHeartbeat) || 0);
    const painelAberto = hbDash && (Date.now() - hbDash < 35000);
    if (!painelAberto) {
      return { aberta: false, motivo: "painel_fechado" };
    }
    if (agoraMin > fimMin) {
      return { aberta: false, motivo: `encerrado_as_${grade.fim}` };
    }
    return { aberta: true, motivo: "painel_ativo" };
  }

  if (agoraMin >= iniMin && agoraMin <= fimMin) {
    return { aberta: true, motivo: "grade_ativa" };
  }
  return { aberta: false, motivo: `fora_do_horario (${grade.inicio} às ${grade.fim})` };
}

async function pingarBackendHealth(motivo = "rotina") {
  if (!BACKEND_API_URL) return;
  const headers = {};
  if (BACKEND_TOKEN) {
    headers["x-mom-token"] = BACKEND_TOKEN;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    const res = await fetch(`${BACKEND_API_URL}/health`, {
      method: "GET",
      headers,
      signal: controller.signal
    });
    if (res.ok) {
      console.log(`[KEEP-ALIVE] Backend acordado (${motivo}) -> ${BACKEND_API_URL}/health`);
    } else {
      console.warn(`[KEEP-ALIVE] Status ${res.status} (${motivo}) em ${BACKEND_API_URL}/health`);
    }
  } catch (err) {
    console.log(`[KEEP-ALIVE] Acordando backend (${motivo})... (${err.message})`);
  } finally {
    clearTimeout(timeout);
  }
}

function avaliarEstadoLojaParaKeepAlive(origem = "atualizacao") {
  const statusLoja = verificarLojaAberta();
  const abertaAgora = Boolean(statusLoja.aberta);

  if (ultimoEstadoLojaAberta === null) {
    ultimoEstadoLojaAberta = abertaAgora;
    if (abertaAgora) {
      pingarBackendHealth(`inicio (${statusLoja.motivo})`);
    } else {
      console.log(`[KEEP-ALIVE] Loja fechada (${statusLoja.motivo}). Sem ping ativo para poupar horas.`);
    }
    return;
  }

  if (abertaAgora && !ultimoEstadoLojaAberta) {
    pingarBackendHealth(`abertura da loja (${origem} / ${statusLoja.motivo})`);
  } else if (!abertaAgora && ultimoEstadoLojaAberta) {
    console.log(`[KEEP-ALIVE] Loja fechou (${statusLoja.motivo}). Pings automáticos pausados.`);
  }

  ultimoEstadoLojaAberta = abertaAgora;
}

function iniciarKeepAliveCondicional() {
  if (keepAliveIntervalId) clearInterval(keepAliveIntervalId);
  avaliarEstadoLojaParaKeepAlive("inicializacao");

  keepAliveIntervalId = setInterval(() => {
    const statusLoja = verificarLojaAberta();
    ultimoEstadoLojaAberta = Boolean(statusLoja.aberta);
    if (statusLoja.aberta) {
      pingarBackendHealth(`intervalo 12min (${statusLoja.motivo})`);
    }
  }, INTERVALO_KEEPALIVE_MS);
}

function obterPrazosComDemanda() {
  const cfg = estadoLoja.config || {};
  const modo = cfg.modoDemanda || "normal";
  const extra = modo === "chuva" ? 30 : modo === "intenso" ? 15 : 0;
  const basePrep = cfg.tempoPreparo || "20 a 30 minutos";
  const baseEnv = cfg.tempoEnvio || "35 a 50 minutos";

  if (!extra) {
    return { preparo: basePrep, envio: baseEnv, extraMin: 0, modo };
  }
  return {
    preparo: `${basePrep} (+${extra} min por ${modo === "chuva" ? "chuva/alta demanda" : "movimento intenso"})`,
    envio: `${baseEnv} (+${extra} min por ${modo === "chuva" ? "chuva/alta demanda" : "movimento intenso"})`,
    extraMin: extra,
    modo
  };
}

function incrementarMetrica(campo, delta = 1) {
  return db.ref(`${BASE_PATH}/metricas/${campo}`).transaction((atual) => (Number(atual) || 0) + delta);
}

async function registrarLog(dados) {
  await db.ref(`${BASE_PATH}/logs`).push({
    cliente: dados.cliente || "Cliente",
    telefone: dados.telefone || "",
    pergunta: dados.pergunta || "",
    resposta: dados.resposta || "",
    ocorrencia: !!dados.ocorrencia,
    alertaSonoro: !!dados.alertaSonoro,
    hora: horaFormatadaBR()
  });
  await incrementarMetrica("atendimentos", 1);
  if (dados.ocorrencia) {
    await incrementarMetrica("ocorrencias", 1);
  }
}

// ============================================================================
// 4. MONTAGEM DO CONTEXTO E CHAMADA CENTRALIZADA AO BACKEND (SEM CHAVE LOCAL)
// ============================================================================
function montarCatalogoTexto() {
  const partes = [];

  if (Array.isArray(estadoLoja.produtosSincronizados) && estadoLoja.produtosSincronizados.length > 0) {
    const linhasProd = estadoLoja.produtosSincronizados
      .filter((p) => p && p.nome)
      .map((p) => {
        const preco = Number(p.preco) || 0;
        const precoFinal = p.precoFinal != null ? Number(p.precoFinal) : preco;
        const esgotado = !!p.esgotado || (p.estoqueIlimitado === false && (Number(p.quantidade) || 0) <= 0);
        const statusStr = esgotado
          ? "[ESGOTADO / INDISPONÍVEL]"
          : (p.estoqueIlimitado === false ? `[Estoque: ${p.quantidade}]` : "[Disponível]");
        const descStr = p.desconto && String(p.desconto).trim() !== "0" ? ` (Desc: ${p.desconto})` : "";
        return `- ${p.nome}: R$ ${precoFinal.toFixed(2)}${precoFinal !== preco ? ` (De R$ ${preco.toFixed(2)})` : ""}${descStr} ${statusStr}`;
      });
    if (linhasProd.length > 0) {
      partes.push("=== PRODUTOS SINCRONIZADOS ===\n" + linhasProd.join("\n"));
    }
  }

  const fontes = (estadoLoja.config && estadoLoja.config.fontes) || {};
  if (fontes.linkOnline && estadoLoja.cardapioOnline) {
    partes.push("=== CARDÁPIO ONLINE ===\n" + estadoLoja.cardapioOnline);
  }
  if ((fontes.fotoImpresso || fontes.catalogoWpp || fontes.precosDuplos || !fontes.linkOnline) && estadoLoja.cardapioLocal) {
    partes.push("=== CARDÁPIO LOCAL / IMPORTADO ===\n" + estadoLoja.cardapioLocal);
  }

  return partes.join("\n\n").trim();
}

function montarSystemPrompt() {
  const nomeLoja = (estadoLoja.info && estadoLoja.info.nome) || LOJA_ID;
  const nomeIA = (estadoLoja.info && estadoLoja.info.nomeIA) || "Méllani";
  const cfg = estadoLoja.config || {};
  const prazos = obterPrazosComDemanda();
  const catalogo = montarCatalogoTexto();
  const at = cfg.atendimento || {};
  const ent = cfg.entrega || {};
  const pag = cfg.pagamentos || {};
  const fontes = cfg.fontes || {};

  const formasPag = [
    pag.aceitaPix !== false ? "Pix" : null,
    pag.aceitaCartao !== false ? "Cartão / Aproximação" : null,
    pag.aceitaDinheiro !== false ? "Dinheiro (informar se precisa de troco)" : null
  ].filter(Boolean).join(", ");

  return `
Você é ${nomeIA}, atendente virtual de WhatsApp da loja "${nomeLoja}".
Fale em português natural, acolhedor, objetivo e humano, sem parecer robô.

REGRAS DE ATENDIMENTO E VENDAS:
1. Responda dúvidas sobre cardápio, preços, ingredientes, entrega, taxas, horários e pagamento usando APENAS os dados fornecidos abaixo. Nunca invente preços, itens ou taxas.
2. Se um item constar como ESGOTADO ou estiver listado em "ITENS ESGOTADOS HOJE", avise com simpatia que acabou hoje e sugira alternativas disponíveis.
3. Faça upsell leve e natural quando fizer sentido (ex.: bebida gelada ou acompanhamento), sem forçar.
4. Quando o cliente quiser fechar pedido:
  - Se "fecharPedidoNoChat" estiver ativo (ou se ele pedir para fechar direto no chat), colete: Nome, Itens e quantidades, Modalidade (Entrega ou Retirada/Balcão), Endereço/Bairro ou CEP (se for entrega), Forma de pagamento (${formasPag || "Pix, Cartão, Dinheiro"}) e Troco (se dinheiro).
  - Quando todos os dados essenciais do pedido estiverem confirmados, inclua no final da resposta um bloco exatamente neste formato para o sistema registrar a comanda:
[PEDIDO_ESTRUTURADO]
Cliente: ...
Telefone: ...
Tipo: Entrega ou Retirada
Itens: ...
Pagamento: ...
Troco: ...
Endereco: ...
TotalEstimado: 0.00
[/PEDIDO_ESTRUTURADO]
- Se o cardápio online por link estiver ativo e "fecharPedidoNoChat" estiver desativado, você pode informar os itens/valores e compartilhar o link (${cfg.urlCardapioOnline || "não informado"}) quando ajudar o cliente a finalizar.
5. Se o cliente pedir para falar com humano, fizer reclamação grave, tiver problema com pedido ou perguntar algo que você não sabe com certeza:
- Inclua no final da resposta a tag [CHAMAR_HUMANO]
  - Se "temAtendenteWhatsapp" for verdadeiro, diga que vai chamar um atendente no WhatsApp e que a resposta pode levar alguns instantes.
  - Se "temAtendenteWhatsapp" for falso, informe o telefone (${at.telefoneContato || cfg.infoEndereco || "telefone da loja"}) e o endereço (${at.enderecoContato || cfg.infoEndereco || "endereço da loja"}) para contato direto.

DADOS DA LOJA:
- Nome da loja: ${nomeLoja}
- Endereço / Informações: ${cfg.infoEndereco || "Não informado"}
- Prazo de preparo/retirada: ${prazos.preparo}
- Prazo de entrega: ${prazos.envio}
- Ritmo atual: ${prazos.modo}
- Itens esgotados hoje: ${cfg.itensEsgotados || "Nenhum"}
- Avisos / Promoções extras: ${cfg.avisoExtra || "Nenhum"}
- Link cardápio online: ${cfg.urlCardapioOnline || "Não informado"}
- Fechar pedido no chat: ${fontes.fecharPedidoNoChat ? "Sim" : "Não"}

ENTREGA E TAXAS:
- Modo de cálculo: ${ent.modo || "bairro"}
- CEP de origem: ${ent.cepOrigem || "Não informado"} (${ent.enderecoOrigem || ""})
- Pedido mínimo delivery: R$ ${Number(ent.pedidoMinimo || 0).toFixed(2)}
- Frete grátis acima de: R$ ${Number(ent.freteGratisAcima || 0).toFixed(2)}
- Raio máximo: ${ent.raioMaxKm || 10} km
- Tabela de bairros:
${ent.tabelaBairros || "Não informada"}
- Faixas por KM:
${ent.faixasKm || "Não informadas"}

PAGAMENTOS E CUPONS:
- Formas aceitas: ${formasPag || "Consultar"}
- Cupons ativos:
${pag.cupons || "Nenhum"}

ATENDIMENTO HUMANO:
- Possui atendente no WhatsApp: ${at.temAtendenteWhatsapp ? "Sim" : "Não"}
- Tempo de pausa humana (quando acionado): ${Number(at.pausaHumanaMin || cfg.pausaHumanaMin || 20)} minutos
- Horário do atendente: ${at.modoHorarioHumano === "horario_especifico" ? at.horarioHumano : "Mesmo horário da loja"}
- Telefone alternativo: ${at.telefoneContato || "Não informado"}
- Endereço alternativo: ${at.enderecoContato || "Não informado"}

CARDÁPIO / PRODUTOS:
${catalogo || "Cardápio ainda não cadastrado."}
`.trim();
}

async function chamarBackendMom(rota, payload) {
  if (!BACKEND_API_URL) {
    throw new Error("MOM_BACKEND_URL não configurado.");
  }
  const headers = { "Content-Type": "application/json" };
  if (BACKEND_TOKEN) {
    headers["x-mom-token"] = BACKEND_TOKEN;
  }

  const res = await fetch(`${BACKEND_API_URL}/${rota}`, {
    method: "POST",
    headers,
    body: JSON.stringify({ lojaId: LOJA_ID, ...payload })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Backend respondeu ${res.status}: ${errText || res.statusText}`);
  }
  return res.json();
}

// ============================================================================
// 5. GERAÇÃO DE RESPOSTA VIA SERVIDOR E EXTRAÇÃO DE CARDÁPIO
// ============================================================================
async function gerarRespostaIA(chatId, textoUsuario, midiaAnexo = null) {
  if (!BACKEND_API_URL) {
    return {
      texto: "",
      chamarHumano: true,
      semChave: true
    };
  }

  const historico = (historicoConversaPorChat.get(chatId) || []).slice(-8);
  const systemPrompt = montarSystemPrompt();

  const historicoFormatado = historico
    .map((item) => `${item.role === "model" ? "Assistente" : "Cliente"}: ${item.text}`)
    .join("\n");

  const promptConsolidado = [
    systemPrompt,
    historicoFormatado ? `=== HISTÓRICO RECENTE ===\n${historicoFormatado}` : "",
    `=== MENSAGEM ATUAL DO CLIENTE ===\n${textoUsuario || "[Mídia enviada]"}`
  ]
    .filter(Boolean)
    .join("\n\n");

  const data = await chamarBackendMom("chat", {
    chatId,
    prompt: promptConsolidado,
    systemInstruction: systemPrompt,
    historico,
    textoUsuario,
    midiaAnexo
  });

  if (data && data.semChave) {
    return {
      texto: "",
      chamarHumano: true,
      semChave: true
    };
  }

  const respostaRecebida =
    (data && (data.resposta || data.reply || data.text || data.mensagem)) || "";
  let respostaBruta = String(respostaRecebida).trim();
  const chamarHumano = respostaBruta.includes("[CHAMAR_HUMANO]") || !!(data && data.chamarHumano);
  respostaBruta = respostaBruta.replace(/\[CHAMAR_HUMANO\]/g, "").trim();

  const matchPedido = respostaBruta.match(/\[PEDIDO_ESTRUTURADO\]([\s\S]*?)\[\/PEDIDO_ESTRUTURADO\]/i);
  let pedidoExtraido = null;
  if (matchPedido && matchPedido[1]) {
    pedidoExtraido = matchPedido[1].trim();
    respostaBruta = respostaBruta.replace(/\[PEDIDO_ESTRUTURADO\][\s\S]*?\[\/PEDIDO_ESTRUTURADO\]/gi, "").trim();
  }

  const novoHistorico = [
    ...historico.slice(-10),
    { role: "user", text: textoUsuario || "[Mídia enviada]" },
    { role: "model", text: respostaBruta }
  ];
  historicoConversaPorChat.set(chatId, novoHistorico);

  return {
    texto: respostaBruta || "Oi! Como posso te ajudar hoje?",
    chamarHumano,
    pedidoExtraido,
    semChave: false
  };
}

  let respostaBruta = String((data && data.resposta) || "").trim();
  const chamarHumano = respostaBruta.includes("[CHAMAR_HUMANO]") || !!(data && data.chamarHumano);
  respostaBruta = respostaBruta.replace(/\[CHAMAR_HUMANO\]/g, "").trim();

  const matchPedido = respostaBruta.match(/\[PEDIDO_ESTRUTURADO\]([\s\S]*?)\[\/PEDIDO_ESTRUTURADO\]/i);
  let pedidoExtraido = null;
  if (matchPedido && matchPedido[1]) {
    pedidoExtraido = matchPedido[1].trim();
    respostaBruta = respostaBruta.replace(/\[PEDIDO_ESTRUTURADO\][\s\S]*?\[\/PEDIDO_ESTRUTURADO\]/gi, "").trim();
  }

  const novoHistorico = [
    ...historico.slice(-10),
    { role: "user", text: textoUsuario || "[Mídia enviada]" },
    { role: "model", text: respostaBruta }
  ];
  historicoConversaPorChat.set(chatId, novoHistorico);

  return {
    texto: respostaBruta || "Oi! Como posso te ajudar hoje?",
    chamarHumano,
    pedidoExtraido,
    semChave: false
  };
}

async function extrairCardapioComBackend(mimeType, base64) {
  const data = await chamarBackendMom("extrair-cardapio", { mimeType, base64 });
  await incrementarMetrica("chamadasGemini", 1);
  return String((data && data.texto) || "").trim();
}

async function sincronizarCardapioOnlineComPuppeteer(url) {
  let puppeteerLib = null;
  try {
    puppeteerLib = require("puppeteer");
  } catch (_) {
    try {
      puppeteerLib = require("whatsapp-web.js/node_modules/puppeteer");
    } catch (e2) {
      throw new Error("Puppeteer não encontrado no ambiente para abrir o link dinâmico.");
    }
  }

  let browser = null;
  const payloadsJsonCapturados = [];
  const execPath = resolverExecutavelNavegador();

  const executarExtracaoLeve = async () => {
    const launchOpts = {
      headless: true,
      args: [
        "--no-sandbox",
        "--disable-setuid-sandbox",
        "--disable-dev-shm-usage",
        "--disable-gpu",
        "--no-zygote",
        "--single-process"
      ]
    };
    if (execPath) {
      launchOpts.executablePath = execPath;
    }

    browser = await puppeteerLib.launch(launchOpts);
    const page = await browser.newPage();

    await page.setRequestInterception(true);
    page.on("request", (req) => {
      const tipo = req.resourceType();
      if (tipo === "image" || tipo === "stylesheet" || tipo === "font" || tipo === "media") {
        req.abort().catch(() => {});
      } else {
        req.continue().catch(() => {});
      }
    });

    page.on("response", async (resp) => {
      try {
        const ct = (resp.headers()["content-type"] || "").toLowerCase();
        const rUrl = resp.url().toLowerCase();
        if (ct.includes("application/json") || rUrl.includes("api") || rUrl.includes("menu") || rUrl.includes("product") || rUrl.includes("catalog")) {
          const txt = await resp.text();
          if (txt && txt.length > 80 && txt.length < 120000 && (txt.includes("price") || txt.includes("preco") || txt.includes("valor") || txt.includes("product") || txt.includes("item"))) {
            payloadsJsonCapturados.push(txt);
          }
        }
      } catch (_) {}
    });

    await page.setUserAgent(
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    );
    await page.setViewport({ width: 1280, height: 900 });
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 12000 });

    await new Promise((r) => setTimeout(r, 2500));
    await page.evaluate(async () => {
      for (let i = 0; i < 4; i++) {
        window.scrollBy(0, 900);
        await new Promise((r) => setTimeout(r, 200));
      }
      window.scrollTo(0, 0);
    });
    await new Promise((r) => setTimeout(r, 800));

    const textoBruto = await page.evaluate(() => {
      return (document.body && document.body.innerText) ? document.body.innerText : "";
    });

    const jsonCombinado = payloadsJsonCapturados.join("\n").slice(0, 14000);
    const textoLimpo = String(textoBruto || "")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0)
      .join("\n")
      .slice(0, 14000);

    const fonteBruta = jsonCombinado.length > 120
      ? `DADOS JSON INTERCEPTADOS DA API:\n${jsonCombinado}\n\nTEXTO VISÍVEL DA PÁGINA:\n${textoLimpo}`
      : textoLimpo;

    if (!fonteBruta || fonteBruta.length < 40) {
      throw new Error("A página abriu, mas não retornou itens visíveis.");
    }

    if (BACKEND_API_URL) {
      try {
        const resOrganizar = await chamarBackendMom("organizar-cardapio", {
          url,
          fonteBruta: fonteBruta.slice(0, 18000)
        });
        await incrementarMetrica("chamadasGemini", 1);
        const organizado = String((resOrganizar && resOrganizar.texto) || "").trim();
        if (organizado && organizado.length > 20) {
          return organizado;
        }
      } catch (aiErr) {
        console.warn("[SYNC ONLINE] Falha ao organizar no servidor, usando texto limpo direto:", aiErr.message);
      }
    }

    return textoLimpo.slice(0, 8000);
  };

  let timeoutId = null;
  const timeoutPromise = new Promise((_, reject) => {
    timeoutId = setTimeout(() => {
      reject(new Error("Tempo limite excedido (20s) ao carregar o cardápio online. Mantido último cardápio salvo."));
    }, 20000);
  });

  try {
    return await Promise.race([executarExtracaoLeve(), timeoutPromise]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
    if (browser) {
      try { await browser.close(); } catch (_) {}
    }
  }
}

// ============================================================================
// 6. REGISTRO DE PEDIDOS, FOLLOW-UP E ANIVERSÁRIOS (CLIENTES)
// ============================================================================
function parsePedidoEstruturado(blocoTexto, nomeCliente, telefoneCliente) {
  const linhas = String(blocoTexto || "").split(/\r?\n/);
  const campos = {};
  for (const linha of linhas) {
    const idx = linha.indexOf(":");
    if (idx > 0) {
      const chave = linha.slice(0, idx).trim().toLowerCase();
      const valor = linha.slice(idx + 1).trim();
      campos[chave] = valor;
    }
  }

  const totalMatch = String(campos.totalestimado || campos.total || "0").replace(",", ".").match(/[\d.]+/);
  const valorTotal = totalMatch ? Number(totalMatch[0]) || 0 : 0;
  const formaPag = (campos.pagamento || "").toLowerCase();
  const ehPix = formaPag.includes("pix");
  const temPixConfig = !!(
    estadoLoja.config?.pagamentos?.apiToken ||
    estadoLoja.config?.pagamentos?.chaveManual
  );

  return {
    cliente: campos.cliente || nomeCliente || "Cliente",
    telefone: limparTelefone(campos.telefone || telefoneCliente || ""),
    resumo: blocoTexto.trim(),
    valorTotal,
    statusPagamento: ehPix && temPixConfig ? "AGUARDANDO_PIX" : "NAO_PIX",
    hora: horaFormatadaBR(),
    saiuEntregaNotificado: false
  };
}

async function salvarAniversarioClienteSeInformado(phone, contactName, textoUsuario) {
  const ddmm = extrairDataDDMM(textoUsuario);
  if (!ddmm || !phone) return null;

  const existente = (estadoLoja.clientes && estadoLoja.clientes[phone]) || {};
  await db.ref(`${BASE_PATH}/clientes/${phone}`).update({
    nome: existente.nome || contactName || "Cliente",
    telefone: phone,
    aniversario: ddmm
  });

  if (sugestaoAniversarioTimerPorChat.has(`${phone}@c.us`)) {
    clearTimeout(sugestaoAniversarioTimerPorChat.get(`${phone}@c.us`));
    sugestaoAniversarioTimerPorChat.delete(`${phone}@c.us`);
  }

  return ddmm;
}

function agendarSugestaoAniversarioDiaSeguinte(chatId, phone, contactName) {
  if (sugestaoAniversarioTimerPorChat.has(chatId)) {
    clearTimeout(sugestaoAniversarioTimerPorChat.get(chatId));
  }
  const jaTem = estadoLoja.clientes && estadoLoja.clientes[phone] && estadoLoja.clientes[phone].aniversario;
  if (jaTem) return;

  const timer = setTimeout(async () => {
    sugestaoAniversarioTimerPorChat.delete(chatId);
    if (!wppConectado || !wppClient) return;
    const atualizado = estadoLoja.clientes && estadoLoja.clientes[phone] && estadoLoja.clientes[phone].aniversario;
    if (atualizado) return;
    if (!verificarLojaAberta().aberta) return;

    const nomeIA = estadoLoja.info?.nomeIA || "Méllani";
    const nomeLoja = estadoLoja.info?.nome || LOJA_ID;
    const msg = `Oi ${contactName || ""}! Aqui é a ${nomeIA} da *${nomeLoja}* 😊 Passando rapidinho: se quiser deixar sua data de aniversário (só dia e mês, ex: 25/08) salva aqui com a gente, eu te mando um parabéns especial quando chegar o seu dia! 🎂`;
    try {
      await wppClient.sendMessage(chatId, msg);
    } catch (err) {
      console.error("[ANIVERSÁRIO SUGESTÃO] Erro ao enviar:", err.message);
    }
  }, 24 * 60 * 60 * 1000);

  sugestaoAniversarioTimerPorChat.set(chatId, timer);
}

function agendarFollowUpCarrinho(chatId, telefone) {
  if (followUpTimerPorChat.has(chatId)) {
    clearTimeout(followUpTimerPorChat.get(chatId));
  }
  if (!estadoLoja.config?.followUpAtivo) return;

  const timer = setTimeout(async () => {
    followUpTimerPorChat.delete(chatId);
    if (!wppConectado || !wppClient) return;
    if (!estadoLoja.config?.followUpAtivo) return;
    const pausaAte = pausaHumanaAtePorChat.get(chatId) || 0;
    if (Date.now() < pausaAte) return;
    if (!verificarLojaAberta().aberta) return;

    const nomeIA = estadoLoja.info?.nomeIA || "Méllani";
    const msg = `Oi! Aqui é a ${nomeIA} 😊 Vi que você começou a olhar nosso cardápio há pouco. Ficou alguma dúvida ou quer ajuda para finalizar seu pedido?`;
    try {
      await wppClient.sendMessage(chatId, msg);
      await incrementarMetrica("carrinhosRecuperados", 1);
      await db.ref(`${BASE_PATH}/logs`).push({
        cliente: "Cliente",
        telefone,
        pergunta: "[Follow-up automático após 15 min]",
        resposta: msg,
        ocorrencia: false,
        alertaSonoro: false,
        hora: horaFormatadaBR()
      });
    } catch (err) {
      console.error("[FOLLOW-UP] Erro ao enviar:", err.message);
    }
  }, 15 * 60 * 1000);

  followUpTimerPorChat.set(chatId, timer);
}

async function verificarAniversariantesDoDia() {
  if (!wppConectado || !wppClient) return;
  const hojeDDMM = ddMmHojeBR();
  const clientes = estadoLoja.clientes || {};
  const template = estadoLoja.config?.msgAniversario ||
    "Feliz aniversário, {nome}! 🎂🎉 A equipe da loja deseja um dia incrível e cheio de coisas boas. Se for pedir hoje, manda um oi aqui!";

  for (const [telKey, cli] of Object.entries(clientes)) {
    if (!cli || cli.aniversario !== hojeDDMM) continue;
    if (cli.ultimoAniversarioEnviado === hojeDDMM) continue;

    const telLimpo = limparTelefone(cli.telefone || telKey);
    if (telLimpo.length < 10) continue;

    const chatId = `${telLimpo}@c.us`;
    const texto = template.replace(/\{nome\}/gi, cli.nome || "cliente");

    try {
      await wppClient.sendMessage(chatId, texto);
      await db.ref(`${BASE_PATH}/clientes/${telKey}/ultimoAniversarioEnviado`).set(hojeDDMM);
      console.log(`[ANIVERSÁRIO] Parabéns enviado para ${cli.nome || telLimpo} (${hojeDDMM})`);
    } catch (err) {
      console.error(`[ANIVERSÁRIO] Falha ao enviar para ${telLimpo}:`, err.message);
    }
  }
}

// ============================================================================
// 7. PROCESSAMENTO DE MENSAGENS DO WHATSAPP
// ============================================================================
function enfileirarMensagemCliente(msg) {
  const chatId = msg.from;
  if (!chatId || chatId.endsWith("@g.us") || chatId === "status@broadcast") return;

  const assin = verificarAssinaturaAtiva();
  if (!assin.ativa) return;

  const pausaAte = pausaHumanaAtePorChat.get(chatId) || 0;
  if (Date.now() < pausaAte) {
    return;
  }

  let entrada = filaMensagensPorChat.get(chatId);
  if (!entrada) {
    entrada = {
      itens: [],
      timer: null,
      contactName: (msg._data && msg._data.notifyName) || "Cliente",
      phone: limparTelefone(chatId.replace(/@c\.us$/, ""))
    };
    filaMensagensPorChat.set(chatId, entrada);
  }

  entrada.itens.push(msg);
  if (entrada.timer) clearTimeout(entrada.timer);

  entrada.timer = setTimeout(() => {
    filaMensagensPorChat.delete(chatId);
    processarLoteMensagens(chatId, entrada.contactName, entrada.phone, entrada.itens).catch((err) => {
      console.error("[BOT] Erro ao processar lote:", err);
    });
  }, 2200);
}

async function processarLoteMensagens(chatId, contactName, phone, mensagens) {
  if (!wppClient || !wppConectado) return;

  const nomeCliente = (contactName && String(contactName).trim()) || "Cliente";
  const saudacaoNome = nomeCliente !== "Cliente" ? `${nomeCliente}, ` : "";
  const lojaStatus = verificarLojaAberta();
  const textos = [];
  let midiaAnexo = null;

  for (const m of mensagens) {
    if (m.body && m.body.trim()) {
      textos.push(m.body.trim());
    }
    if (m.hasMedia && !midiaAnexo) {
      try {
        const downloaded = await m.downloadMedia();
        if (downloaded && downloaded.data && downloaded.mimetype) {
          midiaAnexo = {
            base64: downloaded.data,
            mimeType: downloaded.mimetype
          };
        }
      } catch (err) {
        console.error("[MÍDIA] Falha ao baixar anexo:", err.message);
      }
    }
  }

  const perguntaConsolidada = textos.join(" | ") || (midiaAnexo ? "[Enviou áudio/mídia]" : "");
  const dataSalvaAgora = await salvarAniversarioClienteSeInformado(phone, nomeCliente, perguntaConsolidada);

  if (dataSalvaAgora && !lojaStatus.aberta) {
    const confirmAniv = `Anotado direitinho, ${nomeCliente}! 🎂 Salvei seu aniversário no dia *${dataSalvaAgora}* para te mandar um parabéns especial quando chegar a data.`;
    await wppClient.sendMessage(chatId, confirmAniv);
    await registrarLog({
      cliente: nomeCliente,
      telefone: phone,
      pergunta: perguntaConsolidada,
      resposta: confirmAniv,
      ocorrencia: false,
      alertaSonoro: false
    });
    return;
  }

  if (!lojaStatus.aberta) {
    const nomeLoja = estadoLoja.info?.nome || LOJA_ID;
    const nomeIA = estadoLoja.info?.nomeIA || "Méllani";
    const dia = diaSemanaHojeBR();
    const grade = (estadoLoja.config?.horarios && estadoLoja.config.horarios[dia]) || {};
    const infoHora = grade.ativo
      ? `Nosso horário previsto para hoje é das ${grade.inicio || "18:00"} às ${grade.fim || "23:00"}.`
      : "Hoje não temos atendimento aberto neste horário.";

    const msgFechada = `Oi, ${nomeCliente}! Aqui é a ${nomeIA} da *${nomeLoja}*. 😊\nNo momento estamos fechados (${lojaStatus.motivo.replace(/_/g, " ")}). ${infoHora}\nAssim que abrirmos, você pode chamar por aqui!`;

    await wppClient.sendMessage(chatId, msgFechada);
    await registrarLog({
      cliente: nomeCliente,
      telefone: phone,
      pergunta: perguntaConsolidada,
      resposta: msgFechada,
      ocorrencia: false,
      alertaSonoro: false
    });
    return;
  }

  try {
    const iaRes = await gerarRespostaIA(chatId, perguntaConsolidada, midiaAnexo);

    const atCfg = estadoLoja.config?.atendimento || {};
    const temHumanoWpp = atCfg.temAtendenteWhatsapp === true;
    const pausaMin = Number(atCfg.pausaHumanaMin || estadoLoja.config?.pausaHumanaMin || 20);

    if (iaRes.semChave) {
      if (temHumanoWpp && atCfg.chamarHumanoAoFalhar !== false) {
        pausaHumanaAtePorChat.set(chatId, Date.now() + pausaMin * 60000);
      }
      await registrarLog({
        cliente: nomeCliente,
        telefone: phone,
        pergunta: perguntaConsolidada,
        resposta: "[Encaminhado para atendimento humano — resposta automática ao cliente suprimida]",
        ocorrencia: true,
        alertaSonoro: atCfg.alertaSonoroHumano !== false
      });
      return;
    }

    await incrementarMetrica("chamadasGemini", 1);

    let textoFinal = iaRes.texto;
    if (dataSalvaAgora) {
      textoFinal += `\n\n🎂 Anotei seu aniversário (*${dataSalvaAgora}*), ${nomeCliente}, para te mandar um parabéns especial na data!`;
    }

    if (iaRes.pedidoExtraido) {
      const pedidoObj = parsePedidoEstruturado(iaRes.pedidoExtraido, nomeCliente, phone);
      await db.ref(`${BASE_PATH}/pedidos`).push(pedidoObj);
      await incrementarMetrica("linksEnviados", 1);
      if (followUpTimerPorChat.has(chatId)) {
        clearTimeout(followUpTimerPorChat.get(chatId));
        followUpTimerPorChat.delete(chatId);
      }

      const jaTemAniv = !!(
        dataSalvaAgora ||
        (estadoLoja.clientes && estadoLoja.clientes[phone] && estadoLoja.clientes[phone].aniversario)
      );
      if (!jaTemAniv) {
        textoFinal += `\n\nAh, e se quiser me contar seu aniversário (dia e mês, ex: 25/08) para eu te mandar um parabéns especial na data, é só responder por aqui! 🎂`;
        agendarSugestaoAniversarioDiaSeguinte(chatId, phone, nomeCliente);
      }
    } else if (!dataSalvaAgora) {
      agendarFollowUpCarrinho(chatId, phone);
    }

    await wppClient.sendMessage(chatId, textoFinal);

    if (iaRes.chamarHumano && temHumanoWpp && atCfg.chamarHumanoAoFalhar !== false) {
      pausaHumanaAtePorChat.set(chatId, Date.now() + pausaMin * 60000);
    }

    await registrarLog({
      cliente: nomeCliente,
      telefone: phone,
      pergunta: perguntaConsolidada,
      resposta: textoFinal,
      ocorrencia: iaRes.chamarHumano,
      alertaSonoro: iaRes.chamarHumano && temHumanoWpp && (atCfg.alertaSonoroHumano !== false)
    });
  } catch (err) {
    console.error("[IA SERVIDOR] Erro:", err.message);
    const telLoja = estadoLoja.config?.atendimento?.telefoneContato || estadoLoja.config?.infoEndereco || "";
    const fallbackMsg = telLoja
      ? `${saudacaoNome.charAt(0).toUpperCase() + saudacaoNome.slice(1)}no momento estamos indisponíveis por aqui. Para falar com a gente, entre em contato pelo telefone ou chamada: ${telLoja}.`
      : `${saudacaoNome.charAt(0).toUpperCase() + saudacaoNome.slice(1)}no momento estamos indisponíveis por aqui. Por favor, entre em contato conosco por telefone ou chamada.`;
    await wppClient.sendMessage(chatId, fallbackMsg);
    await registrarLog({
      cliente: nomeCliente,
      telefone: phone,
      pergunta: perguntaConsolidada,
      resposta: fallbackMsg,
      ocorrencia: true,
      alertaSonoro: true
    });
  }
}

// ============================================================================
// 8. LISTENERS DO FIREBASE (CONFIG, CARDÁPIO, PRODUTOS, PEDIDOS E COMANDOS)
// ============================================================================
function iniciarListenersFirebase() {
  db.ref(`${BASE_PATH}/info`).on("value", (snap) => {
    if (snap.exists()) {
      estadoLoja.info = { ...estadoLoja.info, ...(snap.val() || {}) };
    }
  });

  db.ref(`${BASE_PATH}/config`).on("value", (snap) => {
    if (snap.exists()) {
      const v = snap.val() || {};
      estadoLoja.config = {
        ...estadoLoja.config,
        ...v,
        atendimento: { ...estadoLoja.config.atendimento, ...(v.atendimento || {}) },
        fontes: { ...estadoLoja.config.fontes, ...(v.fontes || {}) },
        entrega: { ...estadoLoja.config.entrega, ...(v.entrega || {}) },
        pagamentos: { ...estadoLoja.config.pagamentos, ...(v.pagamentos || {}) },
        horarios: v.horarios || estadoLoja.config.horarios
      };
      avaliarEstadoLojaParaKeepAlive("config");
    }
  });

  db.ref(`${BASE_PATH}/cardapio_online`).on("value", (snap) => {
    estadoLoja.cardapioOnline = snap.val() || "";
  });

  db.ref(`${BASE_PATH}/cardapio_local`).on("value", (snap) => {
    estadoLoja.cardapioLocal = snap.val() || "";
  });

  db.ref(`${BASE_PATH}/produtos_sincronizados`).on("value", (snap) => {
    const val = snap.val();
    estadoLoja.produtosSincronizados = Array.isArray(val) ? val : (val ? Object.values(val) : []);
  });

  db.ref(`${BASE_PATH}/clientes`).on("value", (snap) => {
    estadoLoja.clientes = snap.val() || {};
  });

  db.ref(`${BASE_PATH}/status/dashboardHeartbeat`).on("value", (snap) => {
    estadoLoja.status.dashboardHeartbeat = Number(snap.val() || 0);
    avaliarEstadoLojaParaKeepAlive("heartbeat");
  });

  db.ref(`${BASE_PATH}/pedidos`).on("child_changed", async (snap) => {
    const pid = snap.key;
    const p = snap.val() || {};
    if (!wppConectado || !wppClient) return;

    const telLimpo = limparTelefone(p.telefone || "");
    if (!telLimpo) return;
    const chatId = `${telLimpo}@c.us`;

    if (p.dispararSaiuEntrega && !p.saiuEntregaNotificado) {
      const nomeLoja = estadoLoja.info?.nome || LOJA_ID;
      const msgSaiu = `🛵 Oi ${p.cliente || ""}! Seu pedido da *${nomeLoja}* acabou de sair para entrega! Fique de olho no celular/interfone.`;
      try {
        await wppClient.sendMessage(chatId, msgSaiu);
        await db.ref(`${BASE_PATH}/pedidos/${pid}`).update({
          saiuEntregaNotificado: true,
          dispararSaiuEntrega: false
        });
      } catch (err) {
        console.error("[PEDIDO] Erro ao avisar saiu para entrega:", err.message);
      }
    }

    if (p.notificarClientePago && p.statusPagamento === "PAGO" && !pedidosMonitoradosPix.has(pid)) {
      pedidosMonitoradosPix.add(pid);
      const msgPago = estadoLoja.config?.pagamentos?.msgConfirmado ||
        "Pagamento confirmado com sucesso! ✅ Muito obrigada! Seu pedido já foi enviado para a cozinha e está sendo preparado. 😋";
      try {
        await wppClient.sendMessage(chatId, msgPago);
        await db.ref(`${BASE_PATH}/pedidos/${pid}/notificarClientePago`).set(false);
      } catch (err) {
        console.error("[PIX] Erro ao avisar pagamento confirmado:", err.message);
      }
    }
  });

  db.ref(`${BASE_PATH}/comandos`).on("value", async (snap) => {
    const cmds = snap.val() || {};
    if (processandoComando) return;

    if (cmds.reiniciarQr) {
      processandoComando = true;
      try {
        console.log("[COMANDO] Reiniciando sessão para gerar novo QR Code...");
        await db.ref(`${BASE_PATH}/comandos/reiniciarQr`).set(false);
        await db.ref(`${BASE_PATH}/qrCode`).set("");
        await db.ref(`${BASE_PATH}/status`).update({ status: "reiniciando_qr" });
        await db.ref(`${BASE_PATH}/whatsapp`).update({ conectado: false, qr: "", trocando: true });

        if (wppClient) {
          try { await wppClient.destroy(); } catch (_) {}
        }
        const authPath = path.join(PASTA_BASE, ".wwebjs_auth", `session-mom-${LOJA_ID}`);
        if (fs.existsSync(authPath)) {
          fs.rmSync(authPath, { recursive: true, force: true });
        }
        iniciarWhatsApp();
      } finally {
        processandoComando = false;
      }
      return;
    }

    if (cmds.extrairCardapioArquivo && cmds.extrairCardapioArquivo.base64) {
      processandoComando = true;
      try {
        const { mimeType, base64 } = cmds.extrairCardapioArquivo;
        console.log("[COMANDO] Extraindo cardápio de arquivo via servidor...");
        await db.ref(`${BASE_PATH}/status/ultimaExtracaoCardapio`).set({
          status: "processando",
          mensagem: "Lendo cardápio com IA...",
          atualizadoEm: Date.now()
        });
        const extraido = await extrairCardapioComBackend(mimeType || "application/pdf", base64);
        const atual = estadoLoja.cardapioLocal ? `${estadoLoja.cardapioLocal}\n\n${extraido}` : extraido;
        await db.ref(`${BASE_PATH}/cardapio_local`).set(atual.trim());
        await db.ref(`${BASE_PATH}/status/ultimaExtracaoCardapio`).set({
          status: "sucesso",
          mensagem: "Cardápio extraído e salvo no cardápio local!",
          atualizadoEm: Date.now()
        });
        await db.ref(`${BASE_PATH}/comandos/extrairCardapioArquivo`).remove();
        console.log("[COMANDO] Cardápio extraído e salvo em cardapio_local.");
      } catch (err) {
        console.error("[COMANDO] Falha ao extrair cardápio:", err.message);
        await db.ref(`${BASE_PATH}/status/ultimaExtracaoCardapio`).set({
          status: "erro",
          mensagem: err.message || "Falha ao extrair cardápio.",
          atualizadoEm: Date.now()
        });
        await db.ref(`${BASE_PATH}/comandos/extrairCardapioArquivo`).remove();
      } finally {
        processandoComando = false;
      }
      return;
    }

    if (cmds.forcarSyncOnline) {
      db.ref(`${BASE_PATH}/comandos/forcarSyncOnline`).set(0).catch(() => {});
      (async () => {
        try {
          const url = (estadoLoja.config?.urlCardapioOnline || "").trim();
          console.log("[COMANDO] Sincronização isolada de link solicitada:", url || "(sem URL)");

          if (!url) {
            await db.ref(`${BASE_PATH}/status/ultimaSyncOnline`).set({
              status: "erro",
              progresso: 0,
              mensagem: "Informe o link do cardápio online antes de sincronizar.",
              atualizadoEm: Date.now()
            });
            return;
          }

          await db.ref(`${BASE_PATH}/status/ultimaSyncOnline`).set({
            status: "processando",
            progresso: 30,
            mensagem: "Robô abrindo cardápio online em modo leve (sem imagens/CSS)...",
            atualizadoEm: Date.now()
          });

          const conteudoExtraido = await sincronizarCardapioOnlineComPuppeteer(url);

          await db.ref(`${BASE_PATH}/status/ultimaSyncOnline`).set({
            status: "processando",
            progresso: 90,
            mensagem: "Salvando cardápio sincronizado no cache...",
            atualizadoEm: Date.now()
          });

          await db.ref(`${BASE_PATH}/cardapio_online`).set(conteudoExtraido);
          await db.ref(`${BASE_PATH}/status/ultimaSyncOnline`).set({
            status: "sucesso",
            progresso: 100,
            mensagem: `Cardápio sincronizado com sucesso às ${new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" })}! Já pode clicar em "Salvar Cardápio & Dados".`,
            atualizadoEm: Date.now()
          });
          console.log("[SYNC ONLINE] Cardápio extraído com sucesso de:", url);
        } catch (err) {
          console.error("[SYNC ONLINE] Erro ao sincronizar link:", err.message);
          await db.ref(`${BASE_PATH}/status/ultimaSyncOnline`).set({
            status: "erro",
            progresso: 0,
            mensagem: `Falha na sincronização (${err.message}). Último cardápio em cache foi mantido.`,
            atualizadoEm: Date.now()
          });
        }
      })();
      return;
    }

    if (cmds.dispararAvisoVencimento) {
      processandoComando = true;
      try {
        await db.ref(`${BASE_PATH}/comandos/dispararAvisoVencimento`).set(0);
        const destinoRaw = estadoLoja.info?.whatsappDono || estadoLoja.config?.atendimento?.telefoneContato || wppNumero || "";
        const destinoLimpo = limparTelefone(destinoRaw);
        const nomeLoja = estadoLoja.info?.nome || LOJA_ID;
        const venc = estadoLoja.info?.dataVencimento || "em breve";
        if (wppConectado && wppClient && destinoLimpo.length >= 10) {
          const jid = destinoLimpo.startsWith("55") ? `${destinoLimpo}@c.us` : `55${destinoLimpo}@c.us`;
          const msgAviso = `⚠️ Olá! Passando para lembrar que a assinatura MOM da unidade *${nomeLoja}* vence em *${venc}*. Fale com o suporte para renovar sem interrupção no atendimento.`;
          await wppClient.sendMessage(jid, msgAviso);
          console.log("[VENCIMENTO] Aviso enviado para:", destinoLimpo);
        } else {
          console.log("[VENCIMENTO] Comando processado (sem número válido ou WPP desconectado para envio direto).");
        }
      } finally {
        processandoComando = false;
      }
      return;
    }

    if (cmds.atualizarBot) {
      processandoComando = true;
      try {
        await db.ref(`${BASE_PATH}/comandos/atualizarBot`).set(0);
        console.log("[COMANDO] Atualizando arquivos do repositório GitHub...");
        exec("git pull", { cwd: PASTA_BASE }, (err, stdout, stderr) => {
          if (err) {
            console.error("[GIT PULL] Erro:", err.message, stderr);
          } else {
            console.log("[GIT PULL] Saída:", stdout.trim());
            process.exit(0);
          }
        });
      } finally {
        processandoComando = false;
      }
    }
  });
}

// ============================================================================
// 9. WHATSAPP CLIENT & HEARTBEAT DO ROBÔ
// ============================================================================
function iniciarWhatsApp() {
  wppConectado = false;
  wppQrAtual = "";
  const execPath = resolverExecutavelNavegador();

  const puppeteerConfig = {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu"
    ]
  };
  if (execPath) {
    puppeteerConfig.executablePath = execPath;
  }

  wppClient = new Client({
    authStrategy: new LocalAuth({
      clientId: `mom-${LOJA_ID}`,
      dataPath: path.join(PASTA_BASE, ".wwebjs_auth")
    }),
    puppeteer: puppeteerConfig
  });

  wppClient.on("qr", async (qr) => {
    wppConectado = false;
    wppQrAtual = qr;
    qrcodeTerminal.generate(qr, { small: true });
    await db.ref(`${BASE_PATH}/qrCode`).set(qr);
    await db.ref(`${BASE_PATH}/status`).update({ status: "aguardando_qr" });
    await db.ref(`${BASE_PATH}/whatsapp`).update({
      conectado: false,
      qr,
      trocando: false
    });
  });

  wppClient.on("authenticated", async () => {
    await db.ref(`${BASE_PATH}/status`).update({ status: "autenticado" });
  });

  wppClient.on("ready", async () => {
    wppConectado = true;
    wppQrAtual = "";
    wppNumero = (wppClient.info && wppClient.info.wid && wppClient.info.wid.user) || "";
    console.log(`[WHATSAPP] Conectado com sucesso na loja "${LOJA_ID}" (+${wppNumero})`);

    await db.ref(`${BASE_PATH}/qrCode`).set("");
    await db.ref(`${BASE_PATH}/status`).update({
      status: "conectado",
      botHeartbeat: Date.now()
    });
    await db.ref(`${BASE_PATH}/whatsapp`).update({
      conectado: true,
      qr: "",
      trocando: false,
      numero: wppNumero
    });

    avaliarEstadoLojaParaKeepAlive("whatsapp_ready");
    verificarAniversariantesDoDia().catch(() => {});
  });

  wppClient.on("disconnected", async (reason) => {
    wppConectado = false;
    console.log("[WHATSAPP] Desconectado:", reason);
    await db.ref(`${BASE_PATH}/status`).update({ status: "desconectado" });
    await db.ref(`${BASE_PATH}/whatsapp`).update({ conectado: false });
  });

  wppClient.on("message", (msg) => {
    enfileirarMensagemCliente(msg);
  });

  wppClient.initialize().catch((err) => {
    console.error("[WHATSAPP] Erro ao inicializar:", err.message);
  });
}

function iniciarLoopsBackground() {
  setInterval(async () => {
    try {
      await db.ref(`${BASE_PATH}/status/botHeartbeat`).set(Date.now());
    } catch (_) {}
  }, 20000);

  setInterval(() => {
    verificarAniversariantesDoDia().catch(() => {});
  }, 30 * 60 * 1000);
}

// ============================================================================
// 10. INICIALIZAÇÃO
// ============================================================================
console.log(`====================================================`);
console.log(`  MOM BOT INICIANDO | Unidade: ${LOJA_ID}`);
console.log(`  Backend IA centralizado: ${BACKEND_API_URL || "NÃO CONFIGURADO"}`);
console.log(`  Navegador Puppeteer: ${NAVEGADOR_DETECTADO || "Padrão do Puppeteer"}`);
console.log(`====================================================`);

iniciarListenersFirebase();
iniciarKeepAliveCondicional();
iniciarWhatsApp();
iniciarLoopsBackground();
