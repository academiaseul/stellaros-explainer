/**
 * Soroban (smart contract) decoding.
 *
 * What we can state with certainty:
 * - which contract and function a transaction calls, with decoded arguments;
 * - the full tree of calls each authorisation entry approves (signing an entry approves every
 *   call beneath it);
 * - for the Stellar Asset Contract (SAC) of a known asset, what transfer/approve/admin calls do.
 *
 * Anything else is "partial": we show what we decoded; callers should block signing.
 */
import { Address, Asset, scValToNative } from '@stellar/stellar-sdk';
import { formatClassic } from '@stellaros/money';
import type { AssetSnapshot, AssetView, ThresholdLevel, Warning } from './types.js';

export type SacMap = Map<string, AssetView>;

/** Contract IDs of the Stellar Asset Contracts we can name: native XLM, plus any asset in context. */
export function sacRegistry(passphrase: string, assets: AssetSnapshot[] = []): SacMap {
  const map: SacMap = new Map([[Asset.native().contractId(passphrase), { kind: 'native', code: 'XLM' } as AssetView]]);
  for (const a of assets) {
    try {
      map.set(new Asset(a.code, a.issuer).contractId(passphrase), { kind: 'classic', code: a.code, issuer: a.issuer });
    } catch {
      // malformed asset in context: ignore, it simply stays unnamed
    }
  }
  return map;
}

export interface InvocationView {
  depth: number;
  kind: 'call' | 'create_contract' | 'other';
  contract?: string;
  function?: string;
  args?: unknown[];
  /** Set when the contract is a known Stellar Asset Contract. */
  sacAsset?: AssetView;
  /** Plain-language meaning, when known. */
  meaning?: string;
  understood: boolean;
}

export interface AuthEntryView {
  credentials:
    | { kind: 'source_account' }
    | { kind: 'address'; address: string; nonce: string; expirationLedger: number; signed: boolean };
  invocations: InvocationView[];
}

interface XdrContractFn {
  contractAddress: Parameters<typeof Address.fromScAddress>[0];
  functionName: unknown;
  args: unknown[];
}
interface XdrInvocation {
  function: { type: string; contractFn?: XdrContractFn };
  subInvocations: XdrInvocation[];
}
interface XdrAuthEntry {
  credentials: {
    type: string;
    address?: { address: Parameters<typeof Address.fromScAddress>[0]; nonce: unknown; signatureExpirationLedger: number; signature: { type?: string } };
  };
  rootInvocation: XdrInvocation;
}

export interface SorobanOpResult {
  threshold: ThresholdLevel;
  summary: string;
  fields: Record<string, unknown>;
  fullyExplained: boolean;
  /** Addresses whose own signatures (on auth entries, not the envelope) are required. */
  authAddresses: string[];
}

type Warn = (code: string, severity: Warning['severity'], message: string) => void;

export function explainHostFunction(
  op: { func: unknown; auth?: unknown[] },
  sacs: SacMap,
  warn: Warn,
): SorobanOpResult {
  const func = op.func as { type: string; invokeContract?: XdrContractFn };
  const authEntries = ((op.auth ?? []) as XdrAuthEntry[]).map((e) => authEntryView(e, sacs));
  const authAddresses = authEntries.flatMap((e) => (e.credentials.kind === 'address' ? [e.credentials.address] : []));
  const authUnderstood = authEntries.every((e) => e.invocations.every((i) => i.understood));

  for (const e of authEntries) {
    if (e.credentials.kind !== 'address') continue;
    const c = e.credentials;
    if (c.address.startsWith('C'))
      warn('CONTRACT_ACCOUNT_AUTH', 'info', `Contract account ${c.address} must authorise this under its own rules (until ledger ${c.expirationLedger}).`);
    else warn('SOROBAN_AUTH_SIGNATURE', 'info', `${c.address} must separately sign an authorisation entry (valid until ledger ${c.expirationLedger})${c.signed ? '; it is already signed' : ''}.`);
  }

  if (func.type !== 'hostFunctionTypeInvokeContract' || !func.invokeContract) {
    warn('SOROBAN_DEPLOY', 'caution', `Soroban host function "${func.type}" (upload or deploy contract code). Verify the code hash independently.`);
    return {
      threshold: 'medium',
      summary: `Soroban host function "${func.type}" with ${authEntries.length} authorisation entr${authEntries.length === 1 ? 'y' : 'ies'}.`,
      fields: { kind: func.type, auth: authEntries },
      fullyExplained: false,
      authAddresses,
    };
  }

  const root = describeCall(func.invokeContract, sacs, 0);
  if (root.meaning && /allowance/.test(root.meaning))
    warn('TOKEN_ALLOWANCE', 'danger', `${root.meaning}. The spender can later pull funds without asking again.`);
  if (root.sacAsset && root.function && ['mint', 'clawback', 'set_admin', 'set_authorized'].includes(root.function))
    warn('ASSET_ADMIN_ACTION', 'caution', `Issuer/admin action on ${root.sacAsset.kind === 'classic' ? root.sacAsset.code : 'XLM'}: ${root.meaning ?? root.function}.`);

  const fullyExplained = root.understood && authUnderstood;
  if (!fullyExplained)
    warn('SOROBAN_CALL', 'caution', `Calls "${root.function}" on contract ${root.contract}. This contract or part of its authorisation tree is not one the Explainer can fully interpret.`);

  return {
    threshold: 'medium',
    summary:
      root.meaning ??
      `Call function "${root.function}" on contract ${root.contract} with ${root.args?.length ?? 0} argument(s); carries ${authEntries.length} authorisation entr${authEntries.length === 1 ? 'y' : 'ies'}.`,
    fields: {
      kind: 'invoke_contract',
      contract: root.contract,
      function: root.function,
      args: root.args,
      ...(root.sacAsset ? { sacAsset: root.sacAsset } : {}),
      auth: authEntries,
    },
    fullyExplained,
    authAddresses,
  };
}

function authEntryView(entry: XdrAuthEntry, sacs: SacMap): AuthEntryView {
  const invocations: InvocationView[] = [];
  walk(entry.rootInvocation, 0, invocations, sacs);
  const c = entry.credentials;
  if (c.type === 'sorobanCredentialsAddress' && c.address) {
    return {
      credentials: {
        kind: 'address',
        address: Address.fromScAddress(c.address.address).toString(),
        nonce: String(c.address.nonce),
        expirationLedger: Number(c.address.signatureExpirationLedger),
        signed: c.address.signature?.type !== undefined && c.address.signature.type !== 'scvVoid',
      },
      invocations,
    };
  }
  return { credentials: { kind: 'source_account' }, invocations };
}

function walk(node: XdrInvocation, depth: number, out: InvocationView[], sacs: SacMap): void {
  if (node.function.type === 'sorobanAuthorizedFunctionTypeContractFn' && node.function.contractFn) {
    out.push(describeCall(node.function.contractFn, sacs, depth));
  } else if (/CreateContract/i.test(node.function.type)) {
    out.push({ depth, kind: 'create_contract', understood: false, meaning: 'Deploy a new contract' });
  } else {
    out.push({ depth, kind: 'other', understood: false });
  }
  for (const sub of node.subInvocations ?? []) walk(sub, depth + 1, out, sacs);
}

function describeCall(call: XdrContractFn, sacs: SacMap, depth: number): InvocationView {
  const contract = Address.fromScAddress(call.contractAddress).toString();
  const fn = String(call.functionName);
  const native = call.args.map(nativeArg);
  const args = native.map(jsonSafe);
  const sacAsset = sacs.get(contract);
  const view: InvocationView = { depth, kind: 'call', contract, function: fn, args, understood: false };
  if (!sacAsset) return view;
  view.sacAsset = sacAsset;
  const meaning = sacMeaning(fn, native, sacAsset);
  if (meaning) {
    view.meaning = meaning;
    view.understood = true;
  }
  return view;
}

/**
 * SEP-41 token interface plus the Stellar Asset Contract admin functions. SAC amounts use the
 * classic asset's 7 decimals.
 */
function sacMeaning(fn: string, a: unknown[], asset: AssetView): string | undefined {
  const label = asset.kind === 'classic' ? `${asset.code} (issuer ${asset.issuer})` : 'XLM';
  const amt = (v: unknown) => (typeof v === 'bigint' ? formatClassic(v) : undefined);
  const addr = (v: unknown) => (typeof v === 'string' && /^[GCM][A-Z2-7]{55,68}$/.test(v) ? v : undefined);
  switch (fn) {
    case 'transfer':
      if (a.length === 3 && addr(a[0]) && addr(a[1]) && amt(a[2])) return `Transfer ${amt(a[2])} ${label} from ${a[0]} to ${a[1]} (token contract)`;
      return undefined;
    case 'transfer_from':
      if (a.length === 4 && addr(a[0]) && addr(a[1]) && addr(a[2]) && amt(a[3]))
        return `${a[0]} moves ${amt(a[3])} ${label} from ${a[1]} to ${a[2]} using an allowance`;
      return undefined;
    case 'approve':
      if (a.length === 4 && addr(a[0]) && addr(a[1]) && amt(a[2]))
        return `${a[0]} grants ${a[1]} an allowance to spend up to ${amt(a[2])} ${label} until ledger ${String(a[3])}`;
      return undefined;
    case 'burn':
      if (a.length === 2 && addr(a[0]) && amt(a[1])) return `Burn (destroy) ${amt(a[1])} ${label} held by ${a[0]}`;
      return undefined;
    case 'burn_from':
      if (a.length === 3 && addr(a[0]) && addr(a[1]) && amt(a[2])) return `${a[0]} burns ${amt(a[2])} ${label} from ${a[1]} using an allowance`;
      return undefined;
    case 'mint':
      if (a.length === 2 && addr(a[0]) && amt(a[1])) return `Issuer mints ${amt(a[1])} ${label} to ${a[0]}`;
      return undefined;
    case 'clawback':
      if (a.length === 2 && addr(a[0]) && amt(a[1])) return `Issuer claws back ${amt(a[1])} ${label} from ${a[0]}`;
      return undefined;
    case 'set_admin':
      if (a.length === 1 && addr(a[0])) return `Change the admin of the ${label} token contract to ${a[0]}`;
      return undefined;
    case 'set_authorized':
      if (a.length === 2 && addr(a[0]) && typeof a[1] === 'boolean') return `${a[1] ? 'Authorise' : 'Deauthorise'} ${a[0]} to hold ${label}`;
      return undefined;
    case 'balance':
    case 'allowance':
    case 'decimals':
    case 'name':
    case 'symbol':
      return `Read-only token query "${fn}" on ${label}`;
    default:
      return undefined;
  }
}

function nativeArg(v: unknown): unknown {
  try {
    return scValToNative(v as Parameters<typeof scValToNative>[0]);
  } catch {
    return { undecodable: true };
  }
}

/** Make decoded ScVal values JSON-safe and deterministic. */
export function jsonSafe(v: unknown): unknown {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return `0x${Buffer.from(v).toString('hex')}`;
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, val]) => [String(jsonSafe(k)), jsonSafe(val)]));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, val]) => [k, jsonSafe(val)]));
  return v;
}
