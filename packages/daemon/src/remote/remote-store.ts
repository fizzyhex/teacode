import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFileAtomic } from "../auth/tokens.ts";

/** One `tailscale serve|funnel` handler teacode created. */
export interface RemoteRecord {
  kind: "serve" | "funnel";
  /** The node's DNS name when we configured it. */
  dnsName: string;
  httpsPort: number;
  /** Where it proxies to, e.g. http://127.0.0.1:4789. */
  target: string;
  createdAt: string;
  /** Funnel only: the shared session. */
  sessionId?: string;
}

interface RemoteFile {
  serve?: RemoteRecord;
  share?: RemoteRecord;
}

/**
 * `<TEACODE_HOME>/remote.json`: exactly what teacode configured in Tailscale,
 * so we only ever remove our own handlers (after a crash too).
 */
export class RemoteStore {
  readonly path: string;

  constructor(home: string) {
    this.path = join(home, "remote.json");
  }

  read(): RemoteFile {
    try {
      const raw = JSON.parse(readFileSync(this.path, "utf8")) as RemoteFile;
      return {
        serve: validRecord(raw.serve, "serve"),
        share: validRecord(raw.share, "funnel"),
      };
    } catch {
      return {};
    }
  }

  set(slot: keyof RemoteFile, record: RemoteRecord | undefined): void {
    const data = this.read();
    data[slot] = record;
    if (!data.serve && !data.share) {
      if (existsSync(this.path)) rmSync(this.path, { force: true });
      return;
    }
    writePrivateFileAtomic(this.path, `${JSON.stringify(data, null, 2)}\n`);
  }
}

function validRecord(r: unknown, kind: RemoteRecord["kind"]): RemoteRecord | undefined {
  if (!r || typeof r !== "object") return undefined;
  const rec = r as RemoteRecord;
  if (rec.kind !== kind || typeof rec.dnsName !== "string" || typeof rec.target !== "string") return undefined;
  if (!Number.isInteger(rec.httpsPort) || rec.httpsPort <= 0 || rec.httpsPort > 65535) return undefined;
  return rec;
}
