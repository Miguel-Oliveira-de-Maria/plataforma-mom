const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  Browsers
} = require('@whiskeysockets/baileys');
const pino = require('pino');
const puppeteer = require('puppeteer');
const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { GoogleGenerativeAI } = require('@google/generative-ai');
const admin = require('firebase-admin');

// =========================================================================
// 1. INICIALIZAÇÃO MULTI-LOJA & FIREBASE ADMIN
// =========================================================================
const lojaConfigLocal = JSON.parse(fs.readFileSync(path.join(__dirname, 'loja.json'), 'utf8'));
const LOJA_ID = lojaConfigLocal.lojaId;

const serviceAccount = require(path.join(__dirname, 'serviceAccountKey.json'));
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
  databaseURL: "https://plataforma-mom-default-rtdb.firebaseio.com"
});

const db = admin.database();
const refLoja = db.ref(`mom_clientes/${LOJA_ID}`);

// Chaves das 3 IAs (carregadas do loja.json, ambiente ou mom_global no Firebase)
let GEMINI_API_KEY = lojaConfigLocal.geminiApiKey || process.env.GEMINI_API_KEY || "";
let GROQ_API_KEY = lojaConfigLocal.groqApiKey || process.env.GROQ_API_KEY || "";
let OPENROUTER_API_KEY = lojaConfigLocal.openrouterApiKey || process.env.OPENROUTER_API_KEY || "";
let genAI = GEMINI_API_KEY ? new GoogleGenerativeAI(GEMINI_API_KEY) : null;

// Estados em memória
let infoLoja = { nome: LOJA_ID, nomeIA: "Méllani" };
let configLoja = {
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
  atendimento: {
    temAtendenteWhatsapp: false,
    pausaHumanaMin: 20,
    chamarHumanoAoFalhar: true,
    modoHorarioHumano: "mesmo_horario_loja",
    horarioHumano: "mesmo horário de funcionamento da loja",
    alertaSonoroHumano: true,
    telefoneContato: "",
    enderecoContato: ""
  },
  fontes: { linkOnline: true, fotoImpresso: false, catalogoWpp: true, precosDuplos: true, fecharPedidoNoChat: false },
  entrega: { modo: "bairro", pedidoMinimo: 0, freteGratisAcima: 0, raioMaxKm: 10, tabelaBairros: "", faixasKm: "" },
  pagamentos: { aceitaPix: true, aceitaCartao: true, aceitaDinheiro: true, provedorPix: "mercadopago", cupons: "" },
  horarios: {}
};

let cardapioOnline = "";
let cardapioLocal = "";
let conversasPausadas = {};
let sockGlobal = null;
let dashboardHeartbeat = 0;

// Buffer de agrupamento de mensagens curtas + histórico curto
const bufferMensagens = {};
const historicoChat = {};
const clientesApresentados = new Set();

// =========================================================================
// 2. LISTENERS EM TEMPO REAL DO PAINEL MOM
// =========================================================================
function iniciarListeners() {
  db.ref("mom_global/geminiApiKey").on("value", (snap) => {
    if (snap.exists() && snap.val()) {
      GEMINI_API_KEY = snap.val();
      genAI = new GoogleGenerativeAI(GEMINI_API_KEY);
    }
  });

  db.ref("mom_global/groqApiKey").on("value", (snap) => {
    if (snap.exists() && snap.val()) {
      GROQ_API_KEY = snap.val();
    }
  });

  db.ref("mom_global/openrouterApiKey").on("value", (snap) => {
    if (snap.exists() && snap.val()) {
      OPENROUTER_API_KEY = snap.val();
    }
  });

  refLoja.child("info").on("value", (snap) => {
    if (snap.exists()) infoLoja = { ...infoLoja, ...snap.val() };
  });

  refLoja.child("config").on("value", (snap) => {
    if (snap.exists()) {
      const v = snap.val();
      configLoja = {
        ...configLoja,
        ...v,
        atendimento: { ...configLoja.atendimento, ...(v.atendimento || {}) },
        fontes: { ...configLoja.fontes, ...(v.fontes || {}) },
        entrega: { ...configLoja.entrega, ...(v.entrega || {}) },
        pagamentos: { ...configLoja.pagamentos, ...(v.pagamentos || {}) }
      };
    }
  });

  refLoja.child("cardapio_online").on("value", (snap) => { cardapioOnline = snap.val() || ""; });
  refLoja.child("cardapio_local").on("value", (snap) => { cardapioLocal = snap.val() || ""; });

  refLoja.child("status/dashboardHeartbeat").on("value", (snap) => {
    dashboardHeartbeat = Number(snap.val() || 0);
  });

  refLoja.child("conversas_pausadas").on("value", (snap) => {
    conversasPausadas = snap.val() || {};
  });

  // Comandos remotos vindos do painel
  refLoja.child("comandos").on("value", async (snap) => {
    const cmd = snap.val() || {};

    if (cmd.reiniciarQr) {
      await refLoja.child("comandos/reiniciarQr").set(false);
      await refLoja.child("whatsapp").update({ conectado: false, qr: "", trocando: true });
      console.log("[CMD] Trocando número / Gerando novo QR Code...");
      try { if (sockGlobal) await sockGlobal.logout(); } catch (_) {}
      const sessaoDir = path.join(__dirname, `sessao_${LOJA_ID}`);
      if (fs.existsSync(sessaoDir)) fs.rmSync(sessaoDir, { recursive: true, force: true });
      setTimeout(conectarWhatsApp, 2000);
    }

    if (cmd.forcarSyncOnline) {
      await refLoja.child("comandos/forcarSyncOnline").set(0);
      sincronizarCardapioOnline();
    }

    if (cmd.extrairCardapioArquivo && cmd.extrairCardapioArquivo.base64) {
      const arq = cmd.extrairCardapioArquivo;
      await refLoja.child("comandos/extrairCardapioArquivo").remove();
      extrairCardapioDeArquivoIA(arq.base64, arq.mimeType);
    }

    if (cmd.atualizarBot) {
      await refLoja.child("comandos/atualizarBot").set(0);
      console.log("[CMD] Baixando atualização remota do GitHub...");
      try {
        execSync('powershell -Command "Invoke-WebRequest -Uri \'https://raw.githubusercontent.com/Miguel-Oliveira-de-Maria/plataforma-mom/main/bot.js\' -OutFile \'bot.js\'"');
        console.log("[CMD] Atualizado! Reiniciando processo...");
        process.exit(0);
      } catch (e) {
        console.error("[CMD] Falha ao atualizar:", e.message);
      }
    }
  });

  // Notificação de "Saiu para Entrega" ou "Pix Pago"
  refLoja.child("pedidos").on("child_changed", async (snap) => {
    const pid = snap.key;
    const p = snap.val() || {};
    if (!sockGlobal || !p.jid) return;

    if (p.dispararSaiuEntrega && !p.saiuEntregaNotificado) {
      await refLoja.child(`pedidos/${pid}`).update({ dispararSaiuEntrega: false, saiuEntregaNotificado: true });
      await sockGlobal.sendMessage(p.jid, {
        text: `🛵 Boa notícia, ${p.cliente || "cliente"}! Seu pedido acabou de sair para entrega e logo chega aí! 😋`
      });
    }

    if (p.notificarClientePago && p.statusPagamento === "PAGO") {
      await refLoja.child(`pedidos/${pid}/notificarClientePago`).set(false);
      const msgPago = configLoja.pagamentos?.msgConfirmado || "Pagamento confirmado com sucesso! ✅ Seu pedido já está sendo preparado.";
      await sockGlobal.sendMessage(p.jid, { text: msgPago });
    }
  });
}

// Heartbeat do PC da loja para a Torre Master
setInterval(() => {
  refLoja.child("status/botHeartbeat").set(Date.now()).catch(() => {});
}, 30000);

// =========================================================================
// 3. SINCRONIZAÇÃO DE CARDÁPIO ONLINE & EXTRAÇÃO DE IMAGEM/PDF
// =========================================================================
async function sincronizarCardapioOnline() {
  const url = configLoja.urlCardapioOnline;
  if (!url || !configLoja.fontes?.linkOnline) return;
  console.log(`[SYNC] Lendo cardápio online: ${url}`);
  let browser;
  try {
    browser = await puppeteer.launch({ headless: "new", channel: "chrome" });
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
    await new Promise((r) => setTimeout(r, 3000));
    const texto = await page.evaluate(() => document.body.innerText);
    await refLoja.child("cardapio_online").set(texto);
    console.log("[SYNC] Cardápio online atualizado com sucesso!");
  } catch (err) {
    console.error("[SYNC] Erro ao sincronizar link:", err.message);
  } finally {
    if (browser) await browser.close();
  }
}

setInterval(sincronizarCardapioOnline, 2 * 60 * 60 * 1000);

async function extrairCardapioDeArquivoIA(base64Data, mimeType) {
  if (!genAI) return;
  try {
    const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });
    const res = await model.generateContent([
      { inlineData: { data: base64Data, mimeType: mimeType || "image/jpeg" } },
      { text: "Transcreva todos os itens, categorias, descrições e preços exatos deste cardápio em lista limpa organizada." }
    ]);
    const extraido = res.response.text();
    await refLoja.child("cardapio_local").set(extraido);
    console.log("[IA] Cardápio extraído de arquivo com sucesso!");
  } catch (e) {
    console.error("[IA] Erro ao extrair cardápio do arquivo:", e.message);
  }
}

// =========================================================================
// 4. VERIFICAÇÃO DE HORÁRIO, PRESENÇA E ATENDENTE HUMANO
// =========================================================================
function verificarStatusOperacao() {
  const agora = new Date(new Date().toLocaleString("en-US", { timeZone: "America/Sao_Paulo" }));
  const diasNomes = ["Domingo", "Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado"];
  const idxHoje = agora.getDay();
  const horaFormatada = `${String(agora.getHours()).padStart(2, "0")}:${String(agora.getMinutes()).padStart(2, "0")}`;

  if (configLoja.pausaEmergenciaAte && Date.now() < configLoja.pausaEmergenciaAte) {
    const volta = new Date(configLoja.pausaEmergenciaAte).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
    return { aberto: false, motivo: `Pausa temporária até ${volta}`, horaFormatada, diaSemana: diasNomes[idxHoje] };
  }

  const h = (configLoja.horarios && configLoja.horarios[String(idxHoje)]) || null;
  if (!h || !h.ativo) {
    return { aberto: false, motivo: "Hoje a loja está fechada (folga semanal).", horaFormatada, diaSemana: diasNomes[idxHoje] };
  }

  const minAtual = agora.getHours() * 60 + agora.getMinutes();
  const [hi, mi] = (h.inicio || "18:00").split(":").map(Number);
  const [hf, mf] = (h.fim || "23:00").split(":").map(Number);
  const minIni = hi * 60 + mi;
  const minFim = hf * 60 + mf;

  if (configLoja.modoPresenca) {
    const painelAberto = dashboardHeartbeat > 0 && (Date.now() - dashboardHeartbeat < 45000);
    if (!painelAberto) {
      return { aberto: false, motivo: "Painel da loja fechado no momento.", horaFormatada, diaSemana: diasNomes[idxHoje], horarioHoje: `${h.inicio} às ${h.fim}` };
    }
    const dentroLimite = minAtual <= minFim;
    return { aberto: dentroLimite, motivo: dentroLimite ? "Aberta" : `Encerramos às ${h.fim}`, horaFormatada, diaSemana: diasNomes[idxHoje], horarioHoje: `${h.inicio} às ${h.fim}` };
  }

  const dentroGrade = (minFim >= minIni)
    ? (minAtual >= minIni && minAtual <= minFim)
    : (minAtual >= minIni || minAtual <= minFim);

  return {
    aberto: dentroGrade,
    motivo: dentroGrade ? "Aberta" : `Funcionamos hoje das ${h.inicio} às ${h.fim}`,
    horaFormatada,
    diaSemana: diasNomes[idxHoje],
    horarioHoje: `${h.inicio} às ${h.fim}`
  };
}

// =========================================================================
// 5. MOTOR MULTI-IA EM CASCATA (1ª GEMINI -> 2ª GROQ -> 3ª OPENROUTER)
// =========================================================================
function montarPromptSistema(statusOp, isPrimeiraMsg) {
  const nomeIA = infoLoja.nomeIA || "Méllani";
  const apelidoIA = nomeIA.length > 4 ? nomeIA.slice(0, 4) : nomeIA;
  const nomeLoja = infoLoja.nome || LOJA_ID;
  const atend = configLoja.atendimento || {};

  let extraMin = 0;
  if (configLoja.modoDemanda === "intenso") extraMin = 15;
  if (configLoja.modoDemanda === "chuva") extraMin = 30;
  const avisoDemanda = extraMin > 0 ? ` (ATENÇÃO: movimento intenso/chuva hoje, acrescente +${extraMin} min nos prazos base!)` : "";

  let blocoAtendimentoHumano = "";
  if (atend.temAtendenteWhatsapp) {
    blocoAtendimentoHumano = `
ATENDIMENTO HUMANO NO WHATSAPP: ATIVO.
- Horário do atendente humano: ${atend.modoHorarioHumano === "horario_especifico" ? atend.horarioHumano : "Mesmo horário de funcionamento da loja"}.
- Se o cliente reclamar (atraso, item errado, reembolso) OU pedir para falar com humano OU fizer uma pergunta que você não consiga resolver com os dados abaixo:
  ${atend.chamarHumanoAoFalhar ? 'Peça desculpas/avise com simpatia que já chamou um atendente da equipe para assumir aqui no WhatsApp e finalize sua resposta com a tag exata: [TRANSBORDO]' : 'Explique educadamente o que está ao seu alcance.'}`;
  } else {
    blocoAtendimentoHumano = `
ATENDIMENTO HUMANO NO WHATSAPP: NÃO DISPONÍVEL.
- Esta loja NÃO possui atendente humano respondendo neste WhatsApp (somente você, ${nomeIA}).
- Se houver reclamação, problema com pedido em andamento ou solicitação fora do cardápio/regras, NÃO diga que chamou alguém no WhatsApp. Oriente o cliente com educação a entrar em contato pelo telefone ${atend.telefoneContato || configLoja.infoEndereco || "da loja"} ou comparecer presencialmente em ${atend.enderecoContato || configLoja.infoEndereco || "nosso endereço"}, e finalize sua resposta com a tag: [ALERTA_PAINEL]`;
  }

  return `
Você é ${nomeIA}, atendente virtual oficial de "${nomeLoja}" no WhatsApp.
${isPrimeiraMsg
    ? `APRESENTAÇÃO OBRIGATÓRIA NESTA PRIMEIRA MENSAGEM: Diga exatamente "Eu me chamo ${nomeIA}, mas pode me chamar de ${apelidoIA}" de forma simpática.`
    : `NÃO repita seu nome nem se apresente novamente nesta conversa.`}

ESTILO DE RESPOSTA HUMANO (OBRIGATÓRIO):
- Responda em frases curtas, diretas e simpáticas, como um atendente real.
- Separe cada ideia ou pergunta em parágrafos curtos com UMA linha em branco entre eles (nunca envie blocos gigantes).
- Proibido usar palavras robóticas ("turbinar", "experiência gastronômica", "imperdível", "prezado cliente"). Máximo 1 ou 2 emojis por resposta.
- Quando o cliente estiver em dúvida, aja como consultora: faça no máximo 1 ou 2 perguntas rápidas sobre o gosto dele e sugira 2 opções reais do cardápio com preços exatos.
- UPSELL NATURAL: Ao falar de lanche/prato principal, sugira de forma leve 1 acompanhamento ou bebida real do cardápio com preço.

STATUS ATUAL DA LOJA (${statusOp.horaFormatada} - ${statusOp.diaSemana}):
${statusOp.aberto ? "LOJA ABERTA E ACEITANDO PEDIDOS." : `LOJA FECHADA NO MOMENTO (${statusOp.motivo}).`}

REGRA DE LOJA FECHADA (SE ESTIVER FECHADA):
- Etapa 1 (primeira mensagem): Informe os horários de funcionamento da grade abaixo, NÃO envie link de pedido ainda e termine perguntando: "Quer que eu te mande um oi aqui no WhatsApp assim que a loja abrir?"
- Etapa 2 (se o cliente aceitar ser avisado): Escreva [AVISAR_ABERTURA] no final da resposta, confirme que anotou o contato para chamar na abertura e envie o link do cardápio (${configLoja.urlCardapioOnline || "cardápio abaixo"}) se disponível.

MODO DE FECHAMENTO DO PEDIDO:
${configLoja.fontes?.fecharPedidoNoChat
    ? `- Feche o pedido diretamente no WhatsApp! Colete: itens, entrega ou retirada, endereço/bairro, forma de pagamento (Pix, Cartão/Maquininha ou Dinheiro/Troco). Quando o cliente confirmar tudo, envie o resumo completo e finalize com a tag [PEDIDO_CONFIRMADO].`
    : `- Informe os valores exatos do cardápio, faça a soma se houver mais de 1 item e encaminhe naturalmente para concluir pelo link oficial: ${configLoja.urlCardapioOnline || ""}`}

PRAZOS DE ENTREGA E PREPARO${avisoDemanda}:
- Balcão/Retirada: ${configLoja.tempoPreparo}
- Delivery/Motoboy: ${configLoja.tempoEnvio}

ENTREGA & TAXAS (${configLoja.entrega?.modo === "km" ? "Por KM via CEP" : "Por Bairro"}):
- Pedido mínimo: R$ ${configLoja.entrega?.pedidoMinimo || 0} | Frete grátis acima de: R$ ${configLoja.entrega?.freteGratisAcima || 0}
- Tabela Bairros: ${configLoja.entrega?.tabelaBairros || "Consultar"}
- Faixas KM: ${configLoja.entrega?.faixasKm || "Consultar"}

PAGAMENTOS & CUPONS:
- Aceita: ${[configLoja.pagamentos?.aceitaPix && "Pix", configLoja.pagamentos?.aceitaCartao && "Cartão", configLoja.pagamentos?.aceitaDinheiro && "Dinheiro"].filter(Boolean).join(", ")}
- Chave Pix (se chave direta): ${configLoja.pagamentos?.chaveManual || "Gerado no pedido"} (${configLoja.pagamentos?.favorecidoManual || ""})
- Cupons ativos: ${configLoja.pagamentos?.cupons || "Nenhum"}

ITENS ESGOTADOS HOJE (NÃO VENDER, SUGERIR SUBSTITUTO):
${configLoja.itensEsgotados || "Nenhum item em falta hoje."}

AVISOS EXTRAS E ENDEREÇO:
- Endereço/Fixo: ${configLoja.infoEndereco || ""}
- Promoções/Avisos: ${configLoja.avisoExtra || ""}

${blocoAtendimentoHumano}

CARDÁPIO ONLINE SINCRONIZADO:
${configLoja.fontes?.linkOnline ? (cardapioOnline || "Não carregado") : "Desativado"}

CARDÁPIO LOCAL / BALCÃO / IMPORTADO:
${cardapioLocal || "Nenhum item local cadastrado"}

GRADE HORÁRIA SEMANAL:
${JSON.stringify(configLoja.horarios || {})}
`;
}

async function chamarIAOpenAICompativel(url, apiKey, nomeProvedor, modelo, systemPrompt, historico, textoAtual) {
  const mensagens = [{ role: "system", content: systemPrompt }];

  for (const h of historico.slice(-6)) {
    const role = h.role === "model" ? "assistant" : "user";
    const txt = (h.parts && h.parts[0] && h.parts[0].text) || "";
    if (txt) mensagens.push({ role, content: txt });
  }
  mensagens.push({ role: "user", content: textoAtual });

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${apiKey}`
    },
    body: JSON.stringify({
      model: modelo,
      messages: mensagens,
      temperature: 0.7
    })
  });

  if (!resp.ok) {
    const corpoErro = await resp.text();
    throw new Error(`[${nomeProvedor} ${resp.status}] ${corpoErro.slice(0, 160)}`);
  }

  const dados = await resp.json();
  const conteudo = dados?.choices?.[0]?.message?.content;
  if (!conteudo) throw new Error(`[${nomeProvedor}] Resposta vazia`);
  return conteudo;
}

async function gerarRespostaIA(telefone, nomeCliente, conteudoTexto, audioBuffer = null, audioMime = null) {
  const statusOp = verificarStatusOperacao();
  const isPrimeiraMsg = !clientesApresentados.has(telefone);
  const instrucaoCompleta = montarPromptSistema(statusOp, isPrimeiraMsg);

  if (!historicoChat[telefone]) historicoChat[telefone] = [];
  const histAtual = historicoChat[telefone].slice(-10);

  let resposta = null;
  let ultimoErro = null;

  // 1ª IA: GEMINI (suporta texto e áudio direto)
  if (genAI) {
    const modelosGemini = ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.1-flash-lite"];
    for (let i = 0; i < modelosGemini.length; i++) {
      const nomeMod = modelosGemini[i];
      try {
        const modAtual = genAI.getGenerativeModel({
          model: nomeMod,
          systemInstruction: instrucaoCompleta
        });
        const chatAtual = modAtual.startChat({ history: histAtual });
        const payloadIA = audioBuffer
          ? [
              { inlineData: { data: audioBuffer.toString("base64"), mimeType: audioMime || "audio/ogg" } },
              { text: `O cliente ${nomeCliente} enviou este áudio. Ouça com atenção e responda naturalmente.` }
            ]
          : `Cliente (${nomeCliente}): ${conteudoTexto}`;

        const result = await chatAtual.sendMessage(payloadIA);
        resposta = result.response.text();
        ultimoErro = null;
        break;
      } catch (err) {
        ultimoErro = err;
        const msgErro = String(err.message || "");
        console.log(`[IA - Gemini ${nomeMod}] Falhou: ${err.status || ""} ${msgErro.slice(0, 120)}`);
        if (msgErro.includes("GenerateRequestsPerDay") || msgErro.includes("PerDay")) {
          break;
        }
      }
    }
  }

  const textoParaFallback = audioBuffer
    ? `Cliente (${nomeCliente}) enviou uma mensagem de áudio (peça com educação para enviar por texto, pois o leitor de áudio está indisponível no momento).`
    : `Cliente (${nomeCliente}): ${conteudoTexto}`;

  // 2ª IA: GROQ (se Gemini falhou)
  if (!resposta && GROQ_API_KEY) {
    try {
      console.log("[IA] Acionando 2ª IA (Groq)...");
      resposta = await chamarIAOpenAICompativel(
        "https://api.groq.com/openai/v1/chat/completions",
        GROQ_API_KEY,
        "Groq",
        "llama-3.3-70b-versatile",
        instrucaoCompleta,
        histAtual,
        textoParaFallback
      );
      ultimoErro = null;
    } catch (err) {
      ultimoErro = err;
      console.log(`[IA - Groq] Falhou: ${err.message.slice(0, 140)}`);
    }
  }

  // 3ª IA: OPENROUTER (se Gemini e Groq falharam)
  if (!resposta && OPENROUTER_API_KEY) {
    try {
      console.log("[IA] Acionando 3ª IA (OpenRouter)...");
      resposta = await chamarIAOpenAICompativel(
        "https://openrouter.ai/api/v1/chat/completions",
        OPENROUTER_API_KEY,
        "OpenRouter",
        "meta-llama/llama-3.3-70b-instruct:free",
        instrucaoCompleta,
        histAtual,
        textoParaFallback
      );
      ultimoErro = null;
    } catch (err) {
      ultimoErro = err;
      console.log(`[IA - OpenRouter] Falhou: ${err.message.slice(0, 140)}`);
    }
  }

  if (!resposta) {
    throw ultimoErro || new Error("Nenhuma IA configurada (geminiApiKey, groqApiKey ou openrouterApiKey) ou todas falharam.");
  }

  clientesApresentados.add(telefone);
  historicoChat[telefone].push({ role: "user", parts: [{ text: conteudoTexto || "[Áudio enviado pelo cliente]" }] });
  historicoChat[telefone].push({ role: "model", parts: [{ text: resposta }] });
  if (historicoChat[telefone].length > 10) {
    historicoChat[telefone] = historicoChat[telefone].slice(-10);
  }

  refLoja.child("metricas/chamadasGemini").set(admin.database.ServerValue.increment(1)).catch(() => {});
  return resposta;
}

// =========================================================================
// 6. CONEXÃO WHATSAPP (BAILEYS) E CONTROLE DE PAUSA HUMANA
// =========================================================================
async function pausarIA(telefone, nome) {
  const minutos = Number(configLoja.atendimento?.pausaHumanaMin || configLoja.pausaHumanaMin || 20);
  const expiraEm = Date.now() + minutos * 60 * 1000;
  await refLoja.child(`conversas_pausadas/${telefone}`).set({
    nome: nome || telefone,
    expiraEm
  });
}

async function conectarWhatsApp() {
  const sessaoDir = path.join(__dirname, `sessao_${LOJA_ID}`);
  const { state, saveCreds } = await useMultiFileAuthState(sessaoDir);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));

  const sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: 'silent' }),
    browser: Browsers.ubuntu('Chrome'),
    syncFullHistory: false
  });
  sockGlobal = sock;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (qr) {
      console.log(`[${LOJA_ID}] Novo QR Code gerado! Escaneie pelo Painel MOM.`);
      await refLoja.child("qrCode").set(qr);
      await refLoja.child("whatsapp").update({ conectado: false, qr, trocando: false });
    }
    if (connection === 'open') {
      const numero = sock.user?.id?.split(':')[0] || "";
      console.log(`[${LOJA_ID}] WhatsApp CONECTADO (${numero})!`);
      await refLoja.child("qrCode").set("");
      await refLoja.child("status/status").set("conectado");
      await refLoja.child("whatsapp").update({ conectado: true, qr: "", numero, trocando: false });
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const deveReconectar = statusCode !== DisconnectReason.loggedOut;
      await refLoja.child("status/status").set("desconectado");
      await refLoja.child("whatsapp").update({ conectado: false });
      if (deveReconectar) {
        console.log(`[${LOJA_ID}] Reconectando WhatsApp (código: ${statusCode || "desconhecido"})...`);
        setTimeout(conectarWhatsApp, 3000);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    const msg = messages[0];
    if (!msg.message || msg.key.remoteJid.endsWith('@g.us') || msg.key.remoteJid === 'status@broadcast') return;

    const jid = msg.key.remoteJid;
    const telefone = jid.split('@')[0];
    const nomeCliente = msg.pushName || telefone;

    // Detecção automática de intervenção humana no celular da loja
    if (msg.key.fromMe) {
      if (configLoja.atendimento?.temAtendenteWhatsapp) {
        const minPausa = configLoja.atendimento?.pausaHumanaMin || configLoja.pausaHumanaMin || 20;
        console.log(`[HUMANO] Intervenção manual detectada para ${telefone}. Pausando IA por ${minPausa} min.`);
        await pausarIA(telefone, nomeCliente);
      }
      return;
    }

    // Verifica se a conversa está pausada para atendente humano
    if (conversasPausadas[telefone]) {
      if (Date.now() < conversasPausadas[telefone].expiraEm) {
        return;
      } else {
        await refLoja.child(`conversas_pausadas/${telefone}`).remove();
      }
    }

    // Suporte a Áudio
    const msgAudio = (msg.message?.ephemeralMessage?.message || msg.message)?.audioMessage;
    if (msgAudio) {
      try {
        await sock.sendPresenceUpdate('composing', jid);
        const bufferAudio = await downloadMediaMessage(msg, 'buffer', {});
        const resposta = await gerarRespostaIA(telefone, nomeCliente, "[Áudio]", bufferAudio, msgAudio.mimetype);
        await processarEnvioResposta(sock, jid, telefone, nomeCliente, "[Mensagem de áudio]", resposta);
      } catch (e) {
        console.error("[AUDIO] Erro ao processar áudio:", e.message);
      }
      return;
    }

    const conteudoMsg = msg.message?.ephemeralMessage?.message || msg.message?.viewOnceMessage?.message || msg.message;
    const texto = conteudoMsg?.conversation || conteudoMsg?.extendedTextMessage?.text;
    if (!texto) return;

    // Buffer de 6 segundos: agrupa mensagens picadas em 1 única chamada à IA
    if (!bufferMensagens[telefone]) {
      bufferMensagens[telefone] = { textos: [], timer: null };
    }
    bufferMensagens[telefone].textos.push(texto);

    if (bufferMensagens[telefone].timer) clearTimeout(bufferMensagens[telefone].timer);
    bufferMensagens[telefone].timer = setTimeout(async () => {
      const textoCompleto = bufferMensagens[telefone].textos.join('\n');
      delete bufferMensagens[telefone];

      try {
        await sock.sendPresenceUpdate('composing', jid);
        const resposta = await gerarRespostaIA(telefone, nomeCliente, textoCompleto);
        await processarEnvioResposta(sock, jid, telefone, nomeCliente, textoCompleto, resposta);
      } catch (err) {
        console.error("[IA] Erro ao gerar resposta:", err.message);
      }
    }, 6000);
  });
}

async function processarEnvioResposta(sock, jid, telefone, nomeCliente, perguntaOriginal, respostaIA) {
  const precisaTransbordo = respostaIA.includes("[TRANSBORDO]");
  const alertaPainel = respostaIA.includes("[ALERTA_PAINEL]");
  const querAvisoAbertura = respostaIA.includes("[AVISAR_ABERTURA]");
  const pedidoConfirmado = respostaIA.includes("[PEDIDO_CONFIRMADO]");

  if (querAvisoAbertura) {
    await refLoja.child(`fila_aviso_abertura/${telefone}`).set({
      jid,
      telefone,
      nome: nomeCliente || "Cliente",
      criadoEm: Date.now()
    });
  }

  const textoLimpo = respostaIA
    .replace(/\[TRANSBORDO\]/g, "")
    .replace(/\[ALERTA_PAINEL\]/g, "")
    .replace(/\[AVISAR_ABERTURA\]/g, "")
    .replace(/\[PEDIDO_CONFIRMADO\]/g, "")
    .trim();

  // Envio humanizado dividido por parágrafos com indicador "digitando..."
  const partes = textoLimpo.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  for (let i = 0; i < partes.length; i++) {
    await sock.sendPresenceUpdate('composing', jid);
    const espera = Math.min(2400, Math.max(850, partes[i].length * 24));
    await new Promise((r) => setTimeout(r, espera));
    await sock.sendMessage(jid, { text: partes[i] });
  }
  await sock.sendPresenceUpdate('paused', jid);

  // Registra log e alerta sonoro no painel quando necessário
  const isOcorrencia = precisaTransbordo || alertaPainel;
  await refLoja.child("logs").push({
    cliente: nomeCliente,
    telefone,
    pergunta: perguntaOriginal,
    resposta: textoLimpo,
    ocorrencia: isOcorrencia,
    alertaSonoro: isOcorrencia && (configLoja.atendimento?.alertaSonoroHumano !== false),
    hora: new Date().toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })
  });

  // Se pedido fechado no chat, cria comanda na aba Pedidos & Comandas
  if (pedidoConfirmado) {
    await refLoja.child("pedidos").push({
      cliente: nomeCliente,
      telefone,
      jid,
      resumo: textoLimpo,
      statusPagamento: textoLimpo.toLowerCase().includes("pix") ? "AGUARDANDO_PIX" : "NAO_PIX",
      hora: new Date().toLocaleString("pt-BR")
    });
  }

  // Atualiza métricas
  const enviouLink = configLoja.urlCardapioOnline && textoLimpo.includes(configLoja.urlCardapioOnline);
  await refLoja.child("metricas/atendimentos").set(admin.database.ServerValue.increment(1));
  if (enviouLink || pedidoConfirmado) {
    await refLoja.child("metricas/linksEnviados").set(admin.database.ServerValue.increment(1));
  }
  if (isOcorrencia) {
    await refLoja.child("metricas/ocorrencias").set(admin.database.ServerValue.increment(1));
  }

  // Pausa IA se houve transbordo para atendente humano no WhatsApp
  if (precisaTransbordo && configLoja.atendimento?.temAtendenteWhatsapp) {
    await pausarIA(telefone, nomeCliente);
  }
}

// =========================================================================
// 7. DISPARO AUTOMÁTICO QUANDO A LOJA ABRIR (FILA DE AVISO)
// =========================================================================
setInterval(async () => {
  try {
    if (!sockGlobal) return;
    const status = verificarStatusOperacao();
    if (!status.aberto) return;

    const snap = await refLoja.child("fila_aviso_abertura").once("value");
    if (!snap.exists()) return;

    const fila = snap.val() || {};
    const nomeIA = infoLoja.nomeIA || "Méllani";
    const apelidoIA = nomeIA.length > 4 ? nomeIA.slice(0, 4) : nomeIA;
    const nomeLoja = infoLoja.nome || LOJA_ID;

    for (const [tel, dados] of Object.entries(fila)) {
      const primeiroNome = (dados.nome && dados.nome !== "Cliente") ? ` ${dados.nome.split(" ")[0]}` : "";
      const msg1 = `Oi${primeiroNome}! Tudo bem? Aqui é a ${apelidoIA}, da ${nomeLoja} 😊`;
      const msg2 = configLoja.urlCardapioOnline
        ? `Passando pra te avisar que já abrimos por aqui! Se bater aquela fome, é só pedir pelo nosso cardápio: ${configLoja.urlCardapioOnline}`
        : `Passando pra te avisar que já abrimos por aqui! Se quiser fazer seu pedido, é só me chamar aqui.`;

      await sockGlobal.sendMessage(dados.jid, { text: msg1 });
      await new Promise((r) => setTimeout(r, 1500));
      await sockGlobal.sendMessage(dados.jid, { text: msg2 });
      await refLoja.child(`fila_aviso_abertura/${tel}`).remove();
      await new Promise((r) => setTimeout(r, 4000));
    }
  } catch (e) {
    console.log("[FILA ABERTURA] Erro:", e.message);
  }
}, 60000);

// =========================================================================
// INICIALIZAÇÃO GERAL
// =========================================================================
(async () => {
  console.log(`Iniciando Robô MOM • Unidade: ${LOJA_ID}...`);
  iniciarListeners();
  await sincronizarCardapioOnline();
  await conectarWhatsApp();
})();
