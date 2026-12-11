/**
 * Soroban (smart contract) decoding.
 *
 * What we can state with certainty:
 * - which contract and function a transaction calls, with decoded arguments;
 * - the full tree of calls each authorisation entry approves (signing an entry approves every
 *   call beneath it);
 * - for the Stellar Asset Contract (SAC) of a known asset, what transfer/approve/admin calls do;
 * - for contracts with the published Trustless Work escrow interface, what the call asks the
 *   escrow to do (trustless-work.ts), with a warning that the contract's code is not verified.
 *
 * A call is explained only together with what its signers authorise: every authorisation entry
 * must be exactly the operation's own call, with nothing beneath it except the calls the real
 * contract makes on the signer's behalf, or exactly one of those calls on its own (another
 * address authorising only its part). Anything more is a danger warning, because the called
 * contract could use it for something the summary does not say.
 *
 * Anything else is "partial": we show what we decoded; callers should block signing.
 */
import { Address, Asset, scValToNative, type Transaction } from '@stellar/stellar-sdk';
import { formatClassic } from '@stellaros/money';
import { trustlessWorkCall, type EscrowTerms, type ExpectedSubCall, type TrustlessWorkCall } from './trustless-work.js';
import type { AssetSnapshot, AssetView, ThresholdLevel, Warning } from './types.js';

export type SacMap = Map<string, AssetView>;

/**
 * Contract IDs of the Stellar Asset Contracts we can name: native XLM, any asset in context, and
 * any asset named by the transaction's own footprint (see footprintAssets).
 */
export function sacRegistry(passphrase: string, assets: AssetSnapshot[] = [], footprint: { code: string; issuer: string }[] = []): SacMap {
  const map: SacMap = new Map([[Asset.native().contractId(passphrase), { kind: 'native', code: 'XLM' } as AssetView]]);
  for (const a of [...assets, ...footprint]) {
    try {
      const id = new Asset(a.code, a.issuer).contractId(passphrase);
      if (!map.has(id)) map.set(id, { kind: 'classic', code: a.code, issuer: a.issuer });
    } catch {
      // malformed asset: ignore, it simply stays unnamed
    }
  }
  return map;
}

/**
 * Classic assets named by trustline keys in the transaction's Soroban footprint (the ledger
 * entries it declares it will read or write). A Stellar Asset Contract's ID is a hash of its
 * asset, so when a called contract's ID equals the SAC ID of one of these assets, the
 * transaction's own bytes prove which token it is: no account context or network access needed.
 */
export function footprintAssets(tx: Transaction): { code: string; issuer: string }[] {
  type Footprint = { readOnly?: unknown[]; readWrite?: unknown[] };
  const envelope = tx.toEnvelope() as unknown as { v1?: { tx?: { ext?: { sorobanData?: { resources?: { footprint?: Footprint } } } } } };
  const fp = envelope.v1?.tx?.ext?.sorobanData?.resources?.footprint;
  if (!fp) return [];
  const found = new Map<string, { code: string; issuer: string }>();
  for (const key of [...(fp.readOnly ?? []), ...(fp.readWrite ?? [])]) {
    const asset = (key as { trustLine?: { asset?: unknown } } | null)?.trustLine?.asset;
    if (!asset) continue;
    try {
      const a = Asset.fromOperation(asset as Parameters<typeof Asset.fromOperation>[0]);
      const issuer = a.getIssuer();
      if (!a.isNative() && issuer) found.set(`${a.getCode()}:${issuer}`, { code: a.getCode(), issuer });
    } catch {
      // pool-share trustlines and malformed keys name no asset
    }
  }
  return [...found.values()];
}

export interface InvocationView {
  depth: number;
  kind: 'call' | 'create_contract' | 'other';
  contract?: string;
  function?: string;
  args?: unknown[];
  /** Set when the contract is a known Stellar Asset Contract. */
  sacAsset?: AssetView;
  /**
   * Set when the call matches a published contract interface. The contract's code is not
   * verified offline: an explanation carrying this also carries a warning to check the contract ID.
   */
  protocol?: { name: 'trustless_work_escrow'; variant: string };
  /** Escrow terms carried by a Trustless Work call (initialise, fund, update, deploy). */
  escrow?: EscrowTerms;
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
  /** Classic assets named in the call or its authorisations, for the caller's asset checks. */
  assets: AssetView[];
}

type Warn = (code: string, severity: Warning['severity'], message: string) => void;

export function explainHostFunction(
  op: { func: unknown; auth?: unknown[] },
  sacs: SacMap,
  warn: Warn,
  passphrase?: string,
): SorobanOpResult {
  const func = op.func as { type: string; invokeContract?: XdrContractFn };
  const rawAuth = (op.auth ?? []) as XdrAuthEntry[];
  const authEntries = rawAuth.map((e) => authEntryView(e, sacs, passphrase));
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
      assets: [],
    };
  }

  const call = func.invokeContract;
  const { view: root, tw } = describeCall(call, sacs, 0, passphrase);
  if (root.sacAsset && root.meaning && /allowance/.test(root.meaning))
    warn('TOKEN_ALLOWANCE', 'danger', `${root.meaning}. The spender can later pull funds without asking again.`);
  if (root.sacAsset && root.function && ['mint', 'clawback', 'set_admin', 'set_authorized'].includes(root.function))
    warn('ASSET_ADMIN_ACTION', 'caution', `Issuer/admin action on ${root.sacAsset.kind === 'classic' ? root.sacAsset.code : 'XLM'}: ${root.meaning ?? root.function}.`);
  if (root.protocol && root.contract)
    warn(
      'CONTRACT_INTERFACE_ONLY',
      'caution',
      `Contract ${root.contract} is called with the Trustless Work escrow interface (${root.protocol.variant}). Offline, this page cannot confirm that it runs Trustless Work's code: check that ${root.contract} is the ${root.function?.startsWith('tw_new_') ? 'Trustless Work deployer' : 'escrow'} you expect.`,
    );
  for (const w of tw?.warnings ?? []) warn(w.code, w.severity, w.message);

  // What an authorisation entry may hold for an understood call: the call itself, and beneath it
  // only what the real contract asks the signer for (the Stellar Asset Contract asks for nothing more).
  // Another address may authorise its own part of the call in an entry that starts there.
  const allowed: ExpectedSubCall[] | undefined = !root.understood ? undefined : root.sacAsset ? [] : tw?.authorises;
  const alone = tw?.separately ?? [];
  const fits = (e: XdrAuthEntry) => (allowed ? entryMatches(e.rootInvocation, call, allowed) : false) || alone.some((x) => subMatches(e.rootInvocation, x));
  const beyond = allowed ? rawAuth.flatMap((e, i) => (fits(e) ? [] : [i])) : [];
  for (const i of beyond) {
    const e = authEntries[i];
    if (!e) continue;
    const who = e.credentials.kind === 'address' ? e.credentials.address : "the transaction's source account";
    const calls = e.invocations.map((v) =>
      v.meaning ?? (v.kind === 'call' ? `function "${v.function}" on contract ${v.contract}` : v.kind === 'create_contract' ? 'deploying a contract' : 'something this Explainer cannot read'),
    );
    const shown = `${calls.slice(0, 6).join('; ')}${calls.length > 6 ? `; and ${calls.length - 6} more` : ''}`;
    warn(
      'AUTH_BEYOND_CALL',
      'danger',
      `Authorisation entry ${i + 1} (${who}) approves more than the call described here: ${shown}. Signing it lets the contract this transaction calls use that approval.`,
    );
  }

  const assets = new Map<string, AssetView>();
  const addAsset = (a: AssetView | undefined) => {
    if (a?.kind === 'classic') assets.set(`${a.code}:${a.issuer}`, a);
  };
  addAsset(root.sacAsset);
  for (const e of authEntries) for (const v of e.invocations) addAsset(v.sacAsset);
  if (root.escrow) addAsset(sacs.get(root.escrow.token));

  const fullyExplained = root.understood && authUnderstood && beyond.length === 0;
  // An entry that approves more is explained by AUTH_BEYOND_CALL above.
  if (!root.understood || !authUnderstood)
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
      ...(root.protocol ? { protocol: root.protocol } : {}),
      ...(root.escrow ? { escrow: root.escrow } : {}),
      auth: authEntries,
    },
    fullyExplained,
    authAddresses,
    assets: [...assets.values()],
  };
}

/** Exact comparison of XDR values: the SDK's JSON form of XDR keeps every type tag. */
function sameXdr(a: unknown, b: unknown): boolean {
  try {
    const ja = JSON.stringify(a);
    return ja !== undefined && ja === JSON.stringify(b);
  } catch {
    return false;
  }
}

/**
 * The entry approves exactly `call` and, beneath it, only calls from `allowed`, in order, each at
 * most once. Approving fewer can only make the transaction fail.
 */
function entryMatches(node: XdrInvocation, call: XdrContractFn, allowed: ExpectedSubCall[]): boolean {
  const fn = node.function.contractFn;
  if (node.function.type !== 'sorobanAuthorizedFunctionTypeContractFn' || !fn || !sameXdr(fn, call)) return false;
  let next = 0;
  for (const sub of node.subInvocations ?? []) {
    while (next < allowed.length && !subMatches(sub, allowed[next] as ExpectedSubCall)) next++;
    if (next === allowed.length) return false;
    next++;
  }
  return true;
}

function subMatches(node: XdrInvocation | undefined, expected: ExpectedSubCall): boolean {
  const fn = node?.function.contractFn;
  if (!node || node.function.type !== 'sorobanAuthorizedFunctionTypeContractFn' || !fn || (node.subInvocations ?? []).length > 0) return false;
  if (Address.fromScAddress(fn.contractAddress).toString() !== expected.contract) return false;
  return String(fn.functionName) === expected.fn && sameXdr(fn.args, expected.args);
}

function authEntryView(entry: XdrAuthEntry, sacs: SacMap, passphrase?: string): AuthEntryView {
  const invocations: InvocationView[] = [];
  walk(entry.rootInvocation, 0, invocations, sacs, passphrase);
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

function walk(node: XdrInvocation, depth: number, out: InvocationView[], sacs: SacMap, passphrase?: string): void {
  if (node.function.type === 'sorobanAuthorizedFunctionTypeContractFn' && node.function.contractFn) {
    out.push(describeCall(node.function.contractFn, sacs, depth, passphrase).view);
  } else if (/CreateContract/i.test(node.function.type)) {
    out.push({ depth, kind: 'create_contract', understood: false, meaning: 'Deploy a new contract' });
  } else {
    out.push({ depth, kind: 'other', understood: false });
  }
  for (const sub of node.subInvocations ?? []) walk(sub, depth + 1, out, sacs, passphrase);
}

/** `tw` is set when the call matches the Trustless Work escrow interface. */
function describeCall(call: XdrContractFn, sacs: SacMap, depth: number, passphrase?: string): { view: InvocationView; tw?: TrustlessWorkCall } {
  const contract = Address.fromScAddress(call.contractAddress).toString();
  const fn = String(call.functionName);
  const native = call.args.map(nativeArg);
  const args = native.map(jsonSafe);
  const sacAsset = sacs.get(contract);
  const view: InvocationView = { depth, kind: 'call', contract, function: fn, args, understood: false };
  if (!sacAsset) {
    const tw = trustlessWorkCall(contract, fn, native, sacs, { raw: call.args, passphrase });
    if (!tw) return { view };
    view.protocol = { name: 'trustless_work_escrow', variant: tw.variant };
    if (tw.escrow) view.escrow = tw.escrow;
    view.meaning = tw.meaning;
    view.understood = true;
    return { view, tw };
  }
  view.sacAsset = sacAsset;
  const meaning = sacMeaning(fn, native, sacAsset);
  if (meaning) {
    view.meaning = meaning;
    view.understood = true;
  }
  return { view };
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
