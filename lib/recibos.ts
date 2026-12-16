// Grupo "Compass Recibos" no WhatsApp → baixa de contas a receber no Bling.
//
// Como usar no grupo: mandar o comprovante (foto ou PDF) com a legenda
//   282            → pedido 282 (valor lido do comprovante, ou a parcela em aberto)
//   282 1875,00    → pedido 282, valor informado
//   282 entrada    → pedido 282, primeira parcela em aberto
// Também vale só texto, sem comprovante: "282 1875,00 pix".
//
// Contas a pagar (pagamento feito pela Compass): legenda começando com "pago"
//   pago internet 49,90   → acha a conta a pagar de 49,90 da Tchêturbo e dá baixa
//   pago táxi 32,00       → não há conta cadastrada: lança a despesa já paga
// Com ANTHROPIC_API_KEY o comprovante é lido (valor, favorecido, data).
//
// Regras de segurança:
// - só dá baixa quando o valor bate com uma parcela em aberto do pedido;
// - qualquer dúvida vira pergunta no grupo e nada é baixado;
// - cada mensagem é processada uma única vez.

import { registrarUsoClaude } from "@/lib/claude-gasto";
import {
  baixarConta,
  baixarContaPagar,
  contasDoPedido,
  contasReceberAbertas,
  contasPagarAbertas,
  contatoFornecedor,
  detalheContaPagar,
  lancarDespesaPaga,
  nomeContato,
  type ContaPagar,
  type ContaReceber,
} from "@/lib/bling-api";
import { acharCompras, marcarPagas, pedidosNoTexto, todasCompras, type Compra } from "@/lib/compras";
import { redis } from "@/lib/redis";
import { baixarMidia, enviarTexto } from "@/lib/uazapi";

export interface Legenda {
  pedido: string | null;
  valor: number | null;
  entrada: boolean;
}

const brl = (v: number) => v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dataBR = (iso: string) => iso.split("-").reverse().join("/");

/** Lê "282", "PED 282", "pedido 282 1.875,00", "282 R$ 1875" etc. */
export function lerLegenda(texto: string): Legenda {
  const t = (texto || "").replace(/\s+/g, " ").trim();
  const entrada = /\bentrada\b/i.test(t);
  // valor: tem vírgula decimal ou vem depois de R$
  const mValor = /R\$\s*([\d.]+(?:,\d{1,2})?)|(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})/i.exec(t);
  let valor: number | null = null;
  let semValor = t;
  if (mValor) {
    const bruto = mValor[1] || mValor[2];
    valor = Number(bruto.replace(/\./g, "").replace(",", "."));
    if (!isFinite(valor) || valor <= 0) valor = null;
    semValor = t.replace(mValor[0], " ");
  }
  // números soltos (ignora datas como 13/10 e horas 10:30)
  const nums = [...semValor.matchAll(/(?<![\/\d:.,])(\d{2,6})(?![\/\d:.,])/g)].map((x) => x[1]);
  const aposPed = /ped(?:ido)?\.?\s*(?:n[º°o]\.?\s*)?(\d{2,6})/i.exec(semValor);
  const pedido = aposPed ? aposPed[1] : nums[0] || null;
  if (valor == null && pedido) {
    const outro = nums.find((n) => n !== pedido);
    if (outro) valor = Number(outro);
  }
  return { pedido, valor, entrada };
}

interface LidoComprovante {
  valor?: number;
  data?: string;
  pagador?: string;
  pagadorDoc?: string;
  favorecido?: string;
  favorecidoDoc?: string;
  banco?: string;
  descricao?: string;
  mensagem?: string;
  valorDocumento?: number; // valor original do boleto/documento (sem juros/multa)
  acrescimos?: number; // juros + multa + encargos pagos
  // classificação do arquivo: comprovante de pagamento ou documento para guardar
  tipoDoc?: "comprovante" | "nfe" | "cte" | "fatura" | "boleto" | "outro";
  doc?: DocLido;
}

export interface DocLido {
  numero?: string;
  serie?: string;
  emitente?: string;
  emitenteDoc?: string;
  destinatario?: string;
  destinatarioDoc?: string;
  valorTotal?: number;
  emissao?: string;
  vencimento?: string;
  chave?: string;
  nfs?: string[]; // NFs citadas (CT-e e faturas de frete)
  ctes?: string[];
  itens?: string; // resumo curto dos produtos
}

const CNPJ_COMPASS = "26123176000124";

const numJ = (v: unknown): number | undefined => {
  if (v == null || v === "") return undefined;
  const n = typeof v === "number" ? v : Number(String(v).replace(/[^\d,.-]/g, "").replace(/\.(?=\d{3}(\D|$))/g, "").replace(",", "."));
  return isFinite(n) && n > 0 ? n : undefined;
};

/** Lê valor, data, pagador e banco do comprovante com o Claude (opcional: só se ANTHROPIC_API_KEY existir). */
export async function lerComprovante(fileURL: string, mimetype: string): Promise<LidoComprovante | null> {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key || !fileURL) return null;
  let arq = await fetch(fileURL, { cache: "no-store" });
  if (!arq.ok) { await new Promise((r) => setTimeout(r, 1500)); arq = await fetch(fileURL, { cache: "no-store" }); }
  if (!arq.ok) return null;
  const buf = Buffer.from(await arq.arrayBuffer());
  const b64 = buf.toString("base64");
  // 16/12: o tipo vem do próprio arquivo (o WhatsApp às vezes manda mimetype vazio ou errado)
  const cab = buf.subarray(0, 12);
  const ePdf = cab.toString("latin1").startsWith("%PDF") || (/pdf/i.test(mimetype) && !/^\x89PNG|^\xff\xd8/.test(cab.toString("latin1")));
  const mediaImg = cab[0] === 0x89 && cab[1] === 0x50 ? "image/png" : cab.toString("latin1", 8, 12) === "WEBP" ? "image/webp" : cab[0] === 0x47 && cab[1] === 0x49 ? "image/gif" : "image/jpeg";
  const bloco = ePdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: b64 } }
    : { type: "image", source: { type: "base64", media_type: mediaImg, data: b64 } };
  const chamar = () => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: process.env.ANTHROPIC_MODEL || "claude-haiku-4-5-20251001",
      max_tokens: 900,
      messages: [
        {
          role: "user",
          content: [
            bloco,
            {
              type: "text",
              text:
                'Primeiro classifique o arquivo em "tipoDoc": "comprovante" (comprovante de pagamento já feito: PIX, TED, boleto pago, cartão), "nfe" (DANFE / nota fiscal de produto), "cte" (DACTE / conhecimento de transporte), "fatura" (fatura de transportadora ou de serviço, a pagar), "boleto" (boleto ainda a pagar, sem autenticação de pagamento) ou "outro". Se NÃO for comprovante, preencha "doc": {"numero": "número da NF/CT-e/fatura/boleto", "serie": "série", "emitente": "quem emitiu/beneficiário", "emitenteDoc": "CNPJ/CPF do emitente", "destinatario": "destinatário/pagador", "destinatarioDoc": "CNPJ/CPF do destinatário", "valorTotal": número em reais, "emissao": "AAAA-MM-DD", "vencimento": "AAAA-MM-DD se houver", "chave": "chave de acesso de 44 dígitos se houver", "nfs": ["números das NFs citadas (no CT-e e nas faturas de frete)"], "ctes": ["números dos CT-e citados"], "itens": "resumo curto dos produtos/serviços"} e deixe os demais campos null. Se for comprovante, siga: este é um comprovante de pagamento brasileiro (PIX, TED, boleto pago ou cartão). Responda só com JSON: {"tipoDoc": "...", "doc": null ou {...}, "valor": número em reais, "data": "AAAA-MM-DD do pagamento", "pagador": "nome de quem pagou", "pagadorDoc": "CPF/CNPJ de quem pagou", "favorecido": "nome de quem recebeu / beneficiário / cedente", "favorecidoDoc": "CPF/CNPJ de quem recebeu", "banco": "banco", "descricao": "o que foi pago, se aparecer (ex.: internet, frete, fatura)", "mensagem": "mensagem/identificação/informações ao recebedor do PIX ou TED, se houver (copie números de pedido como P7302075)", "valorDocumento": "valor original do documento/boleto antes de juros e multa (número; igual ao valor se não houver acréscimo)", "acrescimos": "juros + multa + mora + encargos somados (número; 0 se não houver)", "vencimento": "AAAA-MM-DD do vencimento do boleto, se aparecer"}. O campo valor é sempre o total efetivamente pago. Use null no que não aparecer.',
            },
          ],
        },
      ],
    }),
  });
  let res = await chamar();
  if (!res.ok && (res.status >= 500 || res.status === 429)) { await new Promise((r) => setTimeout(r, 2500)); res = await chamar(); }
  if (!res.ok) { await redis(["LPUSH", "compass:recibos:erros", JSON.stringify({ em: new Date().toISOString(), etapa: "leitura", status: res.status, corpo: (await res.text().catch(() => "")).slice(0, 300), mimetype, ePdf })]).then(() => redis(["LTRIM", "compass:recibos:erros", 0, 49])).catch(() => {}); return null; }
  const data = await res.json();
  await registrarUsoClaude(data?.model || process.env.ANTHROPIC_MODEL || "claude-haiku-4-5", data?.usage, "comprovantes");
  const txt = (data?.content || []).map((c: any) => c.text || "").join("");
  const m = /\{[\s\S]*\}/.exec(txt);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    return {
      valor: typeof j.valor === "number" ? j.valor : numJ(j.valor),
      data: /^\d{4}-\d{2}-\d{2}$/.test(j.data || "") ? j.data : undefined,
      pagador: j.pagador || undefined,
      pagadorDoc: j.pagadorDoc || undefined,
      favorecido: j.favorecido || undefined,
      favorecidoDoc: j.favorecidoDoc || undefined,
      banco: j.banco || undefined,
      descricao: j.descricao || undefined,
      mensagem: j.mensagem || undefined,
      valorDocumento: numJ(j.valorDocumento),
      acrescimos: numJ(j.acrescimos),
      tipoDoc: ["comprovante", "nfe", "cte", "fatura", "boleto", "outro"].includes(j.tipoDoc) ? j.tipoDoc : undefined,
      doc: j.doc && typeof j.doc === "object" ? {
        numero: j.doc.numero ? String(j.doc.numero) : undefined,
        serie: j.doc.serie ? String(j.doc.serie) : undefined,
        emitente: j.doc.emitente || undefined,
        emitenteDoc: j.doc.emitenteDoc || undefined,
        destinatario: j.doc.destinatario || undefined,
        destinatarioDoc: j.doc.destinatarioDoc || undefined,
        valorTotal: numJ(j.doc.valorTotal),
        emissao: /^\d{4}-\d{2}-\d{2}$/.test(j.doc.emissao || "") ? j.doc.emissao : undefined,
        vencimento: /^\d{4}-\d{2}-\d{2}$/.test(j.doc.vencimento || "") ? j.doc.vencimento : undefined,
        chave: j.doc.chave ? String(j.doc.chave).replace(/\D/g, "") : undefined,
        nfs: Array.isArray(j.doc.nfs) ? j.doc.nfs.map(String).slice(0, 30) : undefined,
        ctes: Array.isArray(j.doc.ctes) ? j.doc.ctes.map(String).slice(0, 30) : undefined,
        itens: j.doc.itens ? String(j.doc.itens).slice(0, 300) : undefined,
      } : undefined,
    };
  } catch {
    return null;
  }
}

export interface Decisao {
  acao: "baixar" | "perguntar" | "ignorar";
  conta?: ContaReceber;
  valor?: number;
  motivo?: string;
}

/** Escolhe a parcela a baixar. Puro, para poder testar. */
export function decidir(contas: ContaReceber[], leg: Legenda, valorComprovante?: number): Decisao {
  if (!leg.pedido) return { acao: "ignorar" };
  if (!contas.length) return { acao: "perguntar", motivo: `não encontrei conta a receber em aberto do pedido ${leg.pedido} no Bling` };
  const valor = leg.valor ?? valorComprovante ?? null;
  const igual = (a: number, b: number) => Math.abs(a - b) < 0.01;
  if (valor != null) {
    const c = contas.find((x) => igual(x.valor, valor));
    if (c) return { acao: "baixar", conta: c, valor };
    const tot = contas.reduce((s, x) => s + x.valor, 0);
    if (igual(tot, valor) && contas.length > 1)
      return { acao: "perguntar", motivo: `${brl(valor)} é o total das ${contas.length} parcelas do pedido ${leg.pedido}. Para baixar todas, mande uma mensagem por parcela` };
    return { acao: "perguntar", motivo: `recebido ${brl(valor)}, mas as parcelas em aberto do pedido ${leg.pedido} são ${contas.map((x) => brl(x.valor)).join(", ")}` };
  }
  if (contas.length === 1 || leg.entrada) return { acao: "baixar", conta: contas[0], valor: contas[0].valor };
  return { acao: "perguntar", motivo: `o pedido ${leg.pedido} tem ${contas.length} parcelas em aberto (${contas.map((x) => `${dataBR(x.vencimento)} ${brl(x.valor)}`).join(", ")}). Mande "${leg.pedido} valor" para eu saber qual` };
}

export interface MsgRecibo {
  chat: string;
  messageid: string;
  texto: string;
  temMidia: boolean;
  remetente: string;
  quando: number;
}

const hojeSP = () => new Date(Date.now() - 3 * 3600_000).toISOString().slice(0, 10);

export async function processarRecibo(m: MsgRecibo) {
  // processa cada mensagem uma vez só
  const novo = await redis<string | null>(["SET", `compass:recibos:msg:${m.messageid}`, "1", "NX", "EX", 60 * 86400]);
  if (novo !== "OK") return { status: "repetida" };

  const leg = lerLegenda(m.texto);
  // pagamento feito pela Compass: legenda começa com "pago", "paguei", "despesa"… (ex.: "pago internet 49,90")
  const palavraPagar = /^\s*(pago|paga|paguei|pagamento|despesa|conta paga)\b/i.test(m.texto || "");
  // texto sem número nem "pago" e sem arquivo: conversa normal do grupo, ignora
  const pedidosLegenda = pedidosNoTexto(m.texto);
  if (!leg.pedido && !palavraPagar && !m.temMidia && !pedidosLegenda.length) return { status: "sem-pedido" };

  let arquivo: { fileURL?: string; mimetype?: string } = {};
  let lido: LidoComprovante | null = null;
  if (m.temMidia) {
    try {
      arquivo = await baixarMidia(m.messageid);
      if (arquivo.fileURL) lido = await lerComprovante(arquivo.fileURL, arquivo.mimetype || "");
    } catch {
      /* sem o arquivo, segue com a legenda */
    }
  }

  // 16/12: respondeu "pago" (sem arquivo) depois da pergunta do robô → usa o último comprovante em dúvida desse grupo
  if (!m.temMidia && palavraPagar && !lido) {
    const pend = await redis<string | null>(["GET", `compass:recibos:duvida:${m.chat}`]).catch(() => null);
    if (pend) {
      try { const j = JSON.parse(pend); lido = j.lido || null; arquivo = { fileURL: j.arquivo || undefined, mimetype: j.mimetype || "" }; } catch { /* segue sem */ }
      await redis(["DEL", `compass:recibos:duvida:${m.chat}`]).catch(() => {});
    }
  }

  // NF de entrada, CT-e, fatura ou boleto a pagar: guarda como documento (não é pagamento, não dá baixa)
  if (lido?.tipoDoc && ["nfe", "cte", "fatura", "boleto"].includes(lido.tipoDoc) && !palavraPagar) {
    return guardarDocumento(m, lido, arquivo.mimetype || "");
  }

  // comprovante de pagamento feito pela Compass → contas a pagar
  // 16/12: no comprovante do banco o pagador às vezes sai com a razão social (KATIESKA BALDIN NARVAEZ) ou o CNPJ mascarado (**.123.176/0001-**)
  const docPag = (lido?.pagadorDoc || "").replace(/\D/g, "");
  const compassPagou = docPag === CNPJ_COMPASS || (docPag.length >= 6 && CNPJ_COMPASS.includes(docPag)) || /123\.?176\/?0001/.test(lido?.pagadorDoc || "")
    || /compass|katieska|baldin\s+narvaez|galhardo|guadagnin/i.test(lido?.pagador || "");
  const compassRecebeu = (lido?.favorecidoDoc || "").replace(/\D/g, "") === CNPJ_COMPASS || /compass/i.test(lido?.favorecido || "");

  // compra em fornecedor (ex.: pedidos XBZ "P7302075"): pelo número do pedido ou pelo valor
  const pedidosForn = pedidosNoTexto([m.texto, lido?.descricao, lido?.mensagem].filter(Boolean).join(" "));
  if (!compassRecebeu && (pedidosForn.length || compassPagou || palavraPagar)) {
    try {
      const valorC = leg.valor ?? (palavraPagar && leg.pedido ? Number(leg.pedido) : null) ?? lido?.valor ?? null;
      const valoresLegenda = [...String(m.texto || "").matchAll(/(\d{1,3}(?:\.\d{3})*,\d{2}|\d+,\d{2})/g)].map((x) => Number(x[1].replace(/\./g, "").replace(",", ".")))
        .filter((v) => lido?.valor == null || Math.abs(v - lido.valor) >= 0.01);
      const usaSaldo = /\b(saldo|cr[eé]dito|desconto|abatimento|abati)\b/i.test(m.texto || "");
      // com comprovante, o valor que saiu do banco é o do comprovante; sem ele, o da legenda
      const valorPago = lido?.valor ?? (valoresLegenda.length > 1 ? null : valorC);
      const r = acharCompras(await todasCompras(), pedidosForn, valorPago, { valores: valoresLegenda, usaSaldo });
      if (r.compras.length) return processarCompra(m, r.compras, valorPago, lido, arquivo.fileURL || null, r.credito);
      if (pedidosForn.length)
        return responderEGravar(m, { tipo: "compra", status: "pergunta", pedidos: pedidosForn, comprovante: lido, arquivo: arquivo.fileURL || null }, `⚠️ Não dei baixa: ${r.motivo || "não achei a compra"}.`);
      if (r.motivo)
        return responderEGravar(m, { tipo: "compra", status: "pergunta", comprovante: lido, arquivo: arquivo.fileURL || null }, `⚠️ Não dei baixa: ${r.motivo}.`);
    } catch {
      /* sem a lista de compras, segue o fluxo normal de contas a pagar */
    }
  }
  if ((palavraPagar && !compassRecebeu) || (compassPagou && !leg.pedido)) {
    // em "pago bling 60" o número é valor, não pedido
    const legPag: Legenda = { pedido: null, valor: leg.valor ?? (leg.pedido ? Number(leg.pedido) : null), entrada: false };
    return processarPagamento(m, legPag, lido, arquivo.fileURL || null);
  }
  if (!leg.pedido) {
    // comprovante sem legenda útil
    if (lido && lido.valor && compassRecebeu) return processarRecebimentoSemPedido(m, lido, arquivo.fileURL || null);
    if (lido && lido.valor) {
      await redis(["SET", `compass:recibos:duvida:${m.chat}`, JSON.stringify({ lido, arquivo: arquivo.fileURL || null, mimetype: arquivo.mimetype || "" }), "EX", 6 * 3600]).catch(() => {});
      return responderEGravar(m, { tipo: "duvida", comprovante: lido, arquivo: arquivo.fileURL || null, status: "pergunta" },
        `⚠️ Li um comprovante de ${brl(lido.valor)}${lido.pagador ? ` (pagador: ${lido.pagador}` : ""}${lido.favorecido ? `${lido.pagador ? ", " : " ("}favorecido: ${lido.favorecido}` : ""}${lido.pagador || lido.favorecido ? ")" : ""}, mas não sei se foi a Compass que pagou ou recebeu. Responda só "pago" (conta da Compass) ou com o número do pedido (recebimento de cliente).`);
    }
    if (m.temMidia) {
      return responderEGravar(m, { tipo: "ilegivel", arquivo: arquivo.fileURL || null, status: "pergunta" },
        `⚠️ Não consegui ler esse arquivo. Mande de novo com a legenda: o número do pedido (recebimento) ou "pago" + o que foi pago e o valor.`);
    }
    return { status: "sem-pedido" };
  }

  const registro: Record<string, unknown> = {
    em: new Date().toISOString(),
    messageid: m.messageid,
    remetente: m.remetente,
    legenda: m.texto,
    pedido: leg.pedido,
    valorLegenda: leg.valor,
    comprovante: lido,
    arquivo: arquivo.fileURL || null,
  };

  let resposta: string;
  try {
    const contas = await contasDoPedido(leg.pedido);
    const d = decidir(contas, leg, lido?.valor);
    if (d.acao === "baixar" && d.conta && d.valor != null) {
      const data = lido?.data || hojeSP();
      const hist = [`Recibo WhatsApp (grupo Compass Recibos)`, lido?.pagador && `pagador: ${lido.pagador}`, lido?.banco && `banco: ${lido.banco}`].filter(Boolean).join(" · ");
      await baixarConta(d.conta, d.valor, data, hist);
      const resto = contas.filter((x) => x.id !== d.conta!.id);
      registro.status = "baixado";
      registro.contaId = d.conta.id;
      registro.valor = d.valor;
      resposta =
        `✅ Baixa feita no Bling\nPedido ${leg.pedido} · ${d.conta.contato?.nome || ""}\n${brl(d.valor)} em ${dataBR(data)} (parcela de ${dataBR(d.conta.vencimento)})` +
        (lido?.pagador ? `\nPagador: ${lido.pagador}` : "") +
        (resto.length ? `\nAinda em aberto: ${resto.map((x) => `${dataBR(x.vencimento)} ${brl(x.valor)}`).join(", ")}` : "\nPedido quitado.");
    } else {
      registro.status = "pergunta";
      registro.motivo = d.motivo;
      resposta = `⚠️ Não dei baixa: ${d.motivo}.`;
    }
  } catch (e: any) {
    registro.status = "erro";
    registro.motivo = String(e?.message || e);
    resposta = `⚠️ Não consegui dar baixa no pedido ${leg.pedido}: ${registro.motivo}`;
  }

  await redis(["LPUSH", "compass:recibos:log", JSON.stringify(registro)]);
  await redis(["LTRIM", "compass:recibos:log", 0, 499]);
  try {
    await enviarTexto(m.chat, resposta, m.messageid);
  } catch {
    /* resposta no grupo é cortesia; o registro já ficou salvo */
  }
  return registro;
}


// ---------------------------------------------------------------- contas a pagar

const normaliza = (t: string) =>
  (t || "")
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ");
const IGNORAR = new Set(["ltda", "sa", "s", "a", "me", "eireli", "de", "da", "do", "das", "dos", "e", "pago", "paga", "paguei", "pagamento", "despesa", "conta", "pagar", "r"]);
const palavras = (t: string) => normaliza(t).split(" ").filter((w) => w.length >= 3 && !IGNORAR.has(w) && !/^\d+$/.test(w));

/**
 * Contas pagas com atraso: o comprovante traz o valor da conta + juros/multa.
 * Candidatas: vencidas até a data do pagamento, com valor menor que o pago e diferença de até 10% (mín. R$ 2).
 */
export function contasComJuros(abertas: ContaPagar[], pago: number, dataPagamento: string): ContaPagar[] {
  return abertas.filter((c) => {
    const dif = pago - c.valor;
    return c.vencimento < dataPagamento && dif >= 0.01 && dif <= Math.max(2, c.valor * 0.1);
  });
}

/** O mesmo comprovante (valor + data + favorecido) já foi registrado nos últimos recibos? Evita lançar duas vezes. */
async function recibosRepetido(valor: number, data: string, lido: LidoComprovante | null): Promise<boolean> {
  if (!lido) return false;
  const log = (await redis<string[]>(["LRANGE", "compass:recibos:log", 0, 99]).catch(() => [])) || [];
  for (const x of log) {
    let r: any;
    try {
      r = JSON.parse(x);
    } catch {
      continue;
    }
    const mesmo = (r.status === "pago" || r.status === "lancado") && r.tipo === "pagar" && Math.abs((r.valor || 0) - valor) < 0.01 &&
      (r.data || r.comprovante?.data) === data && (r.comprovante?.favorecido || "") === (lido.favorecido || "");
    if (!mesmo || !r.contaId) continue;
    // só é repetido se a conta registrada antes ainda está paga no Bling (se foi excluída/estornada, registra de novo)
    try {
      const d = await detalheContaPagar(r.contaId);
      if (d && d.situacao === 2) return true;
    } catch {
      /* conta não existe mais */
    }
  }
  return false;
}

/** Pontua o quanto a conta combina com o comprovante/legenda (nome do fornecedor, histórico, documento). */
/** Fornecedores pagos no ato do pedido (o pagamento entra pela compra; a conta da NF não recebe comprovante de outro fornecedor). */
export const PAGO_NO_PEDIDO = /\bx\s?b\s?z\b/i;

export function pontuar(textoConta: string, pistas: string): number {
  const a = new Set(palavras(textoConta));
  return palavras(pistas).filter((w) => a.has(w) || [...a].some((x) => x.startsWith(w) || w.startsWith(x))).length;
}

async function processarPagamento(m: MsgRecibo, leg: Legenda, lido: LidoComprovante | null, arquivo: string | null) {
  const valor = leg.valor ?? lido?.valor ?? null;
  const data = lido?.data || hojeSP();
  const pistas = [m.texto, lido?.favorecido, lido?.descricao].filter(Boolean).join(" ");
  const registro: Record<string, unknown> = { em: new Date().toISOString(), tipo: "pagar", messageid: m.messageid, remetente: m.remetente, legenda: m.texto, comprovante: lido, arquivo, valor };
  let resposta: string;
  try {
    if (valor == null) {
      registro.status = "pergunta";
      resposta = `⚠️ Não identifiquei o valor do pagamento. Mande de novo com o valor na legenda, ex.: "pago internet 49,90".`;
    } else {
      const todasAbertas = await contasPagarAbertas();
      // 1) mesmo valor; 2) valor original do boleto (pago com juros/multa); 3) conta vencida um pouco menor que o pago
      let abertas = todasAbertas.filter((c) => Math.abs(c.valor - valor) < 0.01);
      let aproximado = false; // achou pelo valor do boleto ou por "vencida + juros": só vale se o fornecedor bater
      if (!abertas.length && lido?.valorDocumento && Math.abs(lido.valorDocumento - valor) >= 0.01)
        abertas = todasAbertas.filter((c) => Math.abs(c.valor - (lido.valorDocumento as number)) < 0.01);
      if (!abertas.length) { abertas = contasComJuros(todasAbertas, valor, data); aproximado = abertas.length > 0; }
      // detalhe (fornecedor e histórico) só das contas candidatas
      const cands: { c: ContaPagar; texto: string; nome: string; pontos: number }[] = [];
      for (const c of abertas.slice(0, 8)) {
        const d = await detalheContaPagar(c.id);
        const nome = c.contato?.id ? await nomeContato(c.contato.id) : "";
        const texto = [nome, d.historico, d.numeroDocumento].filter(Boolean).join(" ");
        cands.push({ c: { ...c, historico: d.historico }, texto, nome, pontos: pontuar(texto, pistas) });
      }
      cands.sort((a, b) => b.pontos - a.pontos || a.c.vencimento.localeCompare(b.c.vencimento));
      // 19/11: pagamento da BRS (1.572,75) baixou uma conta da XBZ de 1.440 por "vencida + juros" — agora o fornecedor precisa bater
      if (aproximado) for (let i = cands.length - 1; i >= 0; i--) if (cands[i].pontos <= 0) cands.splice(i, 1);
      // XBZ é sempre paga no ato do pedido (a conta da NF pode ter outro valor): conta da XBZ só recebe comprovante que seja da XBZ
      for (let i = cands.length - 1; i >= 0; i--) if (PAGO_NO_PEDIDO.test(cands[i].texto) && cands[i].pontos <= 0) cands.splice(i, 1);
      const melhor = cands[0];
      const unico = cands.length === 1 || (melhor && melhor.pontos > 0 && melhor.pontos > cands[1].pontos);
      const hist = ["Pago — comprovante WhatsApp (grupo Compass Recibos)", lido?.favorecido && `favorecido: ${lido.favorecido}`, lido?.banco && `banco: ${lido.banco}`].filter(Boolean).join(" · ");
      const jaFeito = await recibosRepetido(valor, data, lido);
      if (jaFeito) {
        registro.status = "repetido";
        resposta = `ℹ️ Esse comprovante (${brl(valor)} em ${dataBR(data)}) já foi registrado antes no Bling. Não lancei de novo.`;
      } else if (melhor && unico) {
        const juros = Math.round((valor - melhor.c.valor) * 100) / 100;
        const histJ = juros >= 0.01 ? `${hist} · valor original ${brl(melhor.c.valor)} + juros/multa ${brl(juros)}` : hist;
        registro.contaId = melhor.c.id; registro.data = data; if (juros >= 0.01) registro.juros = juros;
        try { await baixarContaPagar(melhor.c, valor, data, histJ, pistas); }
        catch (e1: any) { await new Promise((r) => setTimeout(r, 2500)); try { await baixarContaPagar(melhor.c, valor, data, histJ, pistas); } catch (e2: any) { const err: any = new Error(`a baixa no Bling falhou: ${String(e2?.message || e1?.message)}`); err.contaId = melhor.c.id; err.semBaixa = "pago-sem-baixa"; throw err; } }
        registro.status = "pago";
        registro.data = data;
        registro.contaId = melhor.c.id;
        if (juros >= 0.01) registro.juros = juros;
        resposta = `✅ Conta paga baixada no Bling\n${melhor.nome || "Fornecedor"} · ${brl(valor)} em ${dataBR(data)} (vencimento ${dataBR(melhor.c.vencimento)})${juros >= 0.01 ? `\nValor da conta ${brl(melhor.c.valor)} + juros/multa ${brl(juros)}` : ""}${melhor.c.historico ? `\n${String(melhor.c.historico).replace(/\s*Linha digit.*$/i, "").slice(0, 90)}` : ""}`;
      } else if (cands.length > 1) {
        registro.status = "pergunta";
        resposta = `⚠️ Há ${cands.length} contas a pagar de ${brl(valor)} em aberto: ${cands.map((x) => `${x.nome || "?"} (venc. ${dataBR(x.c.vencimento)})`).join("; ")}. Mande de novo dizendo qual, ex.: "pago ${palavras(cands[0].nome)[0] || "fornecedor"} ${valor.toFixed(2).replace(".", ",")}".`;
      } else {
        // não estava cadastrada: lança como despesa paga
        const nomeForn = lido?.favorecido || palavras(m.texto).join(" ") || "";
        if (!nomeForn) {
          registro.status = "pergunta";
          resposta = `⚠️ Não achei conta a pagar de ${brl(valor)} no Bling e não identifiquei para quem foi o pagamento. Mande de novo com o nome, ex.: "pago táxi ${valor.toFixed(2).replace(".", ",")}".`;
        } else {
          const contatoId = await contatoFornecedor(nomeForn, lido?.favorecidoDoc);
          const desc = [m.texto.replace(/\b(pago|paga|paguei|pagamento|despesa|pagar)\b/gi, "").trim(), lido?.descricao].filter(Boolean).join(" · ");
          const id = await lancarDespesaPaga({ contatoId, valor, data, historico: [desc || "Despesa", hist].join(" · "), textoCategoria: pistas });
          registro.status = "lancado";
          registro.contaId = id;
          registro.data = data;
          resposta = `✅ Despesa lançada e paga no Bling\n${nomeForn} · ${brl(valor)} em ${dataBR(data)}${desc ? `\n${desc.slice(0, 90)}` : ""}\n(não havia conta a pagar cadastrada com esse valor)`;
        }
      }
    }
  } catch (e: any) {
    registro.motivo = String(e?.message || e);
    if (e?.contaId) {
      // o pagamento é real (comprovante): o painel marca a conta como paga mesmo sem a baixa no Bling
      registro.status = e.semBaixa || "lancado-sem-baixa";
      registro.contaId = e.contaId;
      registro.data = registro.data || data;
      resposta = `⚠️ Pagamento registrado, mas ${registro.motivo}. O painel marca a conta como paga; dê baixa no Bling quando puder.`;
    } else {
      registro.status = "erro";
      resposta = `⚠️ Não consegui registrar o pagamento: ${registro.motivo}`;
    }
  }
  await redis(["LPUSH", "compass:recibos:log", JSON.stringify(registro)]);
  await redis(["LTRIM", "compass:recibos:log", 0, 499]);
  try {
    await enviarTexto(m.chat, resposta, m.messageid);
  } catch {
    /* cortesia */
  }
  return registro;
}


const NOME_DOC: Record<string, string> = { nfe: "NF", cte: "CT-e", fatura: "Fatura", boleto: "Boleto" };

/** Documento recebido no grupo (NF de entrada, CT-e, fatura, boleto): guarda os dados para o painel e responde no grupo. */
async function guardarDocumento(m: MsgRecibo, lido: LidoComprovante, mimetype: string) {
  const d = lido.doc || {};
  const reg = {
    id: m.messageid,
    tipo: lido.tipoDoc,
    ...d,
    legenda: m.texto || "",
    remetente: m.remetente,
    mimetype,
    recebidoEm: new Date(m.quando || Date.now()).toISOString(),
  };
  await redis(["LPUSH", "compass:documentos", JSON.stringify(reg)]);
  await redis(["LTRIM", "compass:documentos", 0, 999]);
  const partes = [
    `📄 Guardei ${NOME_DOC[lido.tipoDoc || ""] || "documento"}${d.numero ? " " + d.numero : ""}`,
    d.emitente ? `de ${d.emitente}` : "",
    d.valorTotal ? `· ${brl(d.valorTotal)}` : "",
    d.vencimento ? `· vence ${d.vencimento.split("-").reverse().join("/")}` : "",
    d.nfs && d.nfs.length ? `· NFs ${d.nfs.join(", ")}` : "",
  ].filter(Boolean).join(" ");
  try {
    await enviarTexto(m.chat, partes + ". Aparece no painel em Documentos.", m.messageid);
  } catch {
    /* cortesia */
  }
  return { status: "documento", ...reg };
}

/** Documentos guardados pelo grupo (mais novos primeiro). */
export async function listarDocumentos(limite = 200) {
  const l = (await redis<string[]>(["LRANGE", "compass:documentos", 0, Math.max(0, limite - 1)]).catch(() => [])) || [];
  return l.map((x: string) => { try { return JSON.parse(x); } catch { return null; } }).filter(Boolean);
}

async function responderEGravar(m: MsgRecibo, registro: Record<string, unknown>, resposta: string) {
  const reg = { em: new Date().toISOString(), messageid: m.messageid, remetente: m.remetente, legenda: m.texto, ...registro };
  await redis(["LPUSH", "compass:recibos:log", JSON.stringify(reg)]);
  await redis(["LTRIM", "compass:recibos:log", 0, 499]);
  try {
    await enviarTexto(m.chat, resposta, m.messageid);
  } catch {
    /* cortesia */
  }
  return reg;
}

/** Recebimento sem número de pedido: procura a conta a receber em aberto com o mesmo valor (e nome do pagador). */
async function processarRecebimentoSemPedido(m: MsgRecibo, lido: LidoComprovante, arquivo: string | null) {
  const valor = lido.valor as number;
  const data = lido.data || hojeSP();
  try {
    const abertas = (await contasReceberAbertas()).filter((c) => Math.abs(c.valor - valor) < 0.01);
    const pontuadas = abertas
      .map((c) => ({ c, pontos: pontuar(c.contato?.nome || "", lido.pagador || "") }))
      .sort((a, b) => b.pontos - a.pontos || a.c.vencimento.localeCompare(b.c.vencimento));
    const melhor = pontuadas[0];
    const unico = pontuadas.length === 1 || (melhor && melhor.pontos > 0 && melhor.pontos > pontuadas[1].pontos);
    if (melhor && unico) {
      const hist = ["Recibo WhatsApp (grupo Compass Recibos)", lido.pagador && `pagador: ${lido.pagador}`, lido.banco && `banco: ${lido.banco}`].filter(Boolean).join(" · ");
      await baixarConta(melhor.c, valor, data, hist);
      return responderEGravar(m, { tipo: "receber", status: "baixado", contaId: melhor.c.id, valor, comprovante: lido, arquivo },
        `✅ Baixa feita no Bling\nPedido ${melhor.c.origem?.numero || "?"} · ${melhor.c.contato?.nome || ""}\n${brl(valor)} em ${dataBR(data)} (parcela de ${dataBR(melhor.c.vencimento)})${lido.pagador ? `\nPagador: ${lido.pagador}` : ""}`);
    }
    const motivo = pontuadas.length
      ? `há ${pontuadas.length} contas a receber de ${brl(valor)} em aberto (${pontuadas.map((x) => `pedido ${x.c.origem?.numero || "?"} ${x.c.contato?.nome || ""}`).join("; ")}). Responda com o número do pedido`
      : `recebido ${brl(valor)}${lido.pagador ? ` de ${lido.pagador}` : ""}, mas não achei conta a receber em aberto com esse valor. Se for de um pedido, mande o número do pedido`;
    return responderEGravar(m, { tipo: "receber", status: "pergunta", valor, comprovante: lido, arquivo }, `⚠️ Não dei baixa: ${motivo}.`);
  } catch (e: any) {
    return responderEGravar(m, { tipo: "receber", status: "erro", motivo: String(e?.message || e), comprovante: lido, arquivo }, `⚠️ Não consegui dar baixa: ${String(e?.message || e)}`);
  }
}


// ---------------------------------------------------------------- compras em fornecedor

/** Pagamento de pedido(s) de fornecedor: baixa a conta a pagar do mesmo valor, ou lança a despesa paga, e marca as compras como pagas. */
async function processarCompra(m: MsgRecibo, compras: Compra[], valorComprovante: number | null, lido: LidoComprovante | null, arquivo: string | null, credito?: number) {
  const soma = compras.reduce((s, c) => s + (c.valor || 0), 0);
  const valor = valorComprovante ?? (soma > 0 ? Math.round(soma * 100) / 100 : null);
  const data = lido?.data || hojeSP();
  const fornecedor = compras[0].fornecedor || lido?.favorecido || "Fornecedor";
  const pedidos = compras.map((c) => c.pedido);
  const registro: Record<string, unknown> = { em: new Date().toISOString(), tipo: "compra", messageid: m.messageid, remetente: m.remetente, legenda: m.texto, pedidos, comprovante: lido, arquivo, valor };
  let resposta: string;
  try {
    if (valor == null) {
      registro.status = "pergunta";
      resposta = `⚠️ Não identifiquei o valor do pagamento de ${pedidos.join(", ")}. Mande de novo com o valor, ex.: "${pedidos[0]} 661,50".`;
    } else {
      const hist = [`Compra ${fornecedor} — pedido${pedidos.length > 1 ? "s" : ""} ${pedidos.join(", ")}`, credito ? `pedidos somam ${brl(soma)}; usado saldo/crédito no fornecedor de ${brl(credito)}` : "", "comprovante WhatsApp (grupo Compass Recibos)", lido?.banco && `banco: ${lido.banco}`].filter(Boolean).join(" · ");
      const pistas = [fornecedor, lido?.favorecido, "compra mercadoria fornecedor"].filter(Boolean).join(" ");
      // conta a pagar já cadastrada com esse valor e desse fornecedor?
      const abertas = (await contasPagarAbertas()).filter((c) => Math.abs(c.valor - valor) < 0.01);
      let alvo: ContaPagar | null = null;
      for (const c of abertas.slice(0, 8)) {
        const d = await detalheContaPagar(c.id);
        const nome = c.contato?.id ? await nomeContato(c.contato.id) : "";
        const texto = [nome, d.historico, d.numeroDocumento].filter(Boolean).join(" ");
        if (pontuar(texto, [fornecedor, lido?.favorecido, ...pedidos].filter(Boolean).join(" ")) > 0 || pedidos.some((p) => texto.toUpperCase().includes(p))) {
          alvo = { ...c, historico: d.historico };
          break;
        }
      }
      let contaId: number;
      if (alvo) {
        await baixarContaPagar(alvo, valor, data, hist, pistas);
        contaId = alvo.id;
        registro.status = "pago";
      } else {
        const contatoId = await contatoFornecedor(lido?.favorecido || fornecedor, lido?.favorecidoDoc);
        const itens = compras.map((c) => `${c.pedido}${c.itens ? " " + c.itens : ""}`).join("; ");
        contaId = await lancarDespesaPaga({ contatoId, valor, data, historico: `${hist} · ${itens}`.slice(0, 990), textoCategoria: pistas, documento: pedidos.join(" ").slice(0, 60) });
        registro.status = "lancado";
      }
      registro.contaId = contaId;
      await marcarPagas(pedidos, { pagoEm: data, contaBling: contaId, pagoPor: m.texto || "comprovante" });
      const dif = credito ? `\nPedidos somam ${brl(soma)}; ${brl(credito)} foram pagos com saldo no fornecedor.` : soma > 0 && Math.abs(soma - valor) >= 0.01 ? `\n⚠️ Os pedidos somam ${brl(soma)} no painel.` : "";
      resposta =
        `✅ Compra paga registrada\n${fornecedor} · ${brl(valor)} em ${dataBR(data)}\n` +
        compras.map((c) => `• ${c.pedido}${c.itens ? " — " + c.itens.slice(0, 50) : ""}${c.valor != null ? ` (${brl(c.valor)})` : ""}`).join("\n") +
        `\n${alvo ? "Baixada a conta a pagar que já estava no Bling." : "Lançada no Bling como conta paga."} No painel, as compras ficam como pagas.` + dif;
    }
  } catch (e: any) {
    registro.status = "erro";
    registro.motivo = String(e?.message || e);
    resposta = `⚠️ Não consegui registrar o pagamento de ${pedidos.join(", ")}: ${registro.motivo}`;
  }
  return responderEGravar(m, registro, resposta);
}
