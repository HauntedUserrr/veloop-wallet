import React, { useRef, useState } from 'react';
import { amount, api, cost, currencies, formatDate, useResource } from './api.js';
import { Ledger, Notice, Pagination, Status } from './components.jsx';

const states = ['PENDING', 'PROCESSING', 'APPROVED', 'REJECTED', 'CANCELLED'];
const labels = { PROCESSING: 'Start processing', APPROVED: 'Approve withdrawal', REJECTED: 'Reject and refund', CANCELLED: 'Cancel and refund' };
const returnsCredits = status => status === 'REJECTED' || status === 'CANCELLED';

export function Admin() {
  const [session, setSession] = useState(null);
  const [failure, setFailure] = useState('');
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);

  async function signIn(event) {
    event.preventDefault();
    if (lock.current) return;
    lock.current = true;
    const form = event.currentTarget;
    const key = new FormData(form).get('key').trim();
    form.reset();
    setBusy(true);
    setFailure('');
    try {
      const session = await api('/admin/session', key, { method: 'POST' });
      setSession(session);
    } catch (error) { setFailure(error.message); }
    finally { lock.current = false; setBusy(false); }
  }

  async function signOut() {
    try { await api('/admin/session/end', session.token, { method: 'POST' }); }
    catch (error) { if (error.code !== 'REVIEWER_SESSION_INVALID') throw error; }
    setSession(null);
  }

  if (session) return <Dashboard token={session.token} permissions={session.permissions ?? ['read']}
    signOut={signOut} />;
  return <section className="panel sign-in">
    <h1>Reviewer sign-in</h1>
    <p>Enter the reviewer access code to open the withdrawal queue and wallet ledger.</p>
    <form onSubmit={signIn}>
      <label>Access code<input name="key" type="password" autoComplete="current-password" required maxLength={256} /></label>
      <button className="primary" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
    </form>
    {failure && <Notice error>{failure}</Notice>}
  </section>;
}

function Dashboard({ token, permissions, signOut }) {
  const [audit, setAudit] = useState(null);
  const [filter, setFilter] = useState('PENDING');
  const [page, setPage] = useState(1);
  const [ledgerPage, setLedgerPage] = useState(1);
  const [walletFilter, setWalletFilter] = useState('');
  const [revision, setRevision] = useState(0);
  const [review, setReview] = useState(null);
  const [walletId, setWalletId] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState(null);
  const lock = useRef(false);
  const adjustment = useRef(null);
  const ledgerHeading = useRef(null);
  const queue = useResource('/admin/withdrawals?page=' + page + '&limit=8' + (filter ? '&status=' + filter : ''), token, revision, true);
  const ledger = useResource('/admin/transactions?page=' + ledgerPage + '&limit=8' + (walletFilter ? '&userId=' + encodeURIComponent(walletFilter) : ''), token, revision, true);
  const events = useResource(audit && ('/admin/withdrawals/' + audit.id + '/events?page=' + audit.page), token, revision);
  const expired = [queue.error, ledger.error, events.error, message]
    .some(error => error?.code === 'REVIEWER_SESSION_INVALID');

  async function mutate(action, onSuccess) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const result = await action();
      setMessage({ text: onSuccess(result) });
      setRevision(value => value + 1);
    } catch (error) {
      setMessage({ text: error.message, error: true, code: error.code });
      if (error.status === 409) setRevision(value => value + 1);
    } finally { lock.current = false; setBusy(false); }
  }

  function viewWallet(userId) {
    setWalletId(userId);
    setWalletFilter(userId);
    setLedgerPage(1);
    ledgerHeading.current?.focus();
  }

  function submitReview(event) {
    event.preventDefault();
    const reason = new FormData(event.currentTarget).get('reason')?.trim();
    if (returnsCredits(review.status) && !reason) {
      setMessage({ text: 'Enter a reason for this decision.', error: true });
      return;
    }
    mutate(() => api('/admin/withdrawals/' + review.id, token, {
      method: 'PATCH', body: { status: review.status, ...(reason && { reason }) },
    }), ({ withdrawal }) => {
      setReview(null);
      const status = withdrawal.status.toLowerCase();
      return returnsCredits(withdrawal.status) ? 'Withdrawal ' + status + '. Wallet credits refunded.' : 'Withdrawal marked ' + status + '.';
    });
  }

  function submitAdjustment(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const details = {
      currency: fields.get('currency'), type: fields.get('type'),
      amount: Number(fields.get('amount')), description: fields.get('description').trim(),
    };
    const owner = walletId.trim();
    if (!Number.isSafeInteger(details.amount) || details.amount < 1 || !details.description) {
      setMessage({ text: 'Enter a positive whole amount and a description.', error: true });
      return;
    }
    const fingerprint = JSON.stringify([owner, details]);
    if (adjustment.current && adjustment.current.fingerprint !== fingerprint) {
      setMessage({ text: 'Retry the previous adjustment with the same details before making changes.', error: true });
      return;
    }
    adjustment.current ??= { fingerprint, id: crypto.randomUUID() };
    mutate(async () => {
      try {
        return await api('/admin/wallet/' + owner + '/adjustments', token, {
          method: 'POST', body: { ...details, adjustmentId: adjustment.current.id },
        });
      } catch (error) {
        if (error.status >= 400 && error.status < 500 && error.status !== 429) adjustment.current = null;
        throw error;
      }
    }, ({ entry }) => {
      adjustment.current = null;
      form.reset();
      setLedgerPage(1);
      setWalletFilter(owner);
      return 'Adjustment saved. Reference ' + entry._id;
    });
  }

  return <>
    <div className="page-head"><div><h1>Reviewer workspace</h1><p>Track simulated payouts and their wallet activity.</p></div>
      <div className="row-actions">
        <button disabled={queue.loading || ledger.loading} onClick={() => setRevision(value => value + 1)}>Refresh</button>
        <button onClick={() => mutate(signOut, () => 'Signed out.')}>Sign out</button>
      </div>
    </div>
    {message && <Notice error={message.error}>{message.text}</Notice>}
    {expired ? <Notice error>Your reviewer session has ended. <button onClick={() => mutate(signOut, () => 'Signed out.')}>Sign in again</button></Notice> : <>
      <section className="panel" aria-busy={queue.loading}>
        <div className="section-head"><h2>Withdrawal queue</h2>
          <label className="inline-field">Queue status<select value={filter} onChange={event => { setReview(null); setFilter(event.target.value); setPage(1); }}>
            <option value="">All statuses</option>{states.map(state => <option key={state} value={state}>{state.toLowerCase()}</option>)}
          </select></label>
        </div>
        {queue.error && <Notice error>{queue.error.message} <button onClick={() => setRevision(value => value + 1)}>Retry</button></Notice>}
        {queue.loading && <Notice>Loading withdrawal requests…</Notice>}
        {queue.data && <>
          {!queue.data.records.length && <p className="empty">No withdrawals match this status.</p>}
          <ul className="activity-list admin-queue">{queue.data.records.map(item => <li key={item.id}>
            <div><strong>{amount(item)} via UPI</strong><small>{cost(item)} · {formatDate(item.createdAt)}</small>
              <small>Request <code>{item.id}</code></small><small>Wallet <code>{item.userId}</code></small>
              {item.rejectionReason && <small>{item.rejectionReason}</small>}</div>
            <div className="row-actions"><Status value={item.status} />
              {permissions.includes('review') && ['PENDING', 'PROCESSING'].includes(item.status) && <>
                <button className="primary" disabled={busy} onClick={() => setReview({ id: item.id, status: item.status === 'PENDING' ? 'PROCESSING' : 'APPROVED' })}>
                  {labels[item.status === 'PENDING' ? 'PROCESSING' : 'APPROVED']}
                </button>
                <button disabled={busy} onClick={() => setReview({ id: item.id, status: 'REJECTED' })}>Reject</button>
                <button disabled={busy} onClick={() => setReview({ id: item.id, status: 'CANCELLED' })}>Cancel withdrawal</button>
              </>}
              <button disabled={busy} onClick={() => viewWallet(item.userId)}>View wallet ledger</button>
              {permissions.includes('audit') && <button onClick={() => setAudit({ id: item.id, page: 1 })}>View audit trail</button>}
            </div>
            {review?.id === item.id && <form key={review.status} className="confirmation" onSubmit={submitReview}>
              <h3>{labels[review.status]}</h3>
              {returnsCredits(review.status) && <>
                <p>This decision returns {cost(item)} to the wallet.</p>
                <label>Reason<textarea autoFocus name="reason" required maxLength={200} /></label>
              </>}
              <div className="row-actions">
                <button type="button" disabled={busy} onClick={() => setReview(null)}>Back</button>
                <button autoFocus={!returnsCredits(review.status)} className="primary" disabled={busy}>
                  {busy ? 'Saving…' : 'Confirm'}
                </button>
              </div>
            </form>}
          </li>)}</ul>
          <Pagination data={queue.data} setPage={setPage} busy={queue.loading} />
        </>}
      </section>
      <section className="panel" aria-busy={ledger.loading}>
        <div className="section-head"><h2 ref={ledgerHeading} tabIndex={-1}>Wallet ledger</h2>
          {walletFilter && <button onClick={() => { setWalletFilter(''); setLedgerPage(1); }}>Show all wallets</button>}</div>
        {walletFilter && <p>Wallet <code>{walletFilter}</code></p>}
        {ledger.error && <Notice error>{ledger.error.message} <button onClick={() => setRevision(value => value + 1)}>Retry</button></Notice>}
        {ledger.loading && <Notice>Loading transactions…</Notice>}
        {ledger.data && <><Ledger admin records={ledger.data.records} /><Pagination data={ledger.data} setPage={setLedgerPage} busy={ledger.loading} /></>}
      </section>
      {audit && <section className="panel" aria-busy={events.loading}>
        <div className="section-head"><h2>Withdrawal audit trail</h2><button onClick={() => setAudit(null)}>Close</button></div>
        <p>Request <code>{audit.id}</code></p>
        {events.error && <Notice error>{events.error.message}</Notice>}
        {events.loading && <Notice>Loading audit events…</Notice>}
        {events.data && <><ol>{events.data.records.map(event => <li key={event._id}>
          {event.from ? event.from + ' → ' : ''}{event.to} · {event.actor} · {formatDate(event.createdAt)}
          {event.reason && <p>{event.reason}</p>}
        </li>)}</ol><Pagination data={events.data} busy={events.loading} setPage={page => setAudit({ ...audit, page })} /></>}
      </section>}
      {permissions.includes('adjust') && <section className="panel">
        <h2>Wallet adjustment</h2>
        <form onSubmit={submitAdjustment}>
          <fieldset disabled={busy}>
            <label>Wallet ID<input value={walletId} onChange={event => setWalletId(event.target.value)} pattern="[0-9a-fA-F]{24}" required /></label>
            <div className="form-grid">
              <label>Currency<select name="currency">{Object.entries(currencies).map(([code, label]) => <option key={code} value={code}>{label}</option>)}</select></label>
              <label>Type<select name="type"><option value="CREDIT">Credit</option><option value="DEBIT">Debit</option></select></label>
              <label>Amount<input name="amount" type="number" min="1" max={Number.MAX_SAFE_INTEGER} step="1" required /></label>
            </div>
            <label>Description<input name="description" required maxLength={200} /></label>
            <button className="primary">{busy ? 'Saving…' : 'Save adjustment'}</button>
          </fieldset>
        </form>
      </section>}
    </>}
  </>;
}
