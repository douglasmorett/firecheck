// O plano à venda no site: "Até 10 pessoas" (Douglas 09/12/2026: um plano só,
// R$ 67 no mensal e R$ 497 no anual; mais de 10 pessoas vai para o WhatsApp).
// O nome da OFERTA na Cakto precisa ter "10 pessoas" e, no anual, "anual"
// (ex.: "FireCheck Até 10 pessoas - Anual"): é por ele que o webhook
// reconhece o plano (api/index.js, detectedPlan = checklists10_*).
// Enquanto um link estiver vazio, aquele ciclo do plano não aparece para compra.
export const CAKTO_DEZ = {
  mensal: 'https://pay.cakto.com.br/vpvqqaa', // FireCheck Até 10 pessoas - Mensal
  // Checkout próprio do anual (banner "um erro pego já paga o anual", sem cronômetro), 09/12/2026.
  // Mesma oferta da Cakto; o 3aj7nh6 sem o _1437517 abre o Checkout Principal.
  anual: 'https://pay.cakto.com.br/3aj7nh6_1437517', // FireCheck Até 10 pessoas - Anual
};

// O que a página mostra. Mudou o preço, mudar junto a oferta na Cakto e conferir o total
// no checkout: a Cakto soma R$ 0,99 de taxa de serviço por cima da oferta (conferido em
// 09/12/2026: a oferta de R$ 67,00 fecha em R$ 67,99).
export const PRECO_DEZ = { mensal: 67, anual: 497 };
export const ANUAL_POR_MES = PRECO_DEZ.anual / 12;                    // 41,42
export const ECONOMIA_ANUAL = PRECO_DEZ.mensal * 12 - PRECO_DEZ.anual; // 307
export const DESCONTO_ANUAL_PCT = Math.round((ECONOMIA_ANUAL / (PRECO_DEZ.mensal * 12)) * 100); // 38

// A parcela que o checkout da Cakto mostra no cartão em 12x (os juros são do comprador).
// As ofertas valem R$ 66,01 e R$ 496,01: com a taxa de R$ 0,99 da Cakto o total fecha em
// R$ 67,00 e R$ 497,00, igual à página. Conferido em 09/12/2026; mudou o preço, conferir de novo.
export const PARCELA_ANUAL_12X = 51.23;

export const reais = (v) => 'R$ ' + v.toLocaleString('pt-BR', { minimumFractionDigits: Number.isInteger(v) ? 0 : 2, maximumFractionDigits: 2 });

export const temPlanoDez = (ciclo) => Boolean(CAKTO_DEZ[ciclo]);
