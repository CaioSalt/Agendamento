// ==========================================================
// Avisador de agendamentos — Barbearia Daniel Camilette
//
// Fica de olho no Firestore e, quando entra um agendamento novo,
// manda uma mensagem no WhatsApp do barbeiro.
//
// Roda na VPS como serviço (veja avisador.service e o README).
// Configuração por variáveis de ambiente (arquivo config.env):
//   NUMERO_BARBEIRO   número que RECEBE os avisos  (ex.: 5528999999999)
//   NUMERO_AVISADOR   número do chip que ENVIA     (ex.: 5528999103900)
//   PASTA_SESSAO      onde guardar o login do WhatsApp
//   GOOGLE_APPLICATION_CREDENTIALS  caminho da chave do Firebase (JSON)
//   HEALTHCHECK_URL   (opcional) link de ping do Healthchecks.io: se os sinais
//                     pararem, o Caio recebe um e-mail avisando que algo deu errado
//   NUMEROS_AUTORIZADOS (opcional) números que podem usar o painel pelo WhatsApp,
//                     separados por vírgula. Sem ela, só o NUMERO_BARBEIRO.
// ==========================================================

import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from "baileys";
import { applicationDefault, initializeApp } from "firebase-admin/app";
import { FieldValue, getFirestore, Timestamp } from "firebase-admin/firestore";
import { readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { montarMensagem } from "./mensagem.js";
import { carregarRegrasDoSite, criarPainel, usuarioDoJid, variantesDoNumero } from "./painel.js";

const NUMERO_BARBEIRO = apenasDigitos(process.env.NUMERO_BARBEIRO);
const NUMERO_AVISADOR = apenasDigitos(process.env.NUMERO_AVISADOR);
const PASTA_SESSAO = process.env.PASTA_SESSAO || "./sessao";
const HEALTHCHECK_URL = (process.env.HEALTHCHECK_URL || "").trim();
const NUMEROS_AUTORIZADOS = (process.env.NUMEROS_AUTORIZADOS || process.env.NUMERO_BARBEIRO || "")
  .split(",")
  .map(apenasDigitos)
  .filter((n) => n.length >= 12);

// Agendamentos criados até 12 horas antes de o avisador ligar também são avisados
// (cobre o caso de a VPS ter ficado fora do ar), mas sem mandar o histórico inteiro.
const JANELA_MS = 12 * 60 * 60 * 1000;

function apenasDigitos(texto) {
  return (texto || "").replace(/\D/g, "");
}

function log(...args) {
  console.log(new Date().toLocaleString("pt-BR", { timeZone: "America/Sao_Paulo" }), "|", ...args);
}

if (NUMERO_BARBEIRO.length < 12 || NUMERO_AVISADOR.length < 12) {
  log("ERRO: configure NUMERO_BARBEIRO e NUMERO_AVISADOR com 55 + DDD + número (ex.: 5528999103900).");
  process.exit(1);
}

// ---------- Sinal de vida (Healthchecks.io) ----------
// A cada 5 minutos, se o WhatsApp estiver conectado, avisa o Healthchecks.io
// que está tudo bem. Se os sinais pararem (WhatsApp desconectou, avisador
// travou, VPS caiu...), o Healthchecks.io manda um e-mail.
// Em problemas graves, mandamos também um sinal de "falha" na hora.

const INTERVALO_SINAL_MS = 5 * 60 * 1000;
let sinalFalhando = false; // para não encher o log se a internet cair

async function sinalDeVida(tipo = "", mensagem = "") {
  if (!HEALTHCHECK_URL) return;
  const url = HEALTHCHECK_URL.replace(/\/+$/, "") + tipo; // tipo: "" (ok) ou "/fail"
  try {
    const resposta = await fetch(url, {
      method: "POST",
      body: mensagem,
      signal: AbortSignal.timeout(10_000),
    });
    if (!resposta.ok) throw new Error(`HTTP ${resposta.status}`);
    if (sinalFalhando) log("Sinal de vida voltou a funcionar.");
    sinalFalhando = false;
  } catch (erro) {
    if (!sinalFalhando) log("Aviso: não consegui mandar o sinal de vida:", erro.message);
    sinalFalhando = true;
  }
}

if (HEALTHCHECK_URL && !HEALTHCHECK_URL.startsWith("https://")) {
  log("ERRO: HEALTHCHECK_URL precisa começar com https://");
  process.exit(1);
}

// ---------- Firebase ----------

initializeApp({ credential: applicationDefault() });
const db = getFirestore();

// Painel pelo WhatsApp: usa a mesma configuração do site (js/comum.js).
const regras = carregarRegrasDoSite(new URL("../js/comum.js", import.meta.url));
const painel = criarPainel({ db, regras, log });

// Todas as formas como os números autorizados podem aparecer no WhatsApp.
const autorizados = new Set(NUMEROS_AUTORIZADOS.flatMap(variantesDoNumero));

const pendentes = new Map(); // id do agendamento -> dados
let processando = false;

function ouvirAgendamentos() {
  const desde = Timestamp.fromMillis(Date.now() - JANELA_MS);
  db.collection("agendamentos")
    .where("criadoEm", ">=", desde)
    .onSnapshot(
      (snap) => {
        snap.docChanges().forEach((mudanca) => {
          const id = mudanca.doc.id;
          const dados = mudanca.doc.data();
          if (mudanca.type === "removed" || dados.avisado) pendentes.delete(id);
          else pendentes.set(id, dados);
        });
        processarPendentes();
      },
      (erro) => {
        log("ERRO no Firestore:", erro.message);
        process.exit(1); // o systemd reinicia o avisador
      }
    );
  log("Ouvindo novos agendamentos no Firebase.");
}

// ---------- WhatsApp ----------

let sock = null;
let conectado = false;
let jidBarbeiro = null;
let acabouDeParear = false;

async function conectarWhatsApp() {
  const { state, saveCreds } = await useMultiFileAuthState(PASTA_SESSAO);
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    auth: state,
    logger: pino({ level: "error" }),
    // A conexão por código só funciona com um navegador "real" (aparece como Chrome no Mac).
    browser: Browsers.macOS("Chrome"),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", saveCreds);
  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return; // só mensagens novas (não o histórico)
    messages.forEach((msg) => receberMensagem(msg).catch((erro) => log("ERRO no painel do WhatsApp:", erro.message)));
  });

  let codigoPedido = false;
  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    // Primeira vez: em vez de QR Code, gera um código para digitar no celular.
    if (qr && !state.creds.registered && !codigoPedido) {
      codigoPedido = true;
      try {
        const codigo = await sock.requestPairingCode(NUMERO_AVISADOR);
        log("============================================================");
        log(`CÓDIGO PARA CONECTAR: ${codigo.slice(0, 4)}-${codigo.slice(4)}`);
        log("No celular do chip: WhatsApp > Aparelhos conectados >");
        log("Conectar aparelho > Conectar com número de telefone");
        log("============================================================");
        acabouDeParear = true;
      } catch (erro) {
        log("ERRO ao gerar o código de conexão:", erro.message);
      }
    }

    if (connection === "open") {
      conectado = true;
      log("WhatsApp conectado!");
      await descobrirBarbeiro();
      if (jidBarbeiro) sinalDeVida();
      if (acabouDeParear && jidBarbeiro) {
        acabouDeParear = false;
        await enviar("✅ Avisador da Barbearia conectado!\nA partir de agora os novos agendamentos chegam aqui. 💈");
      }
      processarPendentes();
    }

    if (connection === "close") {
      conectado = false;
      const codigo = lastDisconnect?.error?.output?.statusCode;
      if (codigo === DisconnectReason.loggedOut) {
        // O aparelho foi desconectado pelo celular: apaga a sessão e espera.
        log("O WhatsApp foi DESCONECTADO pelo celular.");
        log("Para conectar de novo, rode:  systemctl restart avisador");
        sinalDeVida("/fail", "O WhatsApp do chip foi DESCONECTADO. Os avisos pararam. Use a ação 'reconectar WhatsApp'.");
        await limparSessao();
        return;
      }
      log(`Conexão caiu (código ${codigo ?? "?"}). Reconectando em 5 segundos…`);
      setTimeout(() => conectarWhatsApp().catch(falhaGrave), 5000);
    }
  });
}

// ---------- Painel pelo WhatsApp ----------

// Descobre o número de quem mandou e confere se está autorizado.
// O WhatsApp às vezes identifica a pessoa por um código ("@lid") em vez do
// número; nesse caso perguntamos à biblioteca qual é o número.
async function quemMandou(chave) {
  const candidatos = [chave.remoteJid, chave.remoteJidAlt].filter(Boolean);
  if (chave.remoteJid?.endsWith("@lid") && !chave.remoteJidAlt) {
    try {
      const numero = await sock.signalRepository?.lidMapping?.getPNForLID(chave.remoteJid);
      if (numero) candidatos.push(numero);
    } catch {
      // sem o número, trata como não autorizado
    }
  }
  for (const jid of candidatos) {
    const usuario = usuarioDoJid(jid);
    if (autorizados.has(usuario)) return variantesDoNumero(usuario).sort()[0]; // mesma chave para as duas formas do número
  }
  return null;
}

async function receberMensagem(msg) {
  const jid = msg.key?.remoteJid;
  if (!msg.message || msg.key.fromMe || !jid) return;
  if (jid.endsWith("@g.us") || jid.endsWith("@broadcast") || jid.endsWith("@newsletter")) return; // grupos, status, canais

  const texto = msg.message.conversation || msg.message.extendedTextMessage?.text || "";
  if (!texto.trim()) return;

  const quem = await quemMandou(msg.key);
  if (!quem) {
    // Número não autorizado: não responde nada (só anota no log, com os 4 últimos dígitos).
    log(`Mensagem ignorada: número não autorizado (...${usuarioDoJid(msg.key.remoteJidAlt || jid).slice(-4)}).`);
    return;
  }

  let resposta;
  try {
    resposta = await painel.responder(quem, texto);
  } catch (erro) {
    log("ERRO no painel do WhatsApp:", erro.message);
    resposta = "Deu um erro aqui. 😕 Tente de novo em instantes.";
  }
  if (!resposta) return;
  await new Promise((r) => setTimeout(r, 800)); // pausa curta, como uma pessoa respondendo
  await sock.sendMessage(jid, { text: resposta });
}

// Apaga o login salvo (o conteúdo da pasta, não a pasta em si: o serviço
// só tem permissão de escrever DENTRO dela).
async function limparSessao() {
  try {
    const arquivos = await readdir(PASTA_SESSAO);
    await Promise.all(arquivos.map((a) => rm(join(PASTA_SESSAO, a), { recursive: true, force: true })));
  } catch (erro) {
    log("ERRO ao limpar a sessão:", erro.message);
  }
}

// O WhatsApp de alguns números brasileiros não usa o 9º dígito,
// então perguntamos ao próprio WhatsApp qual é o endereço certo.
async function descobrirBarbeiro() {
  if (jidBarbeiro) return;
  try {
    const [resultado] = await sock.onWhatsApp(NUMERO_BARBEIRO);
    if (resultado?.exists) {
      jidBarbeiro = resultado.jid;
      log("Avisos serão enviados para:", NUMERO_BARBEIRO);
    } else {
      log(`ERRO: o número ${NUMERO_BARBEIRO} não tem WhatsApp. Confira o NUMERO_BARBEIRO no config.env.`);
      sinalDeVida("/fail", "O número do barbeiro configurado não tem WhatsApp. Confira o NUMERO_BARBEIRO no config.env.");
    }
  } catch (erro) {
    log("ERRO ao procurar o número do barbeiro:", erro.message);
  }
}

async function enviar(texto) {
  await sock.sendMessage(jidBarbeiro, { text: texto });
}

// ---------- Envio dos avisos ----------

async function processarPendentes() {
  if (processando || !conectado || !jidBarbeiro || pendentes.size === 0) return;
  processando = true;
  try {
    for (const [id, dados] of pendentes) {
      try {
        await enviar(montarMensagem(dados));
        await db.collection("agendamentos").doc(id).update({
          avisado: true,
          avisadoEm: FieldValue.serverTimestamp(),
        });
        pendentes.delete(id);
        log(`Aviso enviado: ${dados.data} ${dados.horario} — ${dados.nome}`);
        await new Promise((r) => setTimeout(r, 1500)); // sem pressa, para não parecer robô
      } catch (erro) {
        log(`ERRO ao avisar ${id} (tento de novo em 1 minuto):`, erro.message);
        break;
      }
    }
  } finally {
    processando = false;
  }
}

function falhaGrave(erro) {
  log("ERRO grave:", erro?.stack || erro);
  process.exit(1); // o systemd reinicia o avisador
}

// Qualquer erro inesperado: registra no log e sai (o systemd reinicia).
process.on("unhandledRejection", falhaGrave);

// Se algo falhou, tenta de novo a cada minuto.
setInterval(processarPendentes, 60 * 1000);

// Sinal de vida: só quando dá para avisar o barbeiro de verdade.
setInterval(() => {
  if (conectado && jidBarbeiro) sinalDeVida();
}, INTERVALO_SINAL_MS);

log("Iniciando o avisador…");
log(HEALTHCHECK_URL ? "Sinal de vida ligado (Healthchecks.io)." : "Sinal de vida desligado (sem HEALTHCHECK_URL).");
log(`Painel pelo WhatsApp: ${NUMEROS_AUTORIZADOS.length} número(s) autorizado(s).`);
ouvirAgendamentos();
conectarWhatsApp().catch(falhaGrave);
