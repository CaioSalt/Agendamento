// ==========================================================
// Painel pelo WhatsApp
//
// O barbeiro (ou outro número autorizado) manda "painel" para o número do
// avisador e recebe um menu com números. Por baixo, faz o mesmo que a aba
// Folgas e o botão "Fechar loja" do painel do site:
//   - fechar o dia inteiro  -> config/loja.diasBloqueados
//   - fechar um horário     -> ocupados/{data_horario} com bloqueado: true
//   - pausar agendamentos   -> config/loja.disponivel = false
//
// Este arquivo não sabe nada de WhatsApp: recebe um texto e devolve o texto
// da resposta. Assim dá para testar tudo sem celular (veja o README).
// ==========================================================

import { readFileSync } from "node:fs";
import vm from "node:vm";

const TEMPO_DO_MENU_MS = 5 * 60 * 1000; // menu esquecido expira em 5 minutos

// ---------- Configuração do site (js/comum.js) ----------
// Lê o MESMO arquivo de configuração do site, para o menu seguir os mesmos
// dias, horários e regras (domingo fechado, sábado por ordem de chegada...).
export function carregarRegrasDoSite(caminho) {
  const codigo = readFileSync(caminho, "utf8");
  const contexto = vm.createContext({ Intl, Date, Number, String, Math, console });
  return vm.runInContext(
    `${codigo}
    ;({ CONFIG, agoraLocal, somarDias, diaDaSemana, formatarData, paraMinutos,
        horariosDoPeriodo, todosHorarios, ehOrdemDeChegada, idDoHorario })`,
    contexto
  );
}

// ---------- Números autorizados ----------
// No WhatsApp, alguns números brasileiros aparecem sem o 9º dígito.
// Para comparar com segurança, guardamos as duas versões.
export function variantesDoNumero(digitos) {
  const d = String(digitos || "").replace(/\D/g, "");
  const lista = new Set([d]);
  if (d.startsWith("55") && d.length === 13 && d[4] === "9") lista.add(d.slice(0, 4) + d.slice(5));
  if (d.startsWith("55") && d.length === 12) lista.add(d.slice(0, 4) + "9" + d.slice(4));
  return [...lista].filter(Boolean);
}

// "5528999999999:12@s.whatsapp.net" -> "5528999999999"
export function usuarioDoJid(jid) {
  return String(jid || "").split("@")[0].split(":")[0];
}

// Remove acentos e espaços: "Painél " -> "painel"
function normalizar(texto) {
  return String(texto || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

// "1, 3 e 5" -> [1, 3, 5]
function lerNumeros(texto) {
  return [...new Set((String(texto).match(/\d+/g) || []).map(Number))];
}

// ---------- O painel ----------

export function criarPainel({ db, regras, agora = () => regras.agoraLocal(), log = () => {} }) {
  const { CONFIG } = regras;
  const sessoes = new Map(); // quem -> { etapa, expira, ... }
  const lojaRef = db.collection("config").doc("loja");

  // ----- datas -----

  // Hoje e o próximo dia em que a barbearia abre (pula domingo).
  function diasDoMenu() {
    const hoje = agora().data;
    let proximo = regras.somarDias(hoje, 1);
    for (let i = 0; i < 7 && CONFIG.diasFechados.includes(regras.diaDaSemana(proximo)); i++) {
      proximo = regras.somarDias(proximo, 1);
    }
    return [hoje, proximo];
  }

  // "Hoje (sex 26/12)", "Amanhã (sáb 27/12)", "Segunda (29/12)"
  function rotuloDia(dia) {
    const hoje = agora().data;
    const semana = regras.formatarData(dia, { weekday: "long" }).split("-")[0];
    const ddmm = regras.formatarData(dia, { day: "2-digit", month: "2-digit" });
    if (dia === hoje) return `Hoje (${semana.slice(0, 3)} ${ddmm})`;
    if (dia === regras.somarDias(hoje, 1)) return `Amanhã (${semana.slice(0, 3)} ${ddmm})`;
    return `${semana.charAt(0).toUpperCase()}${semana.slice(1)} (${ddmm})`;
  }

  // ----- leituras -----

  async function lerLoja() {
    const doc = await lojaRef.get();
    const dados = doc.exists ? doc.data() : {};
    return {
      aberta: dados.disponivel !== false,
      diasBloqueados: Array.isArray(dados.diasBloqueados) ? dados.diasBloqueados : [],
    };
  }

  async function agendamentosDoDia(dia) {
    const snap = await db.collection("agendamentos").where("data", "==", dia).get();
    return snap.docs.map((d) => d.data()).sort((a, b) => a.horario.localeCompare(b.horario));
  }

  async function ocupadosDoDia(dia) {
    const snap = await db.collection("ocupados").where("data", "==", dia).get();
    return snap.docs.map((d) => d.data());
  }

  // ----- textos -----

  async function textoMenu() {
    const [hoje, proximo] = diasDoMenu();
    const loja = await lerLoja();
    return [
      "💈 *Painel da Barbearia*",
      "Responda com o número da opção:",
      "",
      `*1* - Ver agendamentos: ${rotuloDia(hoje)}`,
      `*2* - Ver agendamentos: ${rotuloDia(proximo)}`,
      `*3* - Fechar o dia: ${rotuloDia(hoje)}`,
      `*4* - Fechar o dia: ${rotuloDia(proximo)}`,
      "*5* - Fechar um ou mais horários",
      "*6* - Reabrir dia ou horário",
      loja.aberta ? "*7* - Pausar TODOS os agendamentos" : "*7* - Retomar os agendamentos (estão pausados)",
      "*0* - Sair",
    ].join("\n");
  }

  const RODAPE = "\n\nMande *painel* para ver as opções de novo.";

  // ----- sessão -----

  function iniciar(quem, dados) {
    sessoes.set(quem, { ...dados, expira: Date.now() + TEMPO_DO_MENU_MS });
  }

  function encerrar(quem) {
    sessoes.delete(quem);
  }

  // ----- ação: ver agendamentos -----

  async function verDia(dia) {
    const [lista, ocupados, loja] = await Promise.all([agendamentosDoDia(dia), ocupadosDoDia(dia), lerLoja()]);
    const linhas = [`📅 *${rotuloDia(dia)}*`];

    if (CONFIG.diasFechados.includes(regras.diaDaSemana(dia))) linhas.push("A barbearia não abre neste dia da semana.");
    if (loja.diasBloqueados.includes(dia)) linhas.push("🚫 Dia FECHADO (folga).");
    if (regras.ehOrdemDeChegada(dia)) linhas.push("Dia de atendimento por ordem de chegada.");

    if (lista.length === 0) {
      linhas.push("", "Nenhum cliente agendado.");
    } else {
      linhas.push("");
      lista.forEach((a) => linhas.push(`${a.horario} — ${a.nome} (${a.servico})`));
      linhas.push("", `Total: ${lista.length} ${lista.length === 1 ? "cliente" : "clientes"}`);
    }

    const bloqueados = ocupados.filter((o) => o.bloqueado === true).map((o) => o.horario).sort();
    if (bloqueados.length) linhas.push(`Horários fechados: ${bloqueados.join(", ")}`);
    if (!loja.aberta) linhas.push("", "⏸️ Atenção: os agendamentos pelo site estão PAUSADOS.");
    return linhas.join("\n") + RODAPE;
  }

  // ----- ação: fechar o dia inteiro -----

  async function pedirFecharDia(quem, dia) {
    if (CONFIG.diasFechados.includes(regras.diaDaSemana(dia))) {
      encerrar(quem);
      return `${rotuloDia(dia)}: a barbearia já não abre neste dia.` + RODAPE;
    }
    const loja = await lerLoja();
    if (loja.diasBloqueados.includes(dia)) {
      encerrar(quem);
      return `${rotuloDia(dia)} já está fechado. Para abrir de novo, use a opção *6*.` + RODAPE;
    }
    const clientes = await agendamentosDoDia(dia);
    if (clientes.length > 0) {
      iniciar(quem, { etapa: "confirmar_dia", dia });
      return [
        `⚠️ ${rotuloDia(dia)} já tem ${clientes.length} ${clientes.length === 1 ? "cliente agendado" : "clientes agendados"}:`,
        ...clientes.map((a) => `${a.horario} — ${a.nome}`),
        "",
        "Eles *não* são cancelados nem avisados automaticamente: avise cada um.",
        "",
        "*1* - Fechar o dia mesmo assim",
        "*0* - Cancelar",
      ].join("\n");
    }
    return fecharDia(quem, dia);
  }

  async function fecharDia(quem, dia) {
    const hoje = agora().data;
    await db.runTransaction(async (t) => {
      const doc = await t.get(lojaRef);
      const atuais = (doc.exists && doc.data().diasBloqueados) || [];
      const lista = [...new Set([...atuais.filter((d) => d >= hoje), dia])].sort();
      t.set(lojaRef, { diasBloqueados: lista }, { merge: true });
    });
    encerrar(quem);
    log(`Painel WhatsApp: dia ${dia} fechado por ...${quem.slice(-4)}`);
    return `✅ ${rotuloDia(dia)} fechado. Os clientes não conseguem mais agendar neste dia.` + RODAPE;
  }

  // ----- ação: fechar horários -----

  function pedirDiaDoHorario(quem) {
    const [hoje, proximo] = diasDoMenu();
    iniciar(quem, { etapa: "horario_dia", opcoes: [hoje, proximo] });
    return ["Fechar horário de qual dia?", "", `*1* - ${rotuloDia(hoje)}`, `*2* - ${rotuloDia(proximo)}`, "*0* - Cancelar"].join("\n");
  }

  async function listarHorariosLivres(quem, dia) {
    if (CONFIG.diasFechados.includes(regras.diaDaSemana(dia))) {
      encerrar(quem);
      return `${rotuloDia(dia)}: a barbearia já não abre neste dia.` + RODAPE;
    }
    if (regras.ehOrdemDeChegada(dia)) {
      encerrar(quem);
      return `${rotuloDia(dia)} é por ordem de chegada, então não tem horários para fechar. Se não for abrir, use a opção de fechar o dia.` + RODAPE;
    }
    const loja = await lerLoja();
    if (loja.diasBloqueados.includes(dia)) {
      encerrar(quem);
      return `${rotuloDia(dia)} já está fechado inteiro.` + RODAPE;
    }

    const { data: hoje, minutos } = agora();
    const ocupados = new Set((await ocupadosDoDia(dia)).map((o) => o.horario));
    const livres = regras
      .todosHorarios()
      .filter((h) => !ocupados.has(h) && !(dia === hoje && regras.paraMinutos(h) <= minutos));

    if (livres.length === 0) {
      encerrar(quem);
      return `${rotuloDia(dia)} não tem nenhum horário livre para fechar.` + RODAPE;
    }

    iniciar(quem, { etapa: "horario_escolher", dia, livres });
    return [
      `Horários livres — ${rotuloDia(dia)}:`,
      "",
      ...livres.map((h, i) => `*${i + 1}* - ${h}`),
      "",
      "Mande o número do horário para fechar.",
      "Pode mandar vários de uma vez: *1, 2, 3*",
      "*0* - Cancelar",
    ].join("\n");
  }

  async function fecharHorarios(quem, dia, horarios) {
    const fechados = [];
    const falharam = [];
    for (const horario of horarios) {
      try {
        // create() falha se o documento já existir (alguém agendou agora mesmo).
        await db.collection("ocupados").doc(regras.idDoHorario(dia, horario)).create({ data: dia, horario, bloqueado: true });
        fechados.push(horario);
      } catch {
        falharam.push(horario);
      }
    }
    encerrar(quem);
    if (fechados.length) log(`Painel WhatsApp: ${dia} ${fechados.join(",")} fechado(s) por ...${quem.slice(-4)}`);
    const linhas = [];
    if (fechados.length) linhas.push(`✅ Fechado(s) — ${rotuloDia(dia)}: ${fechados.join(", ")}`);
    if (falharam.length) linhas.push(`⚠️ Não deu para fechar ${falharam.join(", ")}: um cliente acabou de agendar.`);
    return linhas.join("\n") + RODAPE;
  }

  // ----- ação: reabrir -----

  async function listarFechados(quem) {
    const hoje = agora().data;
    const loja = await lerLoja();
    const snap = await db.collection("ocupados").where("bloqueado", "==", true).get();

    const itens = [
      ...loja.diasBloqueados.filter((d) => d >= hoje).map((data) => ({ tipo: "dia", data })),
      ...snap.docs
        .map((d) => d.data())
        .filter((o) => o.data >= hoje && !loja.diasBloqueados.includes(o.data))
        .map((o) => ({ tipo: "horario", data: o.data, horario: o.horario })),
    ].sort((a, b) => (a.data + (a.horario || "")).localeCompare(b.data + (b.horario || "")));

    if (itens.length === 0) {
      encerrar(quem);
      return "Não tem nenhum dia ou horário fechado. 👍" + RODAPE;
    }

    iniciar(quem, { etapa: "reabrir_escolher", itens });
    return [
      "O que você quer reabrir?",
      "",
      ...itens.map((it, i) => `*${i + 1}* - ${rotuloDia(it.data)}: ${it.tipo === "dia" ? "dia inteiro" : it.horario}`),
      "",
      "Pode mandar vários de uma vez: *1, 2*",
      "*0* - Cancelar",
    ].join("\n");
  }

  async function reabrir(quem, itens) {
    const reabertos = [];
    for (const it of itens) {
      if (it.tipo === "dia") {
        await db.runTransaction(async (t) => {
          const doc = await t.get(lojaRef);
          const atuais = (doc.exists && doc.data().diasBloqueados) || [];
          t.set(lojaRef, { diasBloqueados: atuais.filter((d) => d !== it.data) }, { merge: true });
        });
        reabertos.push(`${rotuloDia(it.data)} (dia inteiro)`);
      } else {
        // Só apaga se ainda for um BLOQUEIO, nunca um horário de cliente.
        const ref = db.collection("ocupados").doc(regras.idDoHorario(it.data, it.horario));
        const apagou = await db.runTransaction(async (t) => {
          const doc = await t.get(ref);
          if (!doc.exists || doc.data().bloqueado !== true) return false;
          t.delete(ref);
          return true;
        });
        if (apagou) reabertos.push(`${rotuloDia(it.data)} às ${it.horario}`);
      }
    }
    encerrar(quem);
    if (reabertos.length) log(`Painel WhatsApp: reaberto(s) ${reabertos.join("; ")} por ...${quem.slice(-4)}`);
    return (reabertos.length ? `✅ Reaberto:\n${reabertos.join("\n")}` : "Nada foi alterado.") + RODAPE;
  }

  // ----- ação: pausar / retomar -----

  async function pedirPausa(quem) {
    const loja = await lerLoja();
    iniciar(quem, { etapa: "confirmar_pausa", pausar: loja.aberta });
    return loja.aberta
      ? [
          "⏸️ Isso *pausa TODOS os agendamentos* pelo site até você retomar.",
          "Quem já agendou continua agendado.",
          "",
          "*1* - Pausar agora",
          "*0* - Cancelar",
        ].join("\n")
      : ["Os agendamentos estão pausados.", "", "*1* - Retomar os agendamentos", "*0* - Cancelar"].join("\n");
  }

  async function aplicarPausa(quem, pausar) {
    await lojaRef.set({ disponivel: !pausar }, { merge: true });
    encerrar(quem);
    log(`Painel WhatsApp: agendamentos ${pausar ? "PAUSADOS" : "retomados"} por ...${quem.slice(-4)}`);
    return (pausar
      ? "⏸️ Agendamentos PAUSADOS. O site mostra que não está aceitando agendamentos."
      : "▶️ Agendamentos retomados. O site voltou a aceitar agendamentos.") + RODAPE;
  }

  // ----- entrada principal -----

  // quem: identificação de quem mandou (já conferida como autorizada).
  // Devolve o texto da resposta, ou null quando não precisa responder.
  async function responder(quem, textoRecebido) {
    const texto = normalizar(textoRecebido);
    if (!texto) return null;

    if (["painel", "menu", "opcoes", "ajuda"].includes(texto)) {
      iniciar(quem, { etapa: "menu" });
      return textoMenu();
    }

    const sessao = sessoes.get(quem);
    if (!sessao || sessao.expira < Date.now()) {
      sessoes.delete(quem);
      return "Mande *painel* para ver as opções. 💈";
    }

    if (texto === "0" || texto === "sair" || texto === "cancelar") {
      encerrar(quem);
      return "Ok, painel fechado. Mande *painel* quando precisar. 👍";
    }

    const numeros = lerNumeros(texto);
    const escolha = numeros[0];
    sessao.expira = Date.now() + TEMPO_DO_MENU_MS;

    switch (sessao.etapa) {
      case "menu": {
        const [hoje, proximo] = diasDoMenu();
        if (escolha === 1) { encerrar(quem); return verDia(hoje); }
        if (escolha === 2) { encerrar(quem); return verDia(proximo); }
        if (escolha === 3) return pedirFecharDia(quem, hoje);
        if (escolha === 4) return pedirFecharDia(quem, proximo);
        if (escolha === 5) return pedirDiaDoHorario(quem);
        if (escolha === 6) return listarFechados(quem);
        if (escolha === 7) return pedirPausa(quem);
        return "Não entendi. 🤔\n\n" + (await textoMenu());
      }

      case "confirmar_dia":
        if (escolha === 1) return fecharDia(quem, sessao.dia);
        return "Responda *1* para fechar o dia ou *0* para cancelar.";

      case "horario_dia":
        if (escolha === 1 || escolha === 2) return listarHorariosLivres(quem, sessao.opcoes[escolha - 1]);
        return "Responda *1* ou *2* (ou *0* para cancelar).";

      case "horario_escolher": {
        const validos = numeros.filter((n) => n >= 1 && n <= sessao.livres.length);
        if (validos.length === 0) return `Mande o número de um horário da lista (de 1 a ${sessao.livres.length}) ou *0* para cancelar.`;
        return fecharHorarios(quem, sessao.dia, validos.map((n) => sessao.livres[n - 1]));
      }

      case "reabrir_escolher": {
        const validos = numeros.filter((n) => n >= 1 && n <= sessao.itens.length);
        if (validos.length === 0) return `Mande o número de um item da lista (de 1 a ${sessao.itens.length}) ou *0* para cancelar.`;
        return reabrir(quem, validos.map((n) => sessao.itens[n - 1]));
      }

      case "confirmar_pausa":
        if (escolha === 1) return aplicarPausa(quem, sessao.pausar);
        return "Responda *1* para confirmar ou *0* para cancelar.";

      default:
        encerrar(quem);
        return "Mande *painel* para ver as opções. 💈";
    }
  }

  return { responder };
}
