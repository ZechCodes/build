// Synthetic JS-to-Rust interoperability fixture. Emits ciphertext only.
import * as transport from '@build/secure-transport';
let input = '';
for await (const chunk of process.stdin) input += chunk;
process.stdout.write(await transport.sealSecretEdit(JSON.parse(input)));
