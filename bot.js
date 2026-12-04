const { Client, LocalAuth, MessageMedia } = require("whatsapp-web.js");
const admin = require("firebase-admin");
const fs = require("fs");
const path = require("path");
const https = require("https");

// ============================================================================
// 1. CONFIGURAÇÃO INICIAL E FIREBASE ADMIN
// ============================================================================
const LOJA_JSON_PATH = path.join(__dirname, "loja.json");
const SERVICE_ACCOUNT_PATH = path.join(__dirname, "serviceAccountKey.json");
const DATABASE_URL = "https://plataforma-mom-default-rtdb.firebaseio.com";
const GITHUB_BOT_RAW_URL =
  "https://raw.githubusercontent.com/Miguel-Oliveira-de-Maria/plataforma-mom/main/bot.js";

let lojaId = "rei_da_brasa";
if (fs.existsSync(LOJA_JSON_PATH)) {
  try {
    const rawLoja = JSON.parse(fs.readFileSync(LOJA_JSON_PATH, "utf8"));
    if (rawLoja && rawLoja.lojaId) {
      lojaId = String(rawLoja.lojaId).trim();
    }
  } catch (err) {
    console.error("Erro ao ler loja.json:", err.message);
  }
}

const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";

if (!admin.apps.length) {
  if (fs.existsSync(SERVICE_ACCOUNT_PATH)) {
    const serviceAccount = require(SERVICE_ACCOUNT_PATH);
    admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
      databaseURL: DATABASE_URL
    });
  } else {
    admin.initializeApp({
      databaseURL: DATABASE_URL
    });
  }
}

const db = admin.database();
const refLoja = db.ref(`mom_clientes/${lojaId}`);

// ============================================================================
// 2. ESTADO EM MEMÓRIA DA LOJA
// ============================================================================
let estadoLoja = {
  info: {
    nome: lojaId,
    nomeIA: "Méllani",
    plano: "pro",
    dataVencimento: "2099-12-31",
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
    infoEndereco: "Regina Zen Bulla, Caminho do Engenho Velho, 249 • Tel: (19) 99017-7772",
    urlCardapioOnline: "https://menufire.com.br/r/rei-da-brasa",
    msgAniversario:
      "Feliz aniversário, {nome}! 🎂🎉 A equipe da loja deseja um dia incrível e cheio de coisas boas. Se for pedir hoje, manda um oi aqui!",
    atendimento: {
      temAtendenteWhatsapp: false,
      pausaHumanaMin: 20,
      chamarHumanoAoFalhar: true,
      modoHorarioHumano: "mesmo_horario_loja",
      horarioHumano: "18:00 às 23:00",
      alertaSonoroHumano: true,
      telefoneContato: "(19) 99017-7772",
      enderecoContato: "Regina Zen Bulla, Caminho do Engenho Velho, 249"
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
      expiracaoMin: 15,
      chaveManual: "",
      favorecidoManual: "",
      msgConfirmado:
        "Pagamento confirmado com sucesso! ✅ Muito obrigada! Seu pedido já foi enviado para a cozinha e está sendo preparado. 😋",
      cupons: ""
    },
    horarios: {
      "0": { ativo: true, inicio: "18:00", fim: "23:00" },
      "1": { ativo: false, inicio: "18:00", fim: "23:00" },
      "2": { ativo: true, inicio: "18:00", fim: "23:00" },
      "3": { ativo: true, inicio: "18:00", fim: "23:00" },
      "4": { ativo: true, inicio: "18:00", fim: "23:00" },
      "5": { ativo: true, inicio: "18:00", fim: "23:00" },
      "6": { ativo: true, inicio: "18:00", fim: "23:00" }
    }
  },
  cardapioOnline: "",
  cardapioLocal: "",
  produtosSincronizados: [],
  clientes: {},
  dashboardHeartbeat: 0,
  whatsappConectado: false
};

const pausasHumanasPorChat = new Map(); // chatId -> timestamp ate quando pausar
const buffersMensagensPorChat = new Map(); // chatId -> { msgs: [], timer: null, contatoNome, telefone }
const historicoConversaPorChat = new Map(); // chatId -> array de { role, text }
const ultimoProcessamentoCmd = {
  reiniciarQr: 0,
  forcarSyncOnline: 0,
  extrairCardapioArquivo: 0,
  dispararAvisoVencimento: 0,
  atualizarBot: 0
};

// ============================================================================
// 3. INICIALIZAÇÃO DO WHATSAPP CLIENT
// ============================================================================
const client = new Client({
  authStrategy: new LocalAuth({
    clientId: `mom_${lojaId}`,
    dataPath: path.join(__dirname, ".wwebjs_auth")
  }),
  puppeteer: {
    headless: true,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--no-first-run",
      "--no-zygote"
    ]
  }
});

client.on("qr", async (qr) => {
  console.log(`[${lojaId}] Novo QR Code gerado.`);
  try {
    await refLoja.update({
      qrCode: qr,
      "status/status": "aguardando_qr",
      "whatsapp/qr": qr,
      "whatsapp/conectado": false,
      "whatsapp/trocando": false
    });
  } catch (err) {
    console.error("Erro ao salvar QR Code no Firebase:", err.message);
  }
});

client.on("authenticated", async () => {
  console.log(`[${lojaId}] WhatsApp autenticado.`);
  try {
    await refLoja.update({
      qrCode: "",
      "status/status": "autenticado",
      "whatsapp/trocando": false
    });
  } catch (_) {}
});

client.on("ready", async () => {
  estadoLoja.whatsappConectado = true;
  const wid = client.info && client.info.wid ? client.info.wid.user : "";
  console.log(`[${lojaId}] WhatsApp pronto! Número: ${wid || "desconhecido"}`);
  try {
    await refLoja.update({
      qrCode: "",
      "status/status": "conectado",
      "whatsapp/conectado": true,
      "whatsapp/numero": wid || "",
      "whatsapp/trocando": false
    });
  } catch (err) {
    console.error("Erro ao atualizar status conectado:", err.message);
  }
});

client.on("disconnected", async (reason) => {
  estadoLoja.whatsappConectado = false;
  console.warn(`[${lojaId}] WhatsApp desconectado:`, reason);
  try {
    await refLoja.update({
      "status/status": "desconectado",
      "whatsapp/conectado": false
    });
  } catch (_) {}
});

// ============================================================================
// 4. ESCUTAS DO FIREBASE (CONFIG, PRODUTOS, CLIENTES, PEDIDOS E COMANDOS)
// ============================================================================
function iniciarEscutasFirebase() {
  refLoja.child("info").on("value", (snap) => {
    if (snap.exists()) {
      estadoLoja.info = { ...estadoLoja.info, ...snap.val() };
    }
  });

  refLoja.child("config").on("value", (snap) => {
    if (snap.exists()) {
      const v = snap.val();
      estadoLoja.config = {
        ...estadoLoja.config,
        ...v,
        atendimento: { ...estadoLoja.config.atendimento, ...(v.atendimento || {}) },
        fontes: { ...estadoLoja.config.fontes, ...(v.fontes || {}) },
        entrega: { ...estadoLoja.config.entrega, ...(v.entrega || {}) },
        pagamentos: { ...estadoLoja.config.pagamentos, ...(v.pagamentos || {}) },
        horarios: { ...estadoLoja.config.horarios, ...(v.horarios || {}) }
      };
    }
  });

  refLoja.child("cardapio_online").on("value", (snap) => {
    estadoLoja.cardapioOnline = snap.val() || "";
  });

  refLoja.child("cardapio_local").on("value", (snap) => {
    estadoLoja.cardapioLocal = snap.val() || "";
  });

  refLoja.child("produtos_sincronizados").on("value", (snap) => {
    const val = snap.val();
    estadoLoja.produtosSincronizados = Array.isArray(val)
      ? val
      : val
      ? Object.values(val)
      : [];
  });

  refLoja.child("clientes").on("value", (snap) => {
    estadoLoja.clientes = snap.val() || {};
  });

  refLoja.child("status/dashboardHeartbeat").on("value", (snap) => {
    estadoLoja.dashboardHeartbeat = Number(snap.val() || 0);
  });

  // Pedidos: disparo "Saiu para entrega" e confirmação de Pix
  refLoja.child("pedidos").on("child_changed", async (snap) => {
    const pedido = snap.val();
    const pid = snap.key;
    if (!pedido || !estadoLoja.whatsappConectado) return;

    const chatId = normalizarChatId(pedido.telefone);
    if (!chatId) return;

    if (pedido.dispararSaiuEntrega) {
      const msgEntrega = `🛵 Olá, ${pedido.cliente || "cliente"}! Seu pedido acaba de sair para entrega. Fique de olho no celular/interfone!`;
      await enviarMensagemSegura(chatId, msgEntrega);
      await refLoja.child(`pedidos/${pid}`).update({
        dispararSaiuEntrega: false,
        saiuEntregaNotificado: true
      });
    }

    if (pedido.notificarClientePago) {
      const msgPago =
        estadoLoja.config.pagamentos.msgConfirmado ||
        "Pagamento confirmado com sucesso! ✅ Seu pedido já está na cozinha.";
      await enviarMensagemSegura(chatId, msgPago);
      await refLoja.child(`pedidos/${pid}`).update({
        notificarClientePago: false
      });
    }
  });

  // Comandos remotos do painel
  refLoja.child("comandos/reiniciarQr").on("value", async (snap) => {
    const val = snap.val();
    if (!val) return;
    const stamp = typeof val === "number" ? val : Date.now();
    if (stamp === ultimoProcessamentoCmd.reiniciarQr) return;
    ultimoProcessamentoCmd.reiniciarQr = stamp;

    console.log(`[${lojaId}] Comando reiniciarQr recebido.`);
    await refLoja.child("comandos/reiniciarQr").set(false);
    await refLoja.update({
      qrCode: "",
      "status/status": "reiniciando_qr",
      "whatsapp/qr": "",
      "whatsapp/conectado": false,
      "whatsapp/trocando": true
    });

    try {
      await client.logout();
    } catch (_) {}
    try {
      await client.destroy();
    } catch (_) {}
    setTimeout(() => client.initialize(), 2000);
  });

  refLoja.child("comandos/forcarSyncOnline").on("value", async (snap) => {
    const ts = Number(snap.val() || 0);
    if (!ts || ts === ultimoProcessamentoCmd.forcarSyncOnline) return;
    ultimoProcessamentoCmd.forcarSyncOnline = ts;
    await sincronizarCardapioOnline();
  });

  refLoja.child("comandos/extrairCardapioArquivo").on("value", async (snap) => {
    const cmd = snap.val();
    if (!cmd || !cmd.timestamp || cmd.timestamp === ultimoProcessamentoCmd.extrairCardapioArquivo) return;
    ultimoProcessamentoCmd.extrairCardapioArquivo = cmd.timestamp;
    await extrairCardapioDeArquivoComIA(cmd.mimeType, cmd.base64);
  });

  refLoja.child("comandos/dispararAvisoVencimento").on("value", async (snap) => {
    const ts = Number(snap.val() || 0);
    if (!ts || ts === ultimoProcessamentoCmd.dispararAvisoVencimento) return;
    ultimoProcessamentoCmd.dispararAvisoVencimento = ts;
    await registrarLogSistema(
      "Sistema MOM",
      lojaId,
      "Aviso de vencimento da assinatura acionado no painel",
      `Vencimento cadastrado: ${estadoLoja.info.dataVencimento || "não informado"}`,
      false,
      false
    );
  });

  refLoja.child("comandos/atualizarBot").on("value", async (snap) => {
    const ts = Number(snap.val() || 0);
    if (!ts || ts === ultimoProcessamentoCmd.atualizarBot) return;
    ultimoProcessamentoCmd.atualizarBot = ts;
    await executarAutoAtualizacaoBot();
  });
}

// ============================================================================
// 5. FUNÇÕES AUXILIARES DE REGRAS, HORÁRIOS, PRODUTOS E IA
// ============================================================================
function normalizarChatId(telefone) {
  const digitos = String(telefone || "").replace(/\D/g, "");
  if (!digitos) return null;
  if (digitos.includes("@c.us") || digitos.includes("@g.us")) return telefone;
  const numeroComDdi = digitos.startsWith("55") ? digitos : `55${digitos}`;
  return `${numeroComDdi}@c.us`;
}

function assinaturaValida() {
  const info = estadoLoja.info || {};
  if (info.bloqueadoManual) return false;
  if (!info.dataVencimento) return true;
  const hoje = new Date();
  hoje.setHours(0, 0, 0, 0);
  const venc = new Date(`${info.dataVencimento}T23:59:59`);
  return venc >= hoje;
}

function verificarLojaAberta() {
  const cfg = estadoLoja.config || {};
  if (cfg.pausaEmergenciaAte && Date.now() < Number(cfg.pausaEmergenciaAte)) {
    const horaVolta = new Date(Number(cfg.pausaEmergenciaAte)).toLocaleTimeString("pt-BR", {
      hour: "2-digit",
      minute: "2-digit"
    });
    return {
      aberta: false,
      motivo: `pausa_emergencia`,
      mensagem: `Estamos em uma pausa temporária na cozinha no momento (previsão de retorno às ${horaVolta}). Por favor, tente novamente mais tarde!`
    };
  }

  const agora = new Date();
  const dia = String(agora.getDay());
  const h = (cfg.horarios && cfg.horarios[dia]) || { ativo: true, inicio: "18:00", fim: "23:00" };

  if (!h.ativo) {
    return {
      aberta: false,
      motivo: "folga",
      mensagem: `Hoje não estamos realizando atendimentos/entregas. Confira nosso horário normal de funcionamento e volte em breve!`
    };
  }

  const minAtual = agora.getHours() * 60 + agora.getMinutes();
  const [hi, mi] = String(h.inicio || "18:00").split(":").map(Number);
  const [hf, mf] = String(h.fim || "23:00").split(":").map(Number);
  const minIni = hi * 60 + mi;
  const minFim = hf * 60 + mf;

  if (cfg.modoPresenca) {
    const painelAtivo = estadoLoja.dashboardHeartbeat && Date.now() - estadoLoja.dashboardHeartbeat < 35000;
    if (!painelAtivo || minAtual > minFim) {
      return {
        aberta: false,
        motivo: "fechada_presenca",
        mensagem: `No momento estamos fechados. Nosso horário programado hoje vai até ${h.fim} (com painel ativo). Assim que abrirmos, atendemos você!`
      };
    }
    return { aberta: true };
  }

  if (minAtual < minIni || minAtual > minFim) {
    return {
      aberta: false,
      motivo: "fora_horario",
      mensagem: `No momento estamos fechados. Nosso horário de funcionamento hoje é das ${h.inicio} às ${h.fim}.`
    };
  }

  return { aberta: true };
}

function obterAcrescimoMinutosDemanda() {
  const modo = estadoLoja.config.modoDemanda || "normal";
  if (modo === "chuva") return 30;
  if (modo === "intenso") return 15;
  return 0;
}

function montarResumoProdutosParaIA() {
  const lista = estadoLoja.produtosSincronizados || [];
  if (!Array.isArray(lista) || lista.length === 0) return "";

  return lista
    .map((p) => {
      const ilimitado = p.estoqueIlimitado !== false;
      const qtd = Number(p.quantidade || 0);
      const esgotado = !!p.esgotado || (!ilimitado && qtd <= 0);
      const preco = Number(p.preco || 0).toFixed(2);
      const precoFinal = Number(p.precoFinal ?? p.preco ?? 0).toFixed(2);
      const descTxt = p.desconto && String(p.desconto) !== "0" ? ` (desc: ${p.desconto}, final R$ ${precoFinal})` : "";
      const dispTxt = esgotado
        ? "ESGOTADO"
        : ilimitado
        ? "Disponível"
        : `Disponível (${qtd} un.)`;
      return `- ${p.nome}: R$ ${preco}${descTxt} [${dispTxt}]`;
    })
    .join("\n");
}

function detectarPedidoHumano(texto) {
  const t = String(texto || "").toLowerCase();
  return [
    "atendente",
    "humano",
    "falar com alguém",
    "falar com alguem",
    "gerente",
    "reclamação",
    "reclamacao",
    "errado",
    "queimado",
    "frio",
    "atrasou",
    "cobrança",
    "cobranca",
    "cancelar"
  ].some((p) => t.includes(p));
}

async function chamarGeminiTexto(prompt, partsExtra = []) {
  if (!GEMINI_API_KEY) {
    return null;
  }

  const contents = [
    {
      role: "user",
      parts: [{ text: prompt }, ...partsExtra]
    }
  ];

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(
    GEMINI_API_KEY
  )}`;

  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ contents })
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini HTTP ${res.status}: ${errText}`);
  }

  await incrementarMetrica("chamadasGemini", 1);
  const data = await res.json();
  const candidates = data.candidates || [];
  const parts = (candidates[0] && candidates[0].content && candidates[0].content.parts) || [];
  return parts.map((p) => p.text || "").join("").trim();
}

async function gerarRespostaAtendenteIA(chatId, contatoNome, telefone, mensagemCliente) {
  const nomeIA = (estadoLoja.info && estadoLoja.info.nomeIA) || "Méllani";
  const nomeLoja = (estadoLoja.info && estadoLoja.info.nome) || lojaId;
  const cfg = estadoLoja.config || {};
  const acrescimoMin = obterAcrescimoMinutosDemanda();
  const extraDemandaTxt =
    acrescimoMin > 0
      ? ` (Atenção: ritmo atual está com +${acrescimoMin} min de previsão; ${
          cfg.modoDemanda === "chuva" ? "avise educadamente sobre chuva/alta demanda." : "avise sobre movimento intenso."
        })`
      : "";

  const produtosTxt = montarResumoProdutosParaIA();
  const cardapioCombinado = [
    produtosTxt ? `PRODUTOS SINCRONIZADOS:\n${produtosTxt}` : "",
    cfg.fontes && cfg.fontes.linkOnline && estadoLoja.cardapioOnline
      ? `CARDÁPIO ONLINE:\n${estadoLoja.cardapioOnline}`
      : "",
    estadoLoja.cardapioLocal ? `CARDÁPIO LOCAL/IMPORTADO:\n${estadoLoja.cardapioLocal}` : ""
  ]
    .filter(Boolean)
    .join("\n\n");

  const at = cfg.atendimento || {};
  const regraHumano = at.temAtendenteWhatsapp
    ? `A loja possui atendente humano no WhatsApp (${
        at.modoHorarioHumano === "horario_especifico" ? at.horarioHumano : "mesmo horário da loja"
      }). Se o cliente pedir humano ou houver problema complexo, inclua exatamente a tag [CHAMAR_HUMANO] no final da resposta.`
    : `A loja NÃO possui atendente humano no WhatsApp. Se o cliente pedir humano ou relatar ocorrência/problema que o robô não resolva, oriente educadamente a ligar para ${
        at.telefoneContato || cfg.infoEndereco || "a loja"
      } ou comparecer ao endereço ${
        at.enderecoContato || cfg.infoEndereco || ""
      }, e inclua [OCORRENCIA_SEM_HUMANO] no final.`;

  const hist = historicoConversaPorChat.get(chatId) || [];
  const histTexto = hist
    .slice(-8)
    .map((m) => `${m.role === "user" ? "Cliente" : nomeIA}: ${m.text}`)
    .join("\n");

  const prompt = `Você é ${nomeIA}, atendente virtual simpática, natural e objetiva de "${nomeLoja}".
Nunca soe robótica. Faça upsell leve e natural quando fizer sentido (ex.: bebida ou acompanhamento), sem forçar.

INFORMAÇÕES DA LOJA:
- Endereço/Contato: ${cfg.infoEndereco || ""}
- Link do cardápio online: ${cfg.urlCardapioOnline || ""}
- Tempo de preparo/balcão: ${cfg.tempoPreparo || "20 a 30 minutos"}${extraDemandaTxt}
- Tempo de entrega: ${cfg.tempoEnvio || "35 a 50 minutos"}${extraDemandaTxt}
- Itens esgotados hoje: ${cfg.itensEsgotados || "Nenhum"}
- Avisos extras: ${cfg.avisoExtra || "Nenhum"}
- Pagamentos aceitos: Pix=${cfg.pagamentos?.aceitaPix !== false ? "Sim" : "Não"}, Cartão=${
    cfg.pagamentos?.aceitaCartao !== false ? "Sim" : "Não"
  }, Dinheiro=${cfg.pagamentos?.aceitaDinheiro !== false ? "Sim" : "Não"}
- Cupons ativos: ${cfg.pagamentos?.cupons || "Nenhum"}
- Entrega: modo=${cfg.entrega?.modo || "bairro"}, pedido mínimo=R$ ${cfg.entrega?.pedidoMinimo || 0}, frete grátis acima de=R$ ${
    cfg.entrega?.freteGratisAcima || 0
  }
  Bairros: ${cfg.entrega?.tabelaBairros || "Consultar"}
  Faixas KM: ${cfg.entrega?.faixasKm || "Consultar"}

CARDÁPIO DISPONÍVEL:
${cardapioCombinado || "Cardápio em atualização."}

REGRA DE ATENDIMENTO HUMANO:
${regraHumano}

HISTÓRICO RECENTE:
${histTexto || "(início da conversa)"}

MENSAGEM DO CLIENTE (${contatoNome || "Cliente"}):
${mensagemCliente}

Responda em português do Brasil de forma clara e útil para WhatsApp.`;

  try {
    const respostaBruta = await chamarGeminiTexto(prompt);
    if (!respostaBruta) {
      return `Olá, ${contatoNome || "tudo bem"}? Sou a ${nomeIA} da ${nomeLoja}! Recebi sua mensagem e já vou te ajudar. ${
        cfg.urlCardapioOnline ? `Confira nosso cardápio: ${cfg.urlCardapioOnline}` : ""
      }`.trim();
    }
    return respostaBruta;
  } catch (err) {
    console.error(`[${lojaId}] Erro na IA Gemini:`, err.message);
    return `Olá! Sou a ${nomeIA} da ${nomeLoja}. Tive uma instabilidade rápida agora, mas já já seguimos com seu atendimento!`;
  }
}

// ============================================================================
// 6. PROCESSAMENTO DE MENSAGENS, ÁUDIO E AGRUPAMENTO
// ============================================================================
client.on("message", async (msg) => {
  try {
    if (msg.fromMe || msg.from.endsWith("@g.us") || msg.from === "status@broadcast") {
      return;
    }

    if (!assinaturaValida()) {
      return;
    }

    const chatId = msg.from;
    const telefone = chatId.replace(/@c\.us$/i, "");
    const contato = await msg.getContact().catch(() => null);
    const contatoNome =
      (contato && (contato.pushname || contato.name)) || msg._data?.notifyName || "Cliente";

    let textoExtraido = (msg.body || "").trim();

    // Suporte a áudio (PTT / áudio enviado)
    if (msg.hasMedia && (msg.type === "ptt" || msg.type === "audio")) {
      const media = await msg.downloadMedia().catch(() => null);
      if (media && media.data) {
        if (GEMINI_API_KEY) {
          try {
            const transcricao = await chamarGeminiTexto(
              "Transcreva este áudio de cliente de delivery em português do Brasil, de forma fiel e direta.",
              [{ inlineData: { mimeType: media.mimetype || "audio/ogg", data: media.data } }]
            );
            textoExtraido = transcricao ? `[Áudio transcrito]: ${transcricao}` : "[Áudio recebido]";
          } catch (err) {
            console.error("Erro ao transcrever áudio:", err.message);
            textoExtraido = "[Áudio recebido]";
          }
        } else {
          textoExtraido = "[Áudio recebido]";
        }
      }
    }

    if (!textoExtraido) return;

    // Se o chat está em pausa humana ativa, não responde automaticamente
    const pausaAte = pausasHumanasPorChat.get(chatId) || 0;
    if (Date.now() < pausaAte) {
      await registrarLogSistema(contatoNome, telefone, textoExtraido, "(Robô em pausa para atendimento humano)", false, false);
      return;
    }

    // Agrupa mensagens curtas enviadas em sequência (janela de 2.5s)
    let buffer = buffersMensagensPorChat.get(chatId);
    if (!buffer) {
      buffer = { msgs: [], timer: null, contatoNome, telefone };
      buffersMensagensPorChat.set(chatId, buffer);
    }
    buffer.msgs.push(textoExtraido);
    buffer.contatoNome = contatoNome;
    buffer.telefone = telefone;

    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => {
      buffersMensagensPorChat.delete(chatId);
      processarLoteMensagens(chatId, buffer.contatoNome, buffer.telefone, buffer.msgs.join("\n"));
    }, 2500);
  } catch (err) {
    console.error(`[${lojaId}] Erro no evento message:`, err.message);
  }
});

async function processarLoteMensagens(chatId, contatoNome, telefone, mensagemConsolidada) {
  await incrementarMetrica("atendimentos", 1);

  const statusLoja = verificarLojaAberta();
  if (!statusLoja.aberta) {
    await enviarMensagemSegura(chatId, statusLoja.mensagem);
    await registrarLogSistema(contatoNome, telefone, mensagemConsolidada, statusLoja.mensagem, false, false);
    return;
  }

  let respostaFinal = await gerarRespostaAtendenteIA(chatId, contatoNome, telefone, mensagemConsolidada);
  let ocorrencia = false;
  let alertaSonoro = false;

  const at = estadoLoja.config.atendimento || {};
  const pediuHumano = respostaFinal.includes("[CHAMAR_HUMANO]") || detectarPedidoHumano(mensagemConsolidada);

  if (respostaFinal.includes("[OCORRENCIA_SEM_HUMANO]")) {
    respostaFinal = respostaFinal.replace(/\[OCORRENCIA_SEM_HUMANO\]/g, "").trim();
    ocorrencia = true;
    alertaSonoro = false;
  }

  if (respostaFinal.includes("[CHAMAR_HUMANO]")) {
    respostaFinal = respostaFinal.replace(/\[CHAMAR_HUMANO\]/g, "").trim();
  }

  if (pediuHumano && at.temAtendenteWhatsapp && at.chamarHumanoAoFalhar !== false) {
    const minPausa = Math.max(1, Number(at.pausaHumanaMin || estadoLoja.config.pausaHumanaMin || 20));
    pausasHumanasPorChat.set(chatId, Date.now() + minPausa * 60000);
    ocorrencia = true;
    alertaSonoro = at.alertaSonoroHumano !== false;
    if (!respostaFinal) {
      respostaFinal = `Vou chamar um atendente humano para te ajudar por aqui. O atendimento automático ficará pausado por ${minPausa} minutos nesta conversa.`;
    }
  }

  const hist = historicoConversaPorChat.get(chatId) || [];
  hist.push({ role: "user", text: mensagemConsolidada });
  hist.push({ role: "model", text: respostaFinal });
  historicoConversaPorChat.set(chatId, hist.slice(-16));

  await enviarMensagemSegura(chatId, respostaFinal);
  await registrarLogSistema(contatoNome, telefone, mensagemConsolidada, respostaFinal, ocorrencia, alertaSonoro);
}

async function enviarMensagemSegura(chatId, texto) {
  if (!texto || !estadoLoja.whatsappConectado) return;
  try {
    await client.sendMessage(chatId, texto);
  } catch (err) {
    console.error(`[${lojaId}] Falha ao enviar mensagem para ${chatId}:`, err.message);
  }
}

// ============================================================================
// 7. SINCRONIZAÇÃO DE CARDÁPIO, EXTRAÇÃO DE ARQUIVO, ANIVERSÁRIOS E UPDATE
// ============================================================================
async function sincronizarCardapioOnline() {
  const url = (estadoLoja.config && estadoLoja.config.urlCardapioOnline) || "";
  if (!url) return;
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const html = await res.text();
    const textoLimpo = html
      .replace(/<script[\s\S]*?<\/script>/gi, " ")
      .replace(/<style[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 8000);

    if (textoLimpo) {
      await refLoja.child("cardapio_online").set(textoLimpo);
      console.log(`[${lojaId}] Cardápio online sincronizado de ${url}`);
    }
  } catch (err) {
    console.error(`[${lojaId}] Erro ao sincronizar cardápio online:`, err.message);
  }
}

async function extrairCardapioDeArquivoComIA(mimeType, base64) {
  if (!base64 || !GEMINI_API_KEY) return;
  try {
    const extraido = await chamarGeminiTexto(
      "Extraia todos os itens, descrições e preços deste cardápio em lista limpa e organizada em português.",
      [{ inlineData: { mimeType: mimeType || "image/jpeg", data: base64 } }]
    );
    if (extraido) {
      await refLoja.child("cardapio_local").set(extraido);
      console.log(`[${lojaId}] Cardápio extraído de arquivo via IA.`);
    }
  } catch (err) {
    console.error(`[${lojaId}] Erro ao extrair cardápio de arquivo:`, err.message);
  }
}

async function verificarAniversariantesDoDia() {
  if (!estadoLoja.whatsappConectado || !assinaturaValida()) return;
  const clientes = estadoLoja.clientes || {};
  const hoje = new Date();
  const dd = String(hoje.getDate()).padStart(2, "0");
  const mm = String(hoje.getMonth() + 1).padStart(2, "0");
  const hojeDdMm = `${dd}/${mm}`;
  const anoAtual = String(hoje.getFullYear());

  const modeloMsg =
    (estadoLoja.config && estadoLoja.config.msgAniversario) ||
    "Feliz aniversário, {nome}! 🎂🎉 Desejamos um dia incrível para você!";

  for (const [telKey, cli] of Object.entries(clientes)) {
    if (!cli || cli.aniversario !== hojeDdMm) continue;
    if (cli.ultimoAniversarioEnviado === anoAtual) continue;

    const chatId = normalizarChatId(cli.telefone || telKey);
    if (!chatId) continue;

    const msgPersonalizada = modeloMsg.replace(/\{nome\}/gi, cli.nome || "cliente");
    await enviarMensagemSegura(chatId, msgPersonalizada);
    await refLoja.child(`clientes/${telKey}/ultimoAniversarioEnviado`).set(anoAtual);
  }
}

async function executarAutoAtualizacaoBot() {
  console.log(`[${lojaId}] Baixando atualização do bot.js...`);
  try {
    const res = await fetch(GITHUB_BOT_RAW_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const novoCodigo = await res.text();
    if (!novoCodigo || !novoCodigo.includes("whatsapp-web.js")) {
      throw new Error("Conteúdo baixado inválido.");
    }
    fs.writeFileSync(__filename, novoCodigo, "utf8");
    console.log(`[${lojaId}] bot.js atualizado com sucesso! Reiniciando processo...`);
    process.exit(0);
  } catch (err) {
    console.error(`[${lojaId}] Falha na auto-atualização:`, err.message);
  }
}

async function registrarLogSistema(cliente, telefone, pergunta, resposta, ocorrencia, alertaSonoro) {
  try {
    await refLoja.child("logs").push({
      cliente: cliente || "Cliente",
      telefone: telefone || "",
      pergunta: pergunta || "",
      resposta: resposta || "",
      hora: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" }),
      ocorrencia: !!ocorrencia,
      alertaSonoro: !!alertaSonoro
    });
  } catch (_) {}
}

async function incrementarMetrica(campo, delta) {
  try {
    await refLoja.child(`metricas/${campo}`).transaction((atual) => (Number(atual) || 0) + delta);
  } catch (_) {}
}

// ============================================================================
// 8. HEARTBEAT E ROTINAS PERIÓDICAS
// ============================================================================
function iniciarRotinasPeriodicas() {
  const enviarPulse = () => {
    refLoja.child("status/botHeartbeat").set(Date.now()).catch(() => {});
  };
  enviarPulse();
  setInterval(enviarPulse, 20000);

  setInterval(verificarAniversariantesDoDia, 15 * 60 * 1000);
  setTimeout(verificarAniversariantesDoDia, 10000);
}

// ============================================================================
// 9. ARRANQUE
// ============================================================================
console.log(`Iniciando MOM Bot para unidade: ${lojaId}`);
iniciarEscutasFirebase();
iniciarRotinasPeriodicas();
client.initialize();
