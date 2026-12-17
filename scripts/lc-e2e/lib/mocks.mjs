// SPDX-License-Identifier: AGPL-3.0-or-later
// Local stand-ins for the services the app talks to:
// - a Safe Transaction Service (the endpoints services/safe/tx-service.ts
//   calls), kept in memory;
// - a mail sink speaking the Resend API (`RESEND_BASE_URL`), kept in memory;
// - an egress trap: the app runs with HTTP(S)_PROXY pointing here
//   (NODE_USE_ENV_PROXY=1), so any request to a host that is not local is
//   refused and recorded instead of leaving the machine.

import { createServer, request as httpRequest } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { freePort, onCleanup, run } from "./proc.mjs";

async function listen(name, handler) {
  const server = createServer(handler);
  const port = await freePort();
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  onCleanup(name, () => {
    server.closeAllConnections?.();
    return new Promise((r) => server.close(() => r()));
  });
  return { server, port, url: `http://127.0.0.1:${port}` };
}

async function readJson(req) {
  let body = "";
  for await (const chunk of req) body += chunk;
  try {
    return body ? JSON.parse(body) : {};
  } catch {
    return {};
  }
}

// The owner of a standalone contract signature: r (first word) holds the address.
const ownerOf = (sig) => (typeof sig === "string" && sig.length >= 66 ? `0x${sig.slice(26, 66)}` : null);

const send = (res, status, json) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(json));

export async function startTxService() {
  const txs = new Map(); // safeTxHash → tx
  const calls = [];
  const { url } = await listen("tx-service mock", async (req, res) => {
    const u = new URL(req.url, "http://x");
    const body = req.method === "POST" ? await readJson(req) : null;
    calls.push(`${req.method} ${u.pathname}`);
    let m;
    if ((m = u.pathname.match(/^\/api\/v2\/safes\/(0x[0-9a-fA-F]{40})\/multisig-transactions\/?$/))) {
      const safe = m[1].toLowerCase();
      if (req.method === "POST") {
        const hash = body.contractTransactionHash;
        if (txs.has(hash)) return send(res, 422, { nonFieldErrors: ["Tx with safe-tx-hash already exists"] });
        txs.set(hash, {
          safe: m[1],
          safeTxHash: hash,
          nonce: Number(body.nonce),
          to: body.to,
          value: String(body.value),
          data: body.data ?? null,
          operation: body.operation,
          isExecuted: false,
          isSuccessful: null,
          transactionHash: null,
          executionDate: null,
          submissionDate: new Date().toISOString(),
          confirmationsRequired: null,
          proposer: body.sender,
          confirmations: body.signature
            ? [{ owner: body.sender, signature: body.signature, signatureType: "CONTRACT_SIGNATURE", submissionDate: new Date().toISOString() }]
            : [],
        });
        return send(res, 201, {});
      }
      const results = [...txs.values()].filter((t) => t.safe.toLowerCase() === safe && !t.isExecuted).sort((a, b) => a.nonce - b.nonce);
      return send(res, 200, { count: results.length, next: null, previous: null, results });
    }
    if ((m = u.pathname.match(/^\/api\/v1\/multisig-transactions\/(0x[0-9a-fA-F]{64})\/confirmations\/?$/)) && req.method === "POST") {
      const tx = txs.get(m[1]);
      if (!tx) return send(res, 404, { detail: "Not found." });
      tx.confirmations.push({ owner: ownerOf(body.signature), signature: body.signature, signatureType: "CONTRACT_SIGNATURE", submissionDate: new Date().toISOString() });
      return send(res, 201, {});
    }
    if ((m = u.pathname.match(/^\/api\/v2\/multisig-transactions\/(0x[0-9a-fA-F]{64})\/?$/))) {
      const tx = txs.get(m[1]);
      return tx ? send(res, 200, tx) : send(res, 404, { detail: "Not found." });
    }
    return send(res, 404, { detail: "Not found." });
  });
  /** A confirmation as Safe{Wallet} would post it for an EOA owner. */
  const addConfirmation = (safeTxHash, owner, signature) => {
    const tx = txs.get(safeTxHash);
    if (!tx) throw new Error(`tx service has no ${safeTxHash}`);
    tx.confirmations.push({ owner, signature, signatureType: "EOA", submissionDate: new Date().toISOString() });
  };
  return { url: `${url}/api`, txs, calls, addConfirmation };
}

export async function startMailSink() {
  const mails = [];
  const { url } = await listen("mail sink", async (req, res) => {
    const u = new URL(req.url, "http://x");
    if (req.method === "POST" && u.pathname === "/emails") {
      const body = await readJson(req);
      const id = randomUUID();
      mails.push({ id, to: [].concat(body.to ?? []), subject: body.subject ?? "", text: body.text ?? "", at: Date.now() });
      return send(res, 200, { id });
    }
    if (req.method === "POST" && u.pathname === "/emails/batch") {
      const body = await readJson(req);
      const data = (Array.isArray(body) ? body : []).map((m) => {
        const id = randomUUID();
        mails.push({ id, to: [].concat(m.to ?? []), subject: m.subject ?? "", text: m.text ?? "", at: Date.now() });
        return { id };
      });
      return send(res, 200, { data });
    }
    return send(res, 404, { name: "not_found", message: "not faked" });
  });
  return { url, mails };
}

/**
 * Throwaway certificate authority and one leaf certificate for `hosts`, so
 * the trap can answer HTTPS for those hosts locally (the app trusts the CA
 * through NODE_EXTRA_CA_CERTS). Used for the old code, whose RPC URL is
 * fixed to Alchemy: its requests land on the local fork instead.
 */
export function makeCerts(parent, hosts) {
  const dir = join(parent, `certs-${hosts[0]}`);
  mkdirSync(dir, { recursive: true });
  const o = (...a) => run("openssl", a, { cwd: dir });
  o("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-days", "2", "-subj", "/CN=lc-e2e throwaway CA");
  o("req", "-newkey", "rsa:2048", "-nodes", "-keyout", "leaf.key", "-out", "leaf.csr", "-subj", `/CN=${hosts[0]}`);
  writeFileSync(join(dir, "leaf.ext"), `subjectAltName=${hosts.map((h) => `DNS:${h}`).join(",")}\nextendedKeyUsage=serverAuth\n`);
  o("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "leaf.pem", "-days", "2", "-extfile", "leaf.ext");
  // SPKI hash of the leaf key: Chrome takes the certificate as valid with
  // --ignore-certificate-errors-spki-list (WebAuthn refuses pages with a certificate error).
  run("sh", ["-c", "openssl x509 -in leaf.pem -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64 -A > leaf.spki"], { cwd: dir });
  return {
    caFile: join(dir, "ca.pem"),
    key: readFileSync(join(dir, "leaf.key")),
    cert: readFileSync(join(dir, "leaf.pem")),
    spki: readFileSync(join(dir, "leaf.spki"), "utf8").trim(),
  };
}

/**
 * Refuses every proxied request and CONNECT tunnel and records the target,
 * except CONNECTs to an intercepted host (`intercept`: host → local JSON-RPC
 * URL), which are answered with the throwaway certificate and forwarded.
 */
export async function startEgressTrap({ intercept = {}, certs = null } = {}) {
  const attempts = new Map();
  const note = (host) => attempts.set(host, (attempts.get(host) ?? 0) + 1);
  const forwarder = createHttpsServer(certs ? { key: certs.key, cert: certs.cert } : {}, (req, res) => {
    const base = new URL(intercept[String(req.headers.host ?? "").split(":")[0]]);
    // The local servers answer on any path (the RPC proxy) or on the real API paths (the CoW fake).
    const up = httpRequest({ host: base.hostname, port: Number(base.port), method: req.method, path: req.url, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.rawHeaders);
      r.pipe(res);
    });
    up.on("error", (e) => res.writeHead(502).end(String(e)));
    req.pipe(up);
  });
  const { server, url } = await listen("egress trap", (req, res) => {
    try {
      note(new URL(req.url).host);
    } catch {
      note(String(req.headers.host ?? "?"));
    }
    res.writeHead(403, { "content-type": "text/plain" }).end("blocked by the local e2e harness");
  });
  server.on("connect", (req, socket) => {
    const host = String(req.url).split(":")[0];
    if (certs && intercept[host]) {
      note(`${req.url} (answered locally)`);
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.on("error", () => {});
      forwarder.emit("connection", socket);
      return;
    }
    note(String(req.url));
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  return { url, attempts };
}

/**
 * The browser's proxy: https://localhost and https://<sub>.localhost on the
 * default port are answered with the throwaway certificate and forwarded
 * to the app (`target().port`), so the browser sees the origins production
 * has (https, no port: the app refuses to hand a session to anything else).
 * Every other host is refused and recorded in `attempts`.
 */
export async function startFrontProxy({ certs, target, attempts, extra = {}, apex = "localhost" }) {
  // `extra`: other https hosts answered locally (host → local http base URL), e.g. the CoW API fake.
  // `apex`: the app's domain; the apex and its first-level subdomains go to the app.
  const apexRe = new RegExp(`^([a-z0-9-]+\\.)?${apex.replace(/\./g, "\\.")}$`);
  const isOurs = (host) => apexRe.test(host) || Boolean(extra[host]);
  const forward = (req, res) => {
    const host = String(req.headers.host ?? "").split(":")[0];
    const port = extra[host] ? Number(new URL(extra[host]).port) : target().port;
    // The app listens on "localhost" (see app.mjs); an `extra` host goes to its own URL's host name.
    const up = httpRequest(
      { host: extra[host] ? new URL(extra[host]).hostname : "localhost", port, method: req.method, path: req.url, headers: req.headers },
      (r) => {
        res.writeHead(r.statusCode, r.rawHeaders);
        r.pipe(res);
      },
    );
    up.on("error", (e) => {
      res.writeHead(502, { "content-type": "text/plain" }).end(`app unreachable: ${e.message}`);
    });
    req.pipe(up);
  };
  // A real TLS server fed with the tunnelled sockets (the usual local MITM set-up).
  const inner = createHttpsServer({ key: certs.key, cert: certs.cert }, forward);
  // Let Chrome close idle tunnels first: a server-side close of a socket Chrome is about to reuse loses the request.
  inner.keepAliveTimeout = 600_000;
  inner.headersTimeout = 610_000;
  inner.requestTimeout = 0;
  inner.on("tlsClientError", () => {});
  const { server, url } = await listen("front proxy", (req, res) => {
    // Plain http through the proxy: absolute URL in the request line.
    let u;
    try {
      u = new URL(req.url);
    } catch {
      return res.writeHead(400).end();
    }
    if (!isOurs(u.hostname)) {
      attempts.set(`chrome:${u.host}`, (attempts.get(`chrome:${u.host}`) ?? 0) + 1);
      return res.writeHead(403).end("blocked by the local e2e harness");
    }
    req.url = `${u.pathname}${u.search}`;
    forward(req, res);
  });
  server.on("connect", (req, socket) => {
    const [host, port] = String(req.url).split(":");
    if (isOurs(host) && (port === "443" || !port)) {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      socket.on("error", () => {});
      inner.emit("connection", socket);
      return;
    }
    attempts.set(`chrome:${req.url}`, (attempts.get(`chrome:${req.url}`) ?? 0) + 1);
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
  });
  onCleanup("front proxy inner", () => inner.closeAllConnections?.());
  return { url };
}
