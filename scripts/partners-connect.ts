// scripts/partners-connect.ts — lo ejecuta el fundador una vez: `pnpm partners:connect`.
// Pide la contraseña del buzón hola@miwebdeboda.com para que el seguimiento de socios pueda
// LEER las respuestas (no envía nada). Comprueba que funciona y la guarda en
// ~/.socios/config.json (600).
import { mkdirSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { CONFIG_FILE, SOCIOS_DIR } from "../src/partners/mailbox";

function askHidden(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const r = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
    r._writeToOutput = (s: string) => {
      if (s.includes(question)) r.output.write(s);
    };
    rl.question(question, (a) => {
      rl.close();
      process.stdout.write("\n");
      resolve(a.trim());
    });
  });
}

async function main() {
  const pass = await askHidden("Contraseña del correo hola@miwebdeboda.com (no se ve al escribir): ");
  if (!pass) return console.log("Sin contraseña: no cambio nada.");
  const imap = { host: "imap.buzondecorreo.com", port: 993, user: "hola@miwebdeboda.com", pass };
  const { ImapFlow } = await import("imapflow");
  const client = new ImapFlow({ host: imap.host, port: imap.port, secure: true, auth: { user: imap.user, pass: imap.pass }, logger: false });
  try {
    await client.connect();
    const status = await client.status("INBOX", { messages: true });
    mkdirSync(SOCIOS_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(CONFIG_FILE, JSON.stringify({ imap }), { mode: 0o600 });
    console.log(`✓ Buzón conectado (${(status && status.messages) || 0} correos en la bandeja de entrada). Guardado en ${CONFIG_FILE}.`);
  } catch (e) {
    console.log(`✗ El buzón no acepta esa contraseña (${e instanceof Error ? e.message : e}). Vuelve a ejecutar pnpm partners:connect.`);
    process.exitCode = 1;
  } finally {
    await client.logout().catch(() => {});
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
