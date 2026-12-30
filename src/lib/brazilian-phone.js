const { HttpError } = require("./http-error");

// Códigos nacionais da Anatel, em ordem numérica.
const ddds = new Set([
  11, 12, 13, 14, 15, 16, 17, 18, 19, 21, 22, 24, 27, 28,
  31, 32, 33, 34, 35, 37, 38, 41, 42, 43, 44, 45, 46, 47, 48, 49,
  51, 53, 54, 55, 61, 62, 63, 64, 65, 66, 67, 68, 69,
  71, 73, 74, 75, 77, 79, 81, 82, 83, 84, 85, 86, 87, 88, 89,
  91, 92, 93, 94, 95, 96, 97, 98, 99,
]);

function normalizeBrazilianDestination(value) {
  const raw = String(value ?? "").trim().replace(/[\s().-]/g, "");
  // O DDD 55 também existe. Só retire o DDI de um número internacional completo.
  const national = raw.replace(/^\+?55(?=\d{10,11}$)/, "");
  if (!/^\d{10,11}$/.test(national)) {
    throw new HttpError(400, "Telefone inválido. Informe DDD e número brasileiro válido.");
  }
  if (!ddds.has(Number(national.slice(0, 2)))) {
    throw new HttpError(400, "DDD inválido. Confira os dois primeiros dígitos do número nacional.");
  }
  return "55" + national;
}

module.exports = { normalizeBrazilianDestination };
