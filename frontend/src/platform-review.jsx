import React, { useState } from 'react';
import { amount, api, cost, count, currencies, formatDate, useResource } from './api.js';
import { Ledger, Notice, Status } from './components.jsx';

export function PlatformReview({ session, onExit }) {
  const [walletId, setWalletId] = useState(session.walletIds[0] ?? '');
  const [cursors, setCursors] = useState([null]);
  const [withdrawalId, setWithdrawalId] = useState('');
  const [revision, setRevision] = useState(0);
  const [pending, setPending] = useState(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);
  const query = new URLSearchParams({ limit: 8 });
  if (cursors.at(-1)) query.set('after', cursors.at(-1));
  const path = walletId && '/platform/review/wallets/' + walletId;
  const snapshot = useResource(path && path + '/snapshot?' + query, session.token, revision);
  const audit = useResource(path && withdrawalId && path + '/withdrawals/' + withdrawalId + '/events', session.token, revision);
  const canApprove = walletId === session.payoutWalletId;

  async function decide(id, action) {
    setNotice(null);
    setBusy(true);
    try {
      const result = await api(path + '/withdrawals/' + id + '/decision', session.token, {
        method: 'POST', body: { action, ...(action === 'reject' && { reason }) },
      });
      const message = action === 'reject' ? 'Withdrawal rejected and credits refunded.'
        : result.dispatch === 'UNCERTAIN' || result.dispatch === 'SUBMITTING'
          ? 'Dispatch is unconfirmed. Ask the staging operator to recover the original provider reference.'
          : result.state === 'APPROVED' ? 'Provider confirmed the payout.'
          : result.state === 'REJECTED' ? 'Provider confirmed the reversal. Credits were refunded.'
          : action === 'approve' ? 'Payout submitted to the UPI sandbox.' : 'Provider status: ' + (result.providerStatus ?? 'pending') + '.';
      setNotice({ message });
      setPending(null);
      setReason('');
    } catch (error) {
      if (error.status === 401) onExit();
      else setNotice({ error: true, message: error.message });
    } finally {
      setRevision(value => value + 1);
      setBusy(false);
    }
  }
  if (snapshot.error?.status === 401 || audit.error?.status === 401) {
    return <section className="panel sign-in"><h1>Reviewer session expired</h1>
      <button className="primary" onClick={onExit}>Return to sign-in</button></section>;
  }

  return <>
    <div className="page-head"><div><h1>Platform review</h1><p>Inspect balances, transaction history, and withdrawal events for assigned wallets.</p></div></div>
    <section className="panel" aria-busy={Boolean(path && snapshot.loading)}>
      <h2>Assigned wallets</h2>
      {session.walletIds.length ? <div className="inline-field"><label htmlFor="platform-review-wallet">Wallet</label>
        <select id="platform-review-wallet" value={walletId} disabled={busy}
        onChange={event => {
          setWalletId(event.target.value); setCursors([null]); setWithdrawalId(''); setPending(null); setNotice(null); setReason('');
        }}>
        {session.walletIds.map(id => <option key={id} value={id}>{id}</option>)}
        </select></div> : <Notice>No platform wallets are assigned to this account.</Notice>}
      {path && snapshot.loading && <Notice>Loading wallet…</Notice>}
      {snapshot.error && <Notice error>{snapshot.error.message}</Notice>}
      {snapshot.data && <dl className="quote-summary">
        {Object.entries(snapshot.data.wallet.balances).map(([currency, value]) =>
          <div key={currency}><dt>{currencies[currency]}</dt><dd>{count.format(value)}</dd></div>)}
      </dl>}
    </section>
    {snapshot.data && <>
      <section className="panel">
        <h2>Wallet ledger</h2>
        <Ledger records={snapshot.data.history.records} />
        <div className="pagination">
          <button disabled={cursors.length === 1} onClick={() => setCursors(values => values.slice(0, -1))}>Previous</button>
          <span>Page {cursors.length}</span>
          <button disabled={!snapshot.data.history.nextCursor}
            onClick={() => setCursors(values => [...values, snapshot.data.history.nextCursor])}>Next</button>
        </div>
      </section>
      <section className="panel">
        <div className="section-head"><h2>Recent withdrawals</h2>
          <button disabled={busy || snapshot.loading} onClick={() => setRevision(value => value + 1)}>Refresh withdrawals</button></div>
        {notice && <Notice error={notice.error}>{notice.message}</Notice>}
        {snapshot.data.withdrawals.records.length ? <ul className="activity-list">
          {snapshot.data.withdrawals.records.map(item => {
          const dispatch = snapshot.data.stagingDispatch?.[item.id];
          return <li key={item.id}>
            <div><strong>{amount(item)} via UPI</strong><small>{cost(item)} · {formatDate(item.createdAt)}</small></div>
            <div className="row-actions"><Status value={item.status} />
              <button onClick={() => setWithdrawalId(item.id)}>View audit trail</button>
              {canApprove && item.status === 'PENDING' && dispatch === 'AWAITING_REVIEW' && <>
                <button disabled={busy} onClick={() => setPending({ id: item.id, action: 'approve' })}>Approve withdrawal</button>
                <button disabled={busy} onClick={() => { setReason(''); setPending({ id: item.id, action: 'reject' }); }}>Reject withdrawal</button>
              </>}
              {canApprove && item.status === 'PROCESSING' && dispatch === 'READY' &&
                <button disabled={busy} onClick={() => setPending({ id: item.id, action: 'approve' })}>Send approved payout</button>}
              {canApprove && ['PROCESSING', 'APPROVED'].includes(item.status) && dispatch === 'TRACKING' &&
                <button disabled={busy} onClick={() => void decide(item.id, 'reconcile')}>Check provider status</button>}
              {canApprove && ['SUBMITTING', 'UNCERTAIN'].includes(dispatch) && <small>Awaiting operator reconciliation</small>}
            </div>
          </li>;
        })}
        </ul> : <p className="empty">No withdrawals in this wallet.</p>}
        {pending && <form className="confirmation" aria-label="Confirm payout decision" onSubmit={event => {
          event.preventDefault();
          if (!busy) void decide(pending.id, pending.action);
        }}>
          <h3>{pending.action === 'approve' ? 'Send to the UPI sandbox?' : 'Reject and refund this withdrawal?'}</h3>
          {pending.action === 'reject' && <label>Rejection reason<input required maxLength={200} value={reason}
            disabled={busy} onChange={event => setReason(event.target.value)} /></label>}
          <div className="row-actions"><button type="button" disabled={busy} onClick={() => setPending(null)}>Cancel</button>
            <button className="primary" disabled={busy}>{pending.action === 'approve' ? 'Confirm sandbox payout' : 'Confirm rejection'}</button></div>
        </form>}
        {withdrawalId && <section className="confirmation" aria-busy={audit.loading}>
          <h3>Withdrawal audit</h3>
          {audit.error && <Notice error>{audit.error.message}</Notice>}
          {audit.data && (audit.data.records.length ? <ul className="activity-list">{audit.data.records.map(event =>
            <li key={event._id}><span>{event.from ? event.from + ' → ' : ''}{event.to}</span><small>{formatDate(event.createdAt)}</small></li>
          )}</ul> : <p>No audit events available.</p>)}
        </section>}
      </section>
    </>}
  </>;
}
