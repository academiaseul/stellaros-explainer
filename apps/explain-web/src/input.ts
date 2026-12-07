/**
 * Accepts either raw base64 XDR or a SEP-7 transaction link
 * (web+stellar:tx?xdr=...&network_passphrase=...). We only read the XDR and network from a
 * SEP-7 link; the callback, origin_domain and signature parameters are ignored and never followed.
 */
const PASSPHRASE_TO_NETWORK: Record<string, string> = {
  'Public Global Stellar Network ; September 2015': 'mainnet',
  'Test SDF Network ; September 2015': 'testnet',
  'Standalone Network ; February 2017': 'local',
};
const NETWORKS = new Set(['mainnet', 'testnet', 'local']);

export class InputError extends Error {
  constructor(
    readonly code: 'BODY_TOO_LARGE' | 'BAD_JSON' | 'MISSING_XDR' | 'BAD_NETWORK' | 'UNSUPPORTED_SEP7',
    message: string,
  ) {
    super(message);
    this.name = 'InputError';
  }
}

export function parseInput(body: string): { xdr: string; network: string; fromSep7: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new InputError('BAD_JSON', 'body must be JSON: {"input": "<XDR or SEP-7 link>", "network": "mainnet|testnet"}');
  }
  const { input, network } = (parsed ?? {}) as { input?: unknown; network?: unknown };
  if (typeof input !== 'string' || input.trim() === '') throw new InputError('MISSING_XDR', 'paste a transaction XDR or a SEP-7 link');
  const text = input.trim();

  if (text.toLowerCase().startsWith('web+stellar:')) {
    const rest = text.slice('web+stellar:'.length);
    const [op, query = ''] = rest.split('?', 2) as [string, string?];
    if (op !== 'tx') throw new InputError('UNSUPPORTED_SEP7', `only SEP-7 "tx" links are supported (got "${op.slice(0, 20)}")`);
    const params = new URLSearchParams(query);
    const xdr = params.get('xdr');
    if (!xdr) throw new InputError('MISSING_XDR', 'the SEP-7 link has no xdr parameter');
    const passphrase = params.get('network_passphrase');
    const net = passphrase ? PASSPHRASE_TO_NETWORK[passphrase] : 'mainnet'; // SEP-7 default is the public network
    if (!net) throw new InputError('BAD_NETWORK', 'the SEP-7 link names an unknown network passphrase');
    return { xdr, network: net, fromSep7: true };
  }

  const net = typeof network === 'string' ? network : 'mainnet';
  if (!NETWORKS.has(net)) throw new InputError('BAD_NETWORK', 'network must be mainnet, testnet or local');
  return { xdr: text, network: net, fromSep7: false };
}
