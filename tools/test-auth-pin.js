// Small runnable check for salted PIN compatibility (no framework, no fixtures).
const fs = require('fs'), vm = require('vm'), assert = require('assert');

const ctx = vm.createContext({
  window: {}, console: { log() {}, warn() {}, error() {} },
  crypto: require('crypto').webcrypto, TextEncoder, Uint8Array,
  Object, Array, Math, Promise, Error, String, Date, JSON
});
vm.runInContext(fs.readFileSync('js/auth/auth.js', 'utf8'), ctx);

(async () => {
  const salt = ctx._newPinSalt();
  assert.strictEqual(salt.length, 32, 'salt must be 16 random bytes as hex');

  const salted = await ctx.hashPin('1234', salt);
  assert.strictEqual(salted, await ctx.hashPin('1234', salt), 'salted hash must be deterministic');
  assert.notStrictEqual(salted, await ctx.hashPin('1234'), 'salt must change the hash');

  const user = { pinHash: salted, pinSalt: salt };
  assert.strictEqual(await ctx.verifyPin('1234', user), true, 'salted PIN must verify');
  assert.strictEqual(await ctx.verifyPin('9999', user), false, 'wrong PIN must fail');

  const legacy = { pinHash: await ctx.hashPin('1234') };
  assert.strictEqual(await ctx.verifyPin('1234', legacy), true, 'legacy unsalted PIN must still verify');

  console.log('PASS - salted PIN auth');
})().catch(e => { console.error(e); process.exitCode = 1; });
