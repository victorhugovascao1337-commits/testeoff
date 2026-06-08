require("dotenv").config();
const express = require("express");
const path = require("path");
const QRCode = require("qrcode");

const app = express();
const PORT = process.env.PORT || 3000;

// URL ENCRIPTADA gerada no painel Duttyfy (Integrações e Chaves → Chaves API).
// NUNCA exponha a chave bruta no front-end. Toda chamada sai daqui (backend).
const DUTTYFY_URL = process.env.DUTTYFY_URL;

// Token da API de Pedidos da Utmify (fica só no backend, nunca no front).
const UTMIFY_TOKEN = process.env.UTMIFY_API_TOKEN;
const UTMIFY_URL = "https://api.utmify.com.br/api-credentials/orders";

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

const onlyDigits = (s) => String(s || "").replace(/\D/g, "");

// Armazena transações já confirmadas via webhook (fonte primária).
// Em produção, troque por um banco de dados.
const paidTransactions = new Map(); // txid -> paidAt

// Guarda o contexto do pedido (cliente, produtos, UTMs...) por txid,
// para reenviar à Utmify como "paid" quando o pagamento confirmar.
const orderContext = new Map(); // txid -> order
const utmifyPaidSent = new Set(); // idempotência do evento "paid"

// Data/hora atual em UTC no formato exigido pela Utmify: "YYYY-MM-DD HH:MM:SS"
function nowUtc() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`
  );
}

// Converte a query string de rastreamento em trackingParameters da Utmify
function parseTracking(utmString) {
  const out = {
    src: null, sck: null,
    utm_source: null, utm_campaign: null,
    utm_medium: null, utm_content: null, utm_term: null
  };
  if (!utmString) return out;
  const p = new URLSearchParams(utmString);
  Object.keys(out).forEach((k) => {
    const v = p.get(k);
    if (v) out[k] = v;
  });
  return out;
}

// Envia um pedido para a Utmify (fire-and-forget; nunca derruba o checkout)
async function sendToUtmify(order) {
  if (!UTMIFY_TOKEN) {
    console.warn("⚠️  UTMIFY_API_TOKEN não configurado — pedido não enviado.");
    return;
  }
  try {
    const r = await fetch(UTMIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-token": UTMIFY_TOKEN },
      body: JSON.stringify(order)
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => "");
      console.error(`Utmify erro ${r.status}:`, txt);
    } else {
      console.log(`📊 Utmify: pedido ${order.orderId} → ${order.status}`);
    }
  } catch (e) {
    console.error("Utmify falha de rede:", e.message);
  }
}

// Marca o pedido como pago na Utmify (uma vez só por txid)
function marcarPagoUtmify(txid) {
  if (!txid || utmifyPaidSent.has(txid)) return;
  const ctx = orderContext.get(txid);
  if (!ctx) return; // sem contexto não dá pra montar o pedido completo
  utmifyPaidSent.add(txid);
  sendToUtmify({
    ...ctx,
    status: "paid",
    approvedDate: nowUtc(),
    refundedAt: null
  });
}

/**
 * CRIAR COBRANÇA PIX (POST)
 * O front envia: { nome, email, telefone, cpf, valor, utm }
 * Monta o body no formato Duttyfy e retorna { qrCode, copiaECola, txid, status }.
 */
app.post("/api/pix", async (req, res) => {
  const { nome, email, telefone, cpf, valor, utm, bumps } = req.body;

  // Validação básica
  if (!nome || !cpf || !valor) {
    return res.status(400).json({ erro: "Dados incompletos." });
  }
  if (!DUTTYFY_URL) {
    return res
      .status(500)
      .json({ erro: "DUTTYFY_URL não configurada. Cole a URL encriptada no arquivo .env" });
  }

  const amount = Math.round(Number(valor) * 100); // valores SEMPRE em centavos
  const documento = onlyDigits(cpf); // CPF: 11 dígitos, só números
  const fone = onlyDigits(telefone); // telefone: DDD + número, só números

  const body = {
    amount,
    description: "Taxa de liberação - Correios",
    customer: {
      name: nome,
      document: documento,
      email: email || "",
      phone: fone
    },
    item: {
      title: "Taxa de liberação",
      price: amount,
      quantity: 1
    },
    paymentMethod: "PIX",
    utm: utm || "" // rastreamento (fbclid / ttclid / click_id / UTMs)
  };

  try {
    const resposta = await fetch(DUTTYFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await resposta.json();

    if (!resposta.ok || data.error) {
      return res.status(400).json({ erro: data.error || "Erro ao gerar Pix" });
    }

    // Gera a imagem do QR Code (base64) a partir do pixCode retornado
    let qrCode = null;
    if (data.pixCode) {
      qrCode = await QRCode.toDataURL(data.pixCode, { width: 300, margin: 1 });
    }

    const txid = data.transactionId || "";

    // ---- Integração Utmify: registra o pedido como "aguardando pagamento" ----
    if (txid) {
      const bumpsArr = Array.isArray(bumps) ? bumps : [];
      const bumpsCents = bumpsArr.reduce(
        (s, b) => s + Math.round(Number(b.preco) * 100),
        0
      );
      const baseCents = amount - bumpsCents; // valor da taxa sem os order bumps

      const products = [
        {
          id: "taxa-liberacao",
          name: "Taxa de liberação",
          planId: null,
          planName: null,
          quantity: 1,
          priceInCents: baseCents
        },
        ...bumpsArr.map((b, i) => ({
          id: `bump-${i + 1}`,
          name: b.nome || `Oferta ${i + 1}`,
          planId: null,
          planName: null,
          quantity: 1,
          priceInCents: Math.round(Number(b.preco) * 100)
        }))
      ];

      const order = {
        orderId: txid,
        platform: "CarHubCheckout",
        paymentMethod: "pix",
        status: "waiting_payment",
        createdAt: nowUtc(),
        approvedDate: null,
        refundedAt: null,
        customer: {
          name: nome,
          // Utmify exige e-mail; se o cliente não informou, gera um placeholder
          email: email || `${documento || "cliente"}@sememail.com`,
          phone: fone || null,
          document: documento || null,
          country: "BR"
        },
        products,
        trackingParameters: parseTracking(utm),
        commission: {
          totalPriceInCents: amount,
          gatewayFeeInCents: 0,
          userCommissionInCents: amount,
          currency: "BRL"
        },
        isTest: false
      };

      orderContext.set(txid, order);
      sendToUtmify(order); // não bloqueia a resposta do checkout
    }

    return res.json({
      qrCode,
      copiaECola: data.pixCode || "",
      txid,
      status: data.status || "PENDING"
    });
  } catch (e) {
    console.error("Erro ao comunicar com Duttyfy:", e.message);
    return res.status(502).json({ erro: "Falha ao comunicar com o gateway." });
  }
});

/**
 * WEBHOOK (RECOMENDADO — fonte primária)
 * Configure esta URL em Integrações → Webhooks no painel Duttyfy.
 * Recebe POST quando o status muda (PENDING / COMPLETED).
 */
app.post("/api/webhook", (req, res) => {
  const payload = req.body || {};

  // Em COMPLETED pode não vir transactionId; use _id.$oid como chave.
  const txid =
    payload.transactionId || (payload._id && payload._id.$oid) || null;

  if (payload.status === "COMPLETED" && txid) {
    // Idempotência: processa COMPLETED só uma vez por transação
    if (!paidTransactions.has(txid)) {
      paidTransactions.set(txid, new Date().toISOString());
      console.log(`✅ PIX confirmado via webhook: ${txid}`);
      // TODO: liberar pedido / enviar e-mail / etc. (uma vez só)
    }
    // Utmify: marca como pago (prefere o transactionId, que é a chave do contexto)
    marcarPagoUtmify(payload.transactionId || txid);
  }

  // Responder 2xx rápido para evitar retries
  return res.sendStatus(200);
});

/**
 * CONSULTAR STATUS (FALLBACK)
 * Primeiro checa o que o webhook já confirmou (memória);
 * se nada, faz GET na API do Duttyfy com o transactionId.
 */
app.get("/api/pix/status/:txid", async (req, res) => {
  const txid = req.params.txid;

  // 1) Fonte primária: já confirmado por webhook?
  if (paidTransactions.has(txid)) {
    marcarPagoUtmify(txid); // garante o envio do "paid" (idempotente)
    return res.json({ status: "COMPLETED", paidAt: paidTransactions.get(txid) });
  }

  // 2) Fallback: pergunta para a API
  if (!DUTTYFY_URL) return res.json({ status: "PENDING" });
  try {
    const sep = DUTTYFY_URL.includes("?") ? "&" : "?";
    const url = `${DUTTYFY_URL}${sep}transactionId=${encodeURIComponent(txid)}`;
    const resposta = await fetch(url);
    const data = await resposta.json();
    if (data.status === "COMPLETED") {
      if (!paidTransactions.has(txid)) {
        paidTransactions.set(txid, data.paidAt || new Date().toISOString());
      }
      marcarPagoUtmify(txid); // confirma via polling também envia o "paid"
    }
    return res.json({
      status: data.status || "PENDING",
      paidAt: data.paidAt || null
    });
  } catch (e) {
    return res.json({ status: "PENDING" });
  }
});

app.listen(PORT, () => {
  console.log(`Checkout rodando em http://localhost:${PORT}`);
  if (!DUTTYFY_URL) {
    console.warn("⚠️  DUTTYFY_URL não configurada — cole a URL encriptada no .env");
  }
});
