/** Builders for fake-tailscale.ts state with a tailnet (Self, User and Peer maps). */

export interface FakeNode {
  ID: string;
  HostName: string;
  DNSName: string;
  OS?: string;
  Online?: boolean;
  UserID?: number;
  TailscaleIPs?: string[];
}

/** `tailscale status --json` of a running node with HTTPS on, owned by `userId`. */
export function selfStatus(dnsName: string, hostName: string, userId: number) {
  return {
    Version: "1.104.5",
    BackendState: "Running",
    CertDomains: [dnsName],
    Self: {
      ID: `self-${hostName}`,
      DNSName: `${dnsName}.`,
      HostName: hostName,
      OS: "windows",
      UserID: userId,
      TailscaleIPs: ["100.64.0.1"],
      Capabilities: ["https"],
      CapMap: { https: null },
    },
  };
}

/** A fake-tailscale state file body. */
export function fakeTailnetState(opts: {
  dnsName: string;
  hostName: string;
  userId: number;
  users: Record<string, string>;
  peers?: FakeNode[];
}) {
  return {
    status: selfStatus(opts.dnsName, opts.hostName, opts.userId),
    config: {},
    calls: [],
    users: opts.users,
    peers: (opts.peers ?? []).map((p) => ({ ...p, DNSName: `${p.DNSName}.` })),
  };
}
