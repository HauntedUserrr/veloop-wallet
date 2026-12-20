import React, { useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Admin } from './admin.jsx';
import { amount, api, cost, count, currencies, formatDate, saved, useResource } from './api.js';
import { Ledger, Notice, Status } from './components.jsx';
import { callbackPath, platformClient, platformEnabled } from './platform-auth.js';
import { PlatformReview } from './platform-review.jsx';
import './styles.css';

const sessionKey = 'veloop-rebuild-session';
const pendingKey = 'veloop-rebuild-withdrawal';
const route = location.pathname.replace(/\/$/, '') || '/wallet';
const upiPattern = /^[a-z0-9][a-z0-9._-]{1,127}@[a-z0-9][a-z0-9.-]{1,63}$/;

function SessionExpired({ onExit, platform = false }) {
  return <section className="panel sign-in">
    <h1>{platform ? 'Session expired' : 'Demo session expired'}</h1>
    <p>Sign in again to reopen your wallet.</p>
    <button className="primary" onClick={onExit}>Return to sign-in</button>
  </section>;
}

function Wallet({ session, onExit, onWithdraw }) {
  const [currency, setCurrency] = useState('');
  const [cursors, setCursors] = useState([null]);
  const [revision, setRevision] = useState(0);
  const query = new URLSearchParams({ limit: 8 });
  if (currency) query.set('currency', currency);
  if (cursors.at(-1)) query.set('after', cursors.at(-1));
  const snapshot = useResource('/wallet/snapshot?' + query, session.token, revision, true);
  const history = { ...snapshot, data: snapshot.data?.history };
  const latestWithdrawal = snapshot.data?.withdrawals.records[0];
  if (snapshot.error?.status === 401) return <SessionExpired onExit={onExit} platform={session.platform} />;
  return <>
    <div className="page-head"><div><h1>Wallet overview</h1><p>Track your balances, credits, and withdrawals.</p></div>
      <button onClick={() => setRevision(value => value + 1)} disabled={snapshot.loading}>Refresh</button></div>
    {snapshot.data &&
      <div className="wallet-grid">
        <section className="balance-card" aria-labelledby="available">
          <h2 id="available">Available balance</h2>
          <p className="balance-value">{count.format(snapshot.data.wallet.balances.ves)} <span>VEs</span></p>
          {onWithdraw && <button className="primary" onClick={onWithdraw}>Withdraw rewards</button>}
          {!session.platform && <a className="button primary" href="/payout">Withdraw rewards <span aria-hidden="true">→</span></a>}
        </section>
        <section className="panel other-balances"><h2>Reward balances</h2>
          <dl>{Object.entries(snapshot.data.wallet.balances).filter(([code]) => code !== 'ves').map(([code, balance]) =>
            <div key={code}><dt>{currencies[code]}</dt><dd>{count.format(balance)}</dd></div>)}</dl>
        </section>
      </div>}
    {latestWithdrawal && <section className="panel withdrawal-overview" aria-label="Latest withdrawal">
      <div>
        <h2>Latest withdrawal</h2>
        <p><strong>{amount(latestWithdrawal)}</strong> via UPI <span aria-hidden="true">·</span> {cost(latestWithdrawal)}</p>
      </div>
      <div className="row-actions">
        <Status value={latestWithdrawal.status} />
        {onWithdraw && <button onClick={onWithdraw}>View withdrawal activity</button>}
        {!session.platform && <a href="/payout#recent-withdrawals">View withdrawal activity</a>}
      </div>
    </section>}
    <section className="panel ledger-panel" aria-busy={history.loading}>
      <div className="section-head"><div><h2>Transaction history</h2><p className="field-note">Credits, withdrawals and refunds</p></div>
        <div className="inline-field"><label htmlFor="history-currency">Currency</label><select id="history-currency" value={currency} onChange={event => { setCurrency(event.target.value); setCursors([null]); }}>
          <option value="">All currencies</option>
          {Object.entries(currencies).map(([code, label]) => <option key={code} value={code}>{label}</option>)}
        </select></div>
        <details className="wallet-reference"><summary>Wallet reference</summary><code>{session.user.id}</code></details>
      </div>
      {history.error && <Notice error>{history.error.message}{history.error.code === 'INVALID_CURSOR' && <> <button
        onClick={() => setCursors([null])}>Return to newest transactions</button></>}</Notice>}
      {history.loading && !history.data && <Notice>Loading transactions…</Notice>}
      {history.data && <Ledger records={history.data.records} />}
      <div className="pagination">
        <button disabled={history.loading || cursors.length === 1} onClick={() => setCursors(items => items.slice(0, -1))}>Previous</button>
        <span>Page {cursors.length}</span>
        <button disabled={history.loading || !history.data?.nextCursor} onClick={() => setCursors(items => [...items, history.data?.nextCursor])}>Next</button>
      </div>
    </section>
  </>;
}

function Payout({ session, onExit }) {
  const [selection, setSelection] = useState('');
  const [upiId, setUpiId] = useState('');
  const [confirmation, setConfirmation] = useState(null);
  const storageKey = pendingKey + ':' + session.user.id;
  const [pending, setPending] = useState(() => saved(storageKey, localStorage) ?? saved(storageKey));
  useEffect(() => {
    const sync = event => { if (event.key === storageKey) setPending(saved(storageKey, localStorage)); };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, [storageKey]);
  const [receipt, setReceipt] = useState(null);
  const [failure, setFailure] = useState('');
  const [destinationError, setDestinationError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const lock = useRef(false);
  const upiInput = useRef(null);
  const snapshot = useResource('/wallet/snapshot?limit=1', session.token, revision, true);
  const catalog = useResource('/payout/options', session.token, revision);
  const option = pending?.option ?? catalog.data?.options.find(item => item.id === selection);
  const balance = option && snapshot.data?.wallet.balances[option.currency];
  const insufficient = option && balance < option.cost;
  const ready = snapshot.data && catalog.data && !snapshot.loading && !catalog.loading && !snapshot.error && !catalog.error;
  const refresh = () => setRevision(value => value + 1);

  function finish(withdrawal) {
    localStorage.removeItem(storageKey);
    sessionStorage.removeItem(storageKey);
    setPending(null);
    setConfirmation(null);
    setReceipt(withdrawal);
    setSelection('');
    setUpiId('');
    setDestinationError('');
    refresh();
  }

  async function perform(action) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setFailure('');
    try { await action(); }
    finally { lock.current = false; setBusy(false); }
  }

  function checkStatus() {
    perform(async () => {
      try {
        const result = await api('/withdrawals/attempt', session.token, { key: pending.key });
        finish(result.withdrawal);
      } catch (error) {
        setFailure(error.status === 404 ? 'No receipt yet. Retry using the original UPI ID.' : error.message);
      }
    });
  }

  function retirePending() {
    perform(async () => {
      try {
        const result = await api('/withdrawals/attempt/retire', session.token, { method: 'POST', key: pending.key });
        if (result.withdrawal) { finish(result.withdrawal); return; }
        localStorage.removeItem(storageKey);
        sessionStorage.removeItem(storageKey);
        setPending(null);
        setConfirmation(null);
        refresh();
      } catch (error) { setFailure(error.message); }
    });
  }

  function cancelWithdrawal(id) {
    perform(async () => {
      try {
        const { withdrawal } = await api('/withdrawals/' + id + '/cancel', session.token, { method: 'POST' });
        setReceipt(withdrawal);
        refresh();
      } catch (error) { setFailure(error.message); refresh(); }
    });
  }

  function submit() {
    const send = async () => {
      const shared = saved(storageKey, localStorage);
      if ((shared && shared.key !== pending?.key) || (pending && confirmation.option.id !== pending.option.id)) {
        setPending(shared ?? pending);
        setConfirmation(null);
        setFailure('Another tab has an unresolved withdrawal. Check its receipt before continuing.');
        return;
      }
      const attempt = pending ?? { key: crypto.randomUUID(), option: confirmation.option };
      try {
        localStorage.setItem(storageKey, JSON.stringify(attempt));
        const { withdrawal } = await api('/withdrawals', session.token, {
          method: 'POST', key: attempt.key,
          body: {
            optionId: attempt.option.id, upiId: confirmation.upiId,
            quotedCost: attempt.option.cost, quotedAmountPaise: attempt.option.amountPaise,
          },
        });
        finish(withdrawal);
      } catch (error) {
        if (pending || !error.status || error.status >= 500) setPending(attempt);
        else {
          if (saved(storageKey, localStorage)?.key === attempt.key) localStorage.removeItem(storageKey);
          sessionStorage.removeItem(storageKey);
          if ([409, 422].includes(error.status)) refresh();
        }
        setFailure(!error.status || error.status >= 500
          ? 'We could not confirm the outcome. Check your receipt before retrying.'
          : error.message);
        setConfirmation(null);
      }
    };
    perform(() => navigator.locks ? navigator.locks.request(storageKey, send) : send());
  }

  function confirm(event) {
    event.preventDefault();
    if (!option || (!pending && (!ready || insufficient))) return;
    const destination = upiId.trim().toLowerCase();
    if (!upiPattern.test(destination)) {
      setDestinationError('Enter a UPI ID in the form name@provider.');
      upiInput.current?.focus();
      return;
    }
    setFailure('');
    setDestinationError('');
    setConfirmation({ option, upiId: destination });
  }

  const currentReceipt = snapshot.data?.withdrawals.records.find(item => item.id === receipt?.id) ?? receipt;
  if (snapshot.error?.status === 401 || catalog.error?.status === 401) return <SessionExpired onExit={onExit} platform={session.platform} />;
  const payoutLabel = session.platform ? 'UPI sandbox' : 'Simulated payout';
  return <>
    <div className="page-head"><div><span className="workspace-tag">{payoutLabel}</span>
      <h1>Withdraw rewards</h1><p>{session.platform
        ? 'Use your assigned test UPI ID. A payout approver must release the request to the sandbox.'
        : 'Choose a UPI payout amount and review the cost in VE.'}</p></div>
      <button onClick={refresh} disabled={snapshot.loading || catalog.loading}>Refresh</button></div>
    {failure && <Notice error>{failure}</Notice>}
    {(snapshot.error || catalog.error) && <Notice error>{(snapshot.error ?? catalog.error).message}</Notice>}
    {(snapshot.loading || catalog.loading) && <Notice>Refreshing the wallet and payout options…</Notice>}
    {currentReceipt && <Notice>{amount(currentReceipt)} withdrawal · {currentReceipt.status.toLowerCase()} · <code>{currentReceipt.id}</code></Notice>}
    {pending && <Notice>Confirmation is still unavailable. <button onClick={checkStatus} disabled={busy}>Check receipt</button>{' '}
      <button onClick={retirePending} disabled={busy}>Close unresolved attempt</button></Notice>}
    <div className="payout-grid">
      <section className="panel payout-form-panel">
        <h2>UPI withdrawal</h2>
        <ol className="withdrawal-steps" aria-label="Withdrawal progress">
          <li aria-current={confirmation ? undefined : 'step'}>Details</li>
          <li aria-current={confirmation ? 'step' : undefined}>Review</li>
        </ol>
        {(catalog.data || pending) && <form hidden={!!confirmation} onSubmit={confirm}>
          <label>Payout amount<select value={pending?.option.id ?? selection} disabled={!!pending || busy || !!confirmation}
            required onChange={event => setSelection(event.target.value)}>
            <option value="">Select amount</option>
            {(catalog.data?.options ?? []).map(item => <option value={item.id} key={item.id}>{amount(item)} · {cost(item)}</option>)}
            {pending && !catalog.data?.options.some(item => item.id === pending.option.id) &&
              <option value={pending.option.id}>{amount(pending.option)} · {cost(pending.option)}</option>}
          </select></label>
          <label>UPI ID<input ref={upiInput} required value={upiId} disabled={busy || !!confirmation} spellCheck={false} autoCapitalize="none"
            autoComplete="off" maxLength={192} placeholder="name@provider" aria-invalid={!!destinationError}
            aria-describedby={destinationError ? 'upi-error' : undefined}
            onChange={event => { setUpiId(event.target.value); setDestinationError(''); }} />
            {destinationError && <span className="field-error" role="alert" id="upi-error">{destinationError}</span>}</label>
          {!session.platform && <button className="text-button" type="button" disabled={busy || !!confirmation}
            onClick={() => { setUpiId('review@sample'); setDestinationError(''); }}>Use sample UPI ID</button>}
          {option && Number.isFinite(balance) && <dl className="quote-summary">
            <div><dt>Available balance</dt><dd>{count.format(balance)} {currencies[option.currency]}</dd></div>
            <div><dt>Withdrawal cost</dt><dd>{cost(option)}</dd></div>
            {!insufficient && !pending && <div><dt>Balance after withdrawal</dt>
              <dd>{count.format(balance - option.cost)} {currencies[option.currency]}</dd></div>}
          </dl>}
          {insufficient && !pending && <Notice error>Insufficient credits for this amount.</Notice>}
          <button className="primary" disabled={!option || !!confirmation || busy || (!pending && (!ready || insufficient))}>
            {pending ? 'Review retry' : 'Review withdrawal'}
          </button>
        </form>}
        {confirmation && <section className="confirmation" aria-label="Confirm withdrawal">
          <h3>Confirm withdrawal</h3>
          <dl className="confirmation-details">
            <div><dt>{payoutLabel}</dt><dd>{amount(confirmation.option)}</dd></div>
            <div><dt>Cost</dt><dd>{cost(confirmation.option)}</dd></div>
            <div><dt>UPI ID</dt><dd>{confirmation.upiId}</dd></div>
            {!pending && !insufficient && Number.isFinite(balance) && <div><dt>Balance after withdrawal</dt>
              <dd>{count.format(balance - confirmation.option.cost)} {currencies[confirmation.option.currency]}</dd></div>}
          </dl>
          <div className="row-actions"><button disabled={busy} onClick={() => { setConfirmation(null); requestAnimationFrame(() => upiInput.current?.focus()); }}>Cancel</button>
            <button autoFocus className="primary" disabled={busy} onClick={submit}>{busy ? 'Submitting…' : 'Confirm withdrawal'}</button></div>
        </section>}
      </section>
      <section className="panel recent-withdrawals" id="recent-withdrawals"><h2>Recent withdrawals</h2>
        {snapshot.data && (snapshot.data.withdrawals.records.length ? <ul className="activity-list">
          {snapshot.data.withdrawals.records.map(item => <li key={item.id}>
            <div><strong>{amount(item)} via UPI</strong><small>{formatDate(item.createdAt)} · {cost(item)}</small>
              <small>Reference <code>{item.id}</code></small>
              {item.refundLedgerId && <small>Refunded · <code>{item.refundLedgerId}</code></small>}
              {item.rejectionReason && <small>{item.rejectionReason}</small>}</div>
            <div className="row-actions"><Status value={item.status} />
              {item.status === 'PENDING' && <button disabled={busy} onClick={() => cancelWithdrawal(item.id)}>Cancel pending withdrawal</button>}
            </div>
          </li>)}</ul> : <div className="withdrawal-empty"><span aria-hidden="true">↗</span><p>No withdrawals yet.</p></div>)}
      </section>
    </div>
  </>;
}

function App() {
  const [session, setSession] = useState(() => saved(sessionKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [inviteRequired, setInviteRequired] = useState(false);
  const [invite, setInvite] = useState('');
  const lock = useRef(false);

  async function startDemo() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try {
      const demoKeyName = 'veloop-rebuild-demo-key';
      let demoKey = localStorage.getItem(demoKeyName);
      if (!demoKey) {
        demoKey = crypto.randomUUID();
        localStorage.setItem(demoKeyName, demoKey);
      }
      const user = await api('/auth/demo', null, { method: 'POST', key: demoKey, invite: invite.trim() });
      sessionStorage.setItem(sessionKey, JSON.stringify(user));
      setSession(user);
      setInvite('');
      setInviteRequired(false);
    } catch (failure) {
      if (failure.code === 'DEMO_INVITE_REQUIRED') setInviteRequired(true);
      if (failure.code === 'DEMO_KEY_EXPIRED') localStorage.removeItem('veloop-rebuild-demo-key');
      setError(failure.message);
    }
    finally { lock.current = false; setBusy(false); }
  }

  async function endDemo() {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError('');
    try { await api('/wallet/session/end', session.token, { method: 'POST' }); }
    catch (failure) {
      if (failure.status !== 401) { setError(failure.message); return; }
    } finally { lock.current = false; setBusy(false); }
    sessionStorage.removeItem(sessionKey);
    setSession(null);
  }

  return <div className="app-frame">
    <a className="skip" href="#main">Skip to content</a>
    <header className="topbar"><div className="topbar-content">
      <a className="brand" href="/wallet"><span className="brand-mark" aria-hidden="true">V</span><span>VELoop<small>Rewards Wallet</small></span></a>
      <nav aria-label="Main navigation">
        <a href="/wallet" aria-current={route === '/wallet' ? 'page' : undefined}><span aria-hidden="true">▤</span> Wallet</a>
        <a href="/payout" aria-current={route === '/payout' ? 'page' : undefined}><span aria-hidden="true">↗</span> Withdraw</a>
        <a href="/admin" aria-current={route === '/admin' ? 'page' : undefined}><span aria-hidden="true">⌘</span> Reviewer</a>
      </nav>
      {session && route !== '/admin' && <button className="end-demo" disabled={busy} onClick={endDemo}>End demo</button>}
    </div></header>
    <main id="main" className="shell" tabIndex={-1}>
      {session && error && <Notice error>{error}</Notice>}
      {route === '/admin' ? <Admin /> : session ? route === '/payout' ? <Payout session={session} onExit={endDemo} /> : <Wallet session={session} onExit={endDemo} /> :
        <section className="welcome">
          <div className="welcome-content">
            <span className="workspace-tag">Review environment</span>
            <h1>Rewards wallet</h1>
            <p className="welcome-copy">Check reward balances, follow your transactions, and review a UPI withdrawal.</p>
            {inviteRequired && <label>Demo invitation code<input type="password" value={invite}
              maxLength={256} onChange={event => setInvite(event.target.value)} /></label>}
            <button className="primary welcome-action" disabled={busy || (inviteRequired && !invite.trim())}
              onClick={startDemo}>{busy ? 'Opening wallet…' : 'Open review wallet'} <span aria-hidden="true">↗</span></button>
            <p className="review-disclosure">Uses sample credits and simulated UPI payouts.</p>
            {busy && <p role="status">Connecting to the wallet API…</p>}
            {error && <Notice error>{error}</Notice>}
          </div>
          <aside className="welcome-preview balance-card">
            <div className="preview-brand"><span className="brand-mark" aria-hidden="true">V</span> VELoop Wallet</div>
            <h2>What you can review</h2>
            <ul className="preview-workflow">
              <li>Balances and currency filters</li>
              <li>Withdrawal quotes and receipts</li>
              <li>Refunds recorded in the ledger</li>
            </ul>
          </aside>
        </section>}
    </main>
  </div>;
}

function PlatformApp() {
  const [session, setSession] = useState(null);
  const [busy, setBusy] = useState(route === callbackPath);
  const [showPayout, setShowPayout] = useState(false);
  function signOut() { setShowPayout(false); setSession(null); }
  const [error, setError] = useState('');
  const closing = useRef(false);
  const reviewerEnabled = import.meta.env.VITE_WALLET_PLATFORM_REVIEW === 'true';
  useEffect(() => {
    if (route !== callbackPath) return;
    async function complete() {
      const callback = location.href;
      history.replaceState(null, '', '/wallet');
      try {
        const result = await platformClient().processSigninResponse(callback);
        if (!result.access_token) throw new Error('Missing access token.');
        if (reviewerEnabled && result.userState === 'reviewer') {
          const { walletIds, payoutWalletId } = await api('/platform/review/session', result.access_token);
          setSession({ walletIds, payoutWalletId, token: result.access_token, reviewer: true });
          return;
        }
        const { user, stagingWithdrawals } = await api('/auth/platform', result.access_token, { method: 'POST' });
        setSession({ user, stagingWithdrawals, token: result.access_token, platform: true });
      } catch {
        setError('Unable to complete VELOOP sign-in. Try again or contact your administrator.');
      } finally {
        setBusy(false);
      }
    }
    void complete();
  }, []);

  async function signIn(reviewer = false) {
    if (closing.current) return;
    closing.current = true;
    setBusy(true);
    setError('');
    try {
      const request = await platformClient().createSigninRequest({
        prompt: 'select_account',
        ...(reviewer && { scope: 'openid wallet:review', state: 'reviewer' }),
      });
      location.assign(request.url);
    } catch {
      closing.current = false;
      setBusy(false);
      setError('VELOOP sign-in could not be started. Try again or contact your administrator.');
    }
  }

  return <div className="app-frame">
    <header className="topbar"><div className="topbar-content">
      <div className="brand"><span className="brand-mark" aria-hidden="true">V</span><span>VELoop<small>Rewards Wallet</small></span></div>
      {session && <div className="row-actions">{showPayout && <button onClick={() => setShowPayout(false)}>Back to wallet</button>}
        <button className="end-demo" onClick={signOut}>Sign out of wallet</button></div>}
    </div></header>
    <main className="shell">
      {session ? session.reviewer ? <PlatformReview session={session} onExit={signOut} />
        : showPayout ? <Payout session={session} onExit={signOut} />
        : <Wallet session={session} onExit={signOut} onWithdraw={session.stagingWithdrawals ? () => setShowPayout(true) : undefined} /> :
        <section className="panel sign-in">
          <h1>Rewards wallet</h1>
          <p>Sign in with your VELOOP account to view your rewards and transaction history.</p>
          <button className="primary" disabled={busy} onClick={() => signIn()}>{busy ? 'Connecting…' : 'Sign in with VELOOP'}</button>
          {reviewerEnabled && <button disabled={busy} onClick={() => signIn(true)}>Sign in as reviewer</button>}
          {error && <Notice error>{error}</Notice>}
        </section>}
    </main>
  </div>;
}

createRoot(document.getElementById('root')).render(platformEnabled ? <PlatformApp /> : <App />);
