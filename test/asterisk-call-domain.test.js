const test = require("node:test");
const assert = require("node:assert/strict");
const {
  assertTransition,
  canTransition,
  isTerminalStatus,
  maskDestination,
  normalizeBrazilianDestination,
  toOverteleDialString,
} = require("../src/services/asterisk/call-domain");

test("normaliza destino brasileiro para E.164 canônico", () => {
  assert.equal(normalizeBrazilianDestination("(11) 94734-1276"), "5511947341276");
  assert.equal(normalizeBrazilianDestination("+55 11 94734-1276"), "5511947341276");
  assert.equal(normalizeBrazilianDestination("61 3333-4444"), "556133334444");
  assert.throws(() => normalizeBrazilianDestination("12345"), /DDD e número brasileiro/);
});

test("mascara o destino sem revelar o telefone completo", () => {
  assert.equal(maskDestination("5511947341276"), "55*******1276");
  assert.equal(maskDestination("556133334444"), "55******4444");
});

test("converte E.164 para o formato 0+DDD+número exigido pela OverTele", () => {
  assert.equal(toOverteleDialString("5511947341276"), "011947341276");
  assert.equal(toOverteleDialString("556133334444"), "06133334444");
});

test("valida a máquina de estados técnica da chamada", () => {
  assert.equal(canTransition("READY", "DIALING"), true);
  assert.equal(canTransition("DIALING", "RINGING"), true);
  assert.equal(canTransition("RINGING", "CONNECTED"), true);
  assert.equal(canTransition("CONNECTED", "ENDED"), true);
  assert.equal(canTransition("DIALING", "RECONCILING"), true);
  assert.equal(canTransition("ENDED", "CONNECTED"), false);
  assert.equal(isTerminalStatus("NO_ANSWER"), true);
  assert.equal(isTerminalStatus("CONNECTED"), false);
  assert.throws(() => assertTransition("ENDED", "CONNECTED"), /Transição de chamada inválida/);
});

test("distingue o DDD 55 do DDI e recusa códigos inexistentes", () => {
  assert.equal(toOverteleDialString("55 99999-1234"), "055999991234");
  assert.equal(toOverteleDialString("+55 55 3333-1234"), "05533331234");
  for (const ddd of ["00", "10", "20", "23", "36", "52", "72", "90"]) {
    assert.throws(() => normalizeBrazilianDestination("+55" + ddd + "999991234"), { status: 400, message: /DDD inválido/ });
  }
  assert.throws(() => normalizeBrazilianDestination("+55 99999-1234"), /Telefone inválido/);
});
