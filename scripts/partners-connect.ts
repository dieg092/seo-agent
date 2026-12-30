// scripts/partners-connect.ts — lo ejecuta el fundador una vez: `pnpm partners:connect`.
// Pide la contraseña del buzón hola@miwebdeboda.com (para leer las respuestas de los socios) y,
// opcionalmente, una clave restringida de Stripe que solo pueda crear cupones y códigos
// promocionales. La clave de Resend se copia sola de wedding-invite-2/.env. Lo comprueba todo
// y lo guarda en ~/.socios/config.json (600).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { CONFIG_FILE, SOCIOS_DIR, loadConfig, type SociosConfig } from "../src/partners/mailbox";

function ask(question: string, hidden = false): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      const r = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
      r._writeToOutput = (s: string) => {
        if (s.includes(question)) r.output.write(s);
      };
    }
    rl.question(question, (a) => {
      rl.close();
      if (hidden) process.stdout.write("\n");
      resolve(a.trim());
    });
  });
}

async function main() {
  const cfg: SociosConfig = loadConfig();

  const webEnv = join(__dirname, "..", "..", "wedding-invite-2", ".env");
  if (existsSync(webEnv)) {
    const key = readFileSync(webEnv, "utf8").match(/^RESEND_API_KEY="?([^"\n]+)"?/m)?.[1];
    if (key) cfg.resendKey = key;
  }
  console.log(cfg.resendKey ? "✓ Resend: clave copiada de la web." : "✗ No encuentro RESEND_API_KEY en wedding-invite-2/.env");

  const pass = await ask("Contraseña del correo hola@miwebdeboda.com (no se ve al escribir; Enter para saltar): ", true);
  if (pass) {
    const imap = { host: "imap.buzondecorreo.com", port: 993, user: "hola@miwebdeboda.com", pass };
    const { ImapFlow } = await import("imapflow");
    const client = new ImapFlow({ host: imap.host, port: imap.port, secure: true, auth: { user: imap.user, pass: imap.pass }, logger: false });
    try {
      await client.connect();
      const status = await client.status("INBOX", { messages: true });
      console.log(`✓ Buzón conectado (${(status && status.messages) || 0} correos en la bandeja de entrada).`);
      cfg.imap = imap;
    } catch (e) {
      console.log(`✗ El buzón no acepta esa contraseña (${e instanceof Error ? e.message : e}). Vuelve a ejecutar pnpm partners:connect.`);
    } finally {
      await client.logout().catch(() => {});
    }
  }

  const stripe = await ask("Clave restringida de Stripe para códigos (rk_live_…; Enter para saltar): ", true);
  if (stripe) {
    const res = await fetch("https://api.stripe.com/v1/coupons?limit=1", { headers: { Authorization: `Bearer ${stripe}` } });
    if (res.ok && stripe.startsWith("rk_live_")) {
      cfg.stripeKey = stripe;
      console.log("✓ Stripe: la clave puede leer cupones.");
    } else console.log(`✗ Stripe rechazó la clave o no es una rk_live_ (HTTP ${res.status}).`);
  }

  mkdirSync(SOCIOS_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CONFIG_FILE, JSON.stringify(cfg), { mode: 0o600 });
  console.log(`Guardado en ${CONFIG_FILE}.`);
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
