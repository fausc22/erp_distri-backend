const assert = require('assert');
const {
  normalizarTelefonoLocal,
  aWhatsappE164,
  aWhatsappJid,
  emailValido,
  puedeEnviarComprobante
} = require('./telefonoWhatsapp');

function test(name, fn) {
  try {
    fn();
    console.log(`  ✅ ${name}`);
  } catch (err) {
    console.error(`  ❌ ${name}`);
    throw err;
  }
}

console.log('\n--- telefonoWhatsapp ---');

test('2302651250 → local y 549', () => {
  const n = normalizarTelefonoLocal('2302651250');
  assert.strictEqual(n.ok, true);
  assert.strictEqual(n.local, '2302651250');
  const e = aWhatsappE164('2302651250');
  assert.strictEqual(e.e164, '5492302651250');
  const j = aWhatsappJid('2302651250');
  assert.strictEqual(j.jid, '5492302651250@s.whatsapp.net');
});

test('con 0 adelante y con 549', () => {
  assert.strictEqual(normalizarTelefonoLocal('02302651250').local, '2302651250');
  assert.strictEqual(aWhatsappE164('5492302651250').e164, '5492302651250');
  assert.strictEqual(aWhatsappE164('542302651250').e164, '5492302651250');
});

test('con 15 en el medio', () => {
  assert.strictEqual(normalizarTelefonoLocal('230215651250').local, '2302651250');
});

test('inválidos', () => {
  assert.strictEqual(normalizarTelefonoLocal('').ok, false);
  assert.strictEqual(normalizarTelefonoLocal('123').ok, false);
  assert.strictEqual(normalizarTelefonoLocal('Tel. Com.: 423964').ok, false);
  assert.strictEqual(normalizarTelefonoLocal('1111111111').ok, false);
});

test('email', () => {
  assert.strictEqual(emailValido('a@b.com').ok, true);
  assert.strictEqual(emailValido('malo').ok, false);
});

test('puedeEnviarComprobante A/B/X', () => {
  assert.strictEqual(puedeEnviarComprobante({ tipo_f: 'X', tipo_doc: 'FACTURA' }).ok, true);
  assert.strictEqual(puedeEnviarComprobante({ tipo_f: 'A', tipo_doc: 'FACTURA' }).ok, false);
  assert.strictEqual(
    puedeEnviarComprobante({ tipo_f: 'A', tipo_doc: 'FACTURA', cae_id: '1', cae_resultado: 'A' }).ok,
    true
  );
  assert.strictEqual(
    puedeEnviarComprobante({ tipo_f: 'A', tipo_doc: 'FACTURA', cae_id: '1' }).ok,
    false
  );
  assert.strictEqual(
    puedeEnviarComprobante({ tipo_f: 'A', tipo_doc: 'NOTA_CREDITO', cae_id: '1', cae_resultado: 'A' }).ok,
    false
  );
});

console.log('\n✅ telefonoWhatsapp.test.js OK\n');
process.exit(0);
