// ssh2 generateKeyPairSync('ed25519') produces a key its own parser rejects
// for roughly 1 in 256 generated keys.
//
//   node repro-ed25519-keygen.mjs [draws]
//
// Needs `ssh2` installed; prints the failure rate and the first bad key.
import ssh2 from 'ssh2';

const { utils, Server } = ssh2;
const N = Number(process.argv[2] || 4000);

let bad = 0;
let firstBad;
for (let i = 0; i < N; ++i) {
  const kp = utils.generateKeyPairSync('ed25519');
  if (utils.parseKey(kp.private) instanceof Error) {
    bad += 1;
    if (!firstBad) firstBad = kp;
  }
}

console.log(`${bad} of ${N} generated ed25519 keys do not parse (${(100 * bad / N).toFixed(2)}%)`);
if (!firstBad) process.exit(0);

console.log('private:', String(utils.parseKey(firstBad.private)));
console.log('public: ', String(utils.parseKey(firstBad.public)));
try {
  new Server({ hostKeys: [firstBad.private] }, () => {});
  console.log('new Server({ hostKeys }): no error');
} catch (err) {
  console.log('new Server({ hostKeys }):', String(err));
}

// The OpenSSH blob carries `string "ssh-ed25519"` followed by a `string` public
// key whose length field is what went wrong.
const blob = Buffer.from(
  firstBad.private.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, ''),
  'base64',
);
const at = blob.indexOf(Buffer.from('ssh-ed25519'));
console.log('declared public key length:', blob.readUInt32BE(at + 11), '(the parser requires 32)');
console.log('\nfirst bad private key:\n' + firstBad.private);
