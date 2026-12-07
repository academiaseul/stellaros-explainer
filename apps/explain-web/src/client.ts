/**
 * Fully client-side Explainer for static hosting (e.g. Vercel). The transaction is decoded in the
 * visitor's browser by the open-source Explainer; nothing is sent to any server.
 * Untrusted values (memos, asset codes, data entries) are only ever inserted as text.
 */
import { Networks } from '@stellar/stellar-sdk';
import { explain, explanationHash, type Explanation, type NetworkName } from '@stellaros/explainer';

const PASSPHRASE_TO_NETWORK: Record<string, NetworkName> = {
  [Networks.PUBLIC]: 'mainnet',
  [Networks.TESTNET]: 'testnet',
};

const $ = (id: string) => document.getElementById(id)!;
function el(tag: string, attrs: Record<string, string> = {}, ...kids: (Node | string)[]): HTMLElement {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) k === 'class' ? (n.className = v) : n.setAttribute(k, v);
  for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(k));
  return n;
}

/** Raw XDR, or a SEP-7 "web+stellar:tx?xdr=…" link (callback and other parameters are ignored). */
export function parseInput(text: string, selected: NetworkName): { xdr: string; network: NetworkName } {
  const t = text.trim();
  if (!t) throw new Error('Paste a transaction XDR or a SEP-7 link.');
  if (t.toLowerCase().startsWith('web+stellar:')) {
    const [op, query = ''] = t.slice('web+stellar:'.length).split('?', 2) as [string, string?];
    if (op !== 'tx') throw new Error('Only SEP-7 "tx" links are supported.');
    const q = new URLSearchParams(query);
    const xdr = q.get('xdr');
    if (!xdr) throw new Error('The SEP-7 link has no xdr parameter.');
    const pass = q.get('network_passphrase');
    const network = pass ? PASSPHRASE_TO_NETWORK[pass] : 'mainnet';
    if (!network) throw new Error('The SEP-7 link names an unknown network.');
    return { xdr, network };
  }
  return { xdr: t, network: selected };
}

function render(e: Explanation) {
  const dangers = e.warnings.filter((w) => w.severity === 'danger');
  const verdict = $('verdict');
  if (e.completeness === 'partial' || dangers.length) {
    verdict.className = 'verdict block';
    verdict.textContent = e.completeness === 'partial' ? 'Not fully explained: do not sign without independent verification.' : `${dangers.length} serious warning${dangers.length === 1 ? '' : 's'}: read them before signing.`;
  } else if (e.warnings.some((w) => w.severity === 'caution')) {
    verdict.className = 'verdict review';
    verdict.textContent = 'Fully explained, with points to check.';
  } else {
    verdict.className = 'verdict clear';
    verdict.textContent = 'Fully explained. No warnings from the checks this tool can run without account context.';
  }

  const warnings = $('warnings');
  warnings.replaceChildren();
  if (!e.warnings.length) warnings.append(el('p', { class: 'hint' }, 'None.'));
  for (const w of e.warnings)
    warnings.append(
      el('div', { class: `warn ${w.severity}` }, el('strong', {}, w.severity === 'danger' ? 'Danger' : w.severity === 'caution' ? 'Check' : 'Note'), ' ', w.opIndex !== undefined ? `(operation ${w.opIndex + 1}) ` : '', w.message, ' ', el('code', {}, w.code)),
    );

  const ops = $('ops');
  ops.replaceChildren();
  for (const op of e.operations) {
    const badges = [el('span', { class: `badge ${op.threshold === 'high' ? 'high' : ''}` }, `${op.threshold} threshold`)];
    if (!op.fullyExplained) badges.push(el('span', { class: 'badge partial' }, 'partially explained'));
    ops.append(el('li', {}, ...badges, op.summary));
  }

  const kv = (dl: HTMLElement, k: string, v: string) => dl.append(el('dt', {}, k), el('dd', {}, v));
  const th = $('thresholds');
  th.replaceChildren();
  for (const t of e.thresholds) kv(th, t.account, `${t.required} threshold${t.via === 'soroban_auth' ? ' (signs a contract authorisation entry)' : ''}`);

  const env = $('envelope');
  env.replaceChildren();
  kv(env, 'Network', e.network);
  kv(env, 'Transaction hash', e.txHash);
  kv(env, 'Type', e.envelope.kind === 'fee_bump' ? 'fee-bump (another account pays the fee)' : 'transaction');
  kv(env, 'Source account', e.envelope.source.address);
  if (e.envelope.feeSource) kv(env, 'Fee paid by', e.envelope.feeSource.address);
  kv(env, 'Maximum fee', `${e.envelope.maxFee.xlm} XLM`);
  kv(env, 'Sequence number', e.envelope.sequence);
  kv(env, 'Memo', e.envelope.memo.type === 'none' ? 'none' : `${e.envelope.memo.type}: ${e.envelope.memo.value}`);
  kv(env, 'Valid until', e.envelope.preconditions.maxTime ?? 'never expires');
  if (e.envelope.preconditions.minSeqNum) kv(env, 'Minimum account sequence', e.envelope.preconditions.minSeqNum);
  kv(env, 'Signatures attached', String(e.envelope.signatureCount));
  kv(env, 'Explanation hash', explanationHash(e));
  $('raw').textContent = JSON.stringify(e, null, 2);
  $('result').hidden = false;
}

function go() {
  const error = $('error');
  error.hidden = true;
  try {
    const { xdr, network } = parseInput(($('input') as HTMLTextAreaElement).value, ($('network') as HTMLSelectElement).value as NetworkName);
    if (network !== ($('network') as HTMLSelectElement).value) ($('network') as HTMLSelectElement).value = network;
    render(explain({ xdr, network }));
  } catch (err) {
    $('result').hidden = true;
    error.textContent = (err as Error).message.startsWith('not a valid') ? `Could not read that transaction for ${($('network') as HTMLSelectElement).value}: ${(err as Error).message}` : (err as Error).message;
    error.hidden = false;
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('DOMContentLoaded', () => {
    $('go').addEventListener('click', go);
    $('input').addEventListener('keydown', (ev) => {
      const k = ev as KeyboardEvent;
      if ((k.ctrlKey || k.metaKey) && k.key === 'Enter') go();
    });
    $('example').addEventListener('click', (ev) => {
      ev.preventDefault();
      ($('input') as HTMLTextAreaElement).value = ($('example') as HTMLElement).dataset.xdr ?? '';
      ($('network') as HTMLSelectElement).value = 'testnet';
      go();
    });
  });
}
