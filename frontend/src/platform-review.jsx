import React, { useState } from 'react';
import { amount, cost, count, currencies, formatDate, useResource } from './api.js';
import { Ledger, Notice, Status } from './components.jsx';

export function PlatformReview({ session, onExit }) {
  const [walletId, setWalletId] = useState(session.walletIds[0] ?? '');
  const [cursors, setCursors] = useState([null]);
  const [withdrawalId, setWithdrawalId] = useState('');
  const query = new URLSearchParams({ limit: 8 });
  if (cursors.at(-1)) query.set('after', cursors.at(-1));
  const path = walletId && '/platform/review/wallets/' + walletId;
  const snapshot = useResource(path && path + '/snapshot?' + query, session.token);
  const audit = useResource(path && withdrawalId && path + '/withdrawals/' + withdrawalId + '/events', session.token);
  if (snapshot.error?.status === 401 || audit.error?.status === 401) {
    return <section className="panel sign-in"><h1>Reviewer session expired</h1>
      <button className="primary" onClick={onExit}>Return to sign-in</button></section>;
  }

  return <>
    <div className="page-head"><div><h1>Platform review</h1><p>Inspect balances, transaction history, and withdrawal events for assigned wallets.</p></div></div>
    <section className="panel" aria-busy={Boolean(path && snapshot.loading)}>
      <h2>Assigned wallets</h2>
      {session.walletIds.length ? <div className="inline-field"><label htmlFor="platform-review-wallet">Wallet</label>
        <select id="platform-review-wallet" value={walletId}
        onChange={event => { setWalletId(event.target.value); setCursors([null]); setWithdrawalId(''); }}>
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
        <h2>Recent withdrawals</h2>
        {snapshot.data.withdrawals.records.length ? <ul className="activity-list">
          {snapshot.data.withdrawals.records.map(item => <li key={item.id}>
            <div><strong>{amount(item)} via UPI</strong><small>{cost(item)} · {formatDate(item.createdAt)}</small></div>
            <div className="row-actions"><Status value={item.status} />
              <button onClick={() => setWithdrawalId(item.id)}>View audit trail</button></div>
          </li>)}
        </ul> : <p className="empty">No withdrawals in this wallet.</p>}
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
