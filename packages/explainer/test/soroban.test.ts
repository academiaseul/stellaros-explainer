import { describe, expect, it } from 'vitest';
import {
  Account,
  Address,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  xdr,
} from '@stellar/stellar-sdk';
import { explain, type ExplainContext } from '../src/index.js';

const kp = (n: number) => Keypair.fromRawEd25519Seed(Buffer.alloc(32, n));
const vault = kp(1);
const alice = kp(2);
const issuer = kp(4);
const NOW = 1_790_000_000;
const USDC = new Asset('USDC', issuer.publicKey());
const USDC_SAC = USDC.contractId(Networks.TESTNET);
const XLM_SAC = Asset.native().contractId(Networks.TESTNET);
const ctx: ExplainContext = { now: NOW, assets: [{ code: 'USDC', issuer: issuer.publicKey(), verified: true }] };

const addr = (s: string) => new Address(s).toScVal();
const i128 = (n: bigint) => nativeToScVal(n, { type: 'i128' });

function invocation(contract: string, fn: string, args: xdr.ScVal[], subs: xdr.SorobanAuthorizedInvocation[] = []) {
  return new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: fn, args }),
    ),
    subInvocations: subs,
  });
}

function sourceAuth(inv: xdr.SorobanAuthorizedInvocation) {
  return new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: inv });
}

function addressAuth(who: string, inv: xdr.SorobanAuthorizedInvocation) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(who).toScAddress(),
        nonce: xdr.Int64.fromString('42'),
        signatureExpirationLedger: 5000,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: inv,
  });
}

function call(contract: string, fn: string, args: xdr.ScVal[], auth: xdr.SorobanAuthorizationEntry[]) {
  const tx = new TransactionBuilder(new Account(vault.publicKey(), '1'), { fee: '100000', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract, function: fn, args, auth }))
    .setTimebounds(0, NOW + 600)
    .build();
  return explain({ xdr: tx.toXDR(), network: 'testnet', context: ctx });
}

const codes = (e: ReturnType<typeof explain>) => e.warnings.map((w) => w.code);

describe('Stellar Asset Contract calls', () => {
  it('fully explains a USDC transfer authorised by the transaction source', () => {
    const args = [addr(vault.publicKey()), addr(alice.publicKey()), i128(12_500_000n)];
    const e = call(USDC_SAC, 'transfer', args, [sourceAuth(invocation(USDC_SAC, 'transfer', args))]);
    expect(e.completeness).toBe('full');
    expect(e.operations[0]!.summary).toBe(
      `Transfer 1.25 USDC (issuer ${issuer.publicKey()}) from ${vault.publicKey()} to ${alice.publicKey()} (token contract)`,
    );
    expect(e.operations[0]!.fields.args).toEqual([vault.publicKey(), alice.publicKey(), '12500000']);
  });

  it('recognises the native XLM contract without any context', () => {
    const args = [addr(vault.publicKey()), addr(alice.publicKey()), i128(10_000_000n)];
    const e = call(XLM_SAC, 'transfer', args, [sourceAuth(invocation(XLM_SAC, 'transfer', args))]);
    expect(e.operations[0]!.summary).toContain('Transfer 1 XLM');
    expect(e.completeness).toBe('full');
  });

  it('requires a separate authorisation signature from another account', () => {
    const args = [addr(alice.publicKey()), addr(vault.publicKey()), i128(1n)];
    const e = call(USDC_SAC, 'transfer', args, [addressAuth(alice.publicKey(), invocation(USDC_SAC, 'transfer', args))]);
    expect(e.thresholds).toContainEqual({ account: alice.publicKey(), required: 'medium', via: 'soroban_auth' });
    expect(codes(e)).toContain('SOROBAN_AUTH_SIGNATURE');
    const auth = (e.operations[0]!.fields.auth as { credentials: Record<string, unknown> }[])[0]!;
    expect(auth.credentials).toMatchObject({ kind: 'address', address: alice.publicKey(), nonce: '42', expirationLedger: 5000, signed: false });
  });

  it('flags token allowances as dangerous', () => {
    const args = [addr(vault.publicKey()), addr(alice.publicKey()), i128(1_000_000_000n), nativeToScVal(9999, { type: 'u32' })];
    const e = call(USDC_SAC, 'approve', args, [sourceAuth(invocation(USDC_SAC, 'approve', args))]);
    expect(e.operations[0]!.summary).toContain('allowance to spend up to 100 USDC');
    expect(e.warnings[0]).toMatchObject({ code: 'TOKEN_ALLOWANCE', severity: 'danger' });
  });

  it('is partial when the authorisation tree reaches an unknown contract', () => {
    const unknown = 'CA3D5KRYM6CB7OWQ6TWYRR3Z4T7GNZLKERYNZGGA5SOAOPIFY6YQGAXE';
    const args = [addr(vault.publicKey()), addr(alice.publicKey()), i128(1n)];
    const e = call(USDC_SAC, 'transfer', args, [
      sourceAuth(invocation(USDC_SAC, 'transfer', args, [invocation(unknown, 'swap', [i128(5n)])])),
    ]);
    expect(e.completeness).toBe('partial');
    const inv = (e.operations[0]!.fields.auth as { invocations: { depth: number; contract: string; understood: boolean }[] }[])[0]!.invocations;
    expect(inv).toEqual([
      expect.objectContaining({ depth: 0, contract: USDC_SAC, understood: true }),
      expect.objectContaining({ depth: 1, contract: unknown, function: 'swap', understood: false }),
    ]);
  });

  it('marks issuer admin actions', () => {
    const e = call(USDC_SAC, 'clawback', [addr(alice.publicKey()), i128(5_000_000n)], []);
    expect(e.operations[0]!.summary).toBe(`Issuer claws back 0.5 USDC (issuer ${issuer.publicKey()}) from ${alice.publicKey()}`);
    expect(codes(e)).toContain('ASSET_ADMIN_ACTION');
  });
});
