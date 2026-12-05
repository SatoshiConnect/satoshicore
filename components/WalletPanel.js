'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  isGatewayConfigured, isIndexerConfigured, EXPECTED_NETWORK_ID,
  verifyNetworkIdentity, getChainInfo, getAccount, getAccountHistory, getMintStatus,
  readAccountBalance, submitSignedTransaction, estimateFee, formatExactBalance, getCustodialWallet,
  getSponsorshipPolicy, waitForConfirmation, accountEventsUrl,
} from '../lib/nsatClient';
import {
  keystoreCreate, keystoreImport, keystoreUnlock, keystoreList,
  keystoreExport, keystoreRestore, keystoreRemove, zeroSeed, MIN_PASSWORD_LENGTH,
  buildSignedTx, historyLoad, historyClear, historyPush, historyPatch,
} from '../lib/nsatWallet';
import { decodeSeed, encodeG, encodeSeed } from '../lib/nsatCodec';
import nacl from 'tweetnacl';
// Shared send gate (mirror of the desktop/prototype reason contract — one
// source of truth for WHY a send is blocked; see NSAT-WALLET-BUTTON-STATES).
import { sendPreflight, maxSendable, fmtGroup, cleanAmount } from '../lib/nsatSendPreflight';
import { prepareChatCoinApproval } from '../lib/chatCoinApproval';
import { clearArchivedWallet, forgetArchiveKeys, readArchivePrefs } from '../lib/chatArchive';
import { mergeUnreadSnapshots, readUnreadSnapshot, subscribeUnreadSnapshots } from '../lib/chatUnread';
import { startBalanceRefresh } from '../lib/walletBalanceRefresh.mjs';
import {
  ACCOUNT_SIGNED_OUT_EVENT, isFirebaseWebConfigured, loadGoogleAuth, signOutGoogleSession,
} from '../lib/firebaseAuth';
import { pullLinkedAddressesForUser } from '../lib/walletLinks';
import {
  biometricWalletNames, enableBiometricUnlock, hasBiometricUnlock,
  removeBiometricUnlock, unlockWithBiometric,
} from '../lib/biometricUnlock';
import { backupSilently } from '../lib/driveBackup';
import ChatPanel from './ChatPanel';
import { seesMintStatus } from '../lib/mintVisibility';
import {
  addNotice, buildTransferNotice, clearAllStoredNotices, isNewTransfer,
  loadStoredNotices, saveStoredNotices,
} from '../lib/transferNotice';
import {
  bindOwner, ownerOf, unbindOwner, visibleWalletNamed, walletNameForAccount, walletsForAccount,
} from '../lib/walletBinding';
import GoogleAccount from './GoogleAccount';
import ChatArchiveCard from './ChatArchiveCard';
import PwaStorageCard from './PwaStorageCard';
import { sharePageForShortcut } from '../lib/shareTarget';
import ContactsCard from './ContactsCard';
import ProfileCard from './ProfileCard';
import { readMyProfile } from '../lib/profile';
import DriveBackupCard from './DriveBackupCard';
import BackupReminder from './BackupReminder';
import ThemeToggle from './ThemeToggle';
import { recordDriveBackup } from '../lib/backupReminder';
import { NSAT } from '../lib/nsatToken';
import { confirmMessengerWalletLink, readMessengerWalletLink } from '../lib/messengerWalletLink.js';
import { buildSelfOpenTx, selfOpenGate } from '../lib/nsatSelfOpen';

// Full transactional Web Wallet rendered in the ORIGINAL DESKTOP WALLET
// DESIGN (canonical source: nsat-core desktop/satoshicore-wallet
// tauri/ui/src/{theme.css,App.tsx} — see app/wallet/wallet.css).
//
// This Google-linked web-wallet build stores an encrypted custody record in
// the gateway and restores the signing key after Google authentication. The
// gateway can recover the key; native and extension builds remain device-only.
// Shielded operations are intentionally NOT offered here (native Orchard
// kernel required) — the Shielded page shows the honest gate state instead.
//
// Session identity model: the unlocked wallet name + seed live in React
// state only. A reload clears signing power; the UI re-derives everything
// from the gateway's session-truth responses.

const ACCOUNT_RE = /^G[A-Z2-7]{55}$/;
const SHOW_GOOGLE_ACCOUNT = process.env.NEXT_PUBLIC_EXTENSION_BUILD !== '1';
// Chat is the landing tab only on builds configured for the encrypted relay.
const CHAT_RELAY_ENABLED = process.env.NEXT_PUBLIC_CHAT_RELAY === '1';
const CHAT_RELAY_SAME_ORIGIN = CHAT_RELAY_ENABLED
  && process.env.NEXT_PUBLIC_API_SAME_ORIGIN === '1';
const CHAT_RELAY_ORIGIN = !CHAT_RELAY_ENABLED
  ? ''
  : CHAT_RELAY_SAME_ORIGIN
    ? ''
    : (process.env.NEXT_PUBLIC_API_GATEWAY_URL || '').replace(/\/$/, '');
const chatRelayOrigin = () => CHAT_RELAY_ORIGIN
  || (CHAT_RELAY_SAME_ORIGIN && typeof window !== 'undefined' ? window.location.origin : '');
// Phone-style app, arranged the way the iPhone build arranges it. Chats is a
// permanent tab: whether a relay is configured is a deployment detail, not a
// reason to make the messages screen disappear — the screen itself says so
// when delivery is unavailable. Send and Receive are actions on the wallet
// screen, not tabs — a phone wallet does not spend a third of its tab bar on
// one form. Shielded is desktop-only, so Settings links to the explanation
// instead of advertising a feature the browser cannot run.
const NAV_PAGES = ['chat', 'overview', 'activity', 'settings'];
const NAV_LABEL = {
  chat: 'Chats', overview: 'Wallet', activity: 'Activity', settings: 'Settings',
};
const PAGE_GLYPH = {
  chat: '✉', overview: '◆', activity: '⚡', settings: '⚙',
};
// Pages reached from an action; the app bar shows Back instead of Receive.
// Chats is a tab, so it is never one of these.
const SUB_PAGES = ['send', 'receive', 'shielded', 'contacts'];
const PAGE_TITLE = {
  overview: 'Overview', send: 'Send NSAT', receive: 'Receive NSAT',
  shielded: 'Shielded NSAT', activity: 'Activity', settings: 'Settings', chat: 'Chats',
  contacts: 'Contacts',
};
// One short line per section — context only, never an essay. Overview and
// Settings need none: the cards say what they are.
const PAGE_LEAD = {
  overview: null,
  send: 'Recipient, amount, then a review with the exact total.',
  receive: 'Your public address only.',
  shielded: 'Desktop only — the native prover is required.',
  activity: 'Every indexed transfer, with the ledger\'s verdict.',
  settings: null,
  chat: 'Encrypted conversations with the wallets you transact with.',
  contacts: 'Who may start a conversation with you — and who may not.',
};

// Founder Mint totals come from the ledger header, never from a rate applied
// here. `totalCoins` is the chain's own supply figure and the genesis supply is
// fixed, so minted-since-activation is an exact subtraction. Both numbers
// exceed 2^53, which is why this is BigInt and never a Number.
const GENESIS_SUPPLY = 2_100_000_000_000_000_000_000_000n;
const HISTORY_PAGE = 100;

function supplyAndMinted(totalCoins) {
  try {
    const supply = BigInt(String(totalCoins));
    const minted = supply - GENESIS_SUPPLY;
    return { supply: supply.toString(), minted: minted >= 0n ? minted.toString() : null };
  } catch {
    return { supply: null, minted: null };
  }
}

const historyKey = (item) => `${item.hash}:${item.op_index ?? 0}`;

function mergeHistory(prev, doc) {
  const seen = new Set(prev.map(historyKey));
  const add = (Array.isArray(doc?.items) ? doc.items : []).filter((item) => !seen.has(historyKey(item)));
  return [...prev, ...add];
}

function sessionFromCustody(result, name) {
  const seed32 = decodeSeed(result?.seed || '');
  let keyPair;
  try {
    keyPair = nacl.sign.keyPair.fromSeed(seed32);
    const address = encodeG(keyPair.publicKey);
    if (address !== result?.address) throw new Error('custody_wallet_mismatch');
    return { name, pubkey: address, seed32 };
  } catch (error) {
    zeroSeed(seed32);
    throw error;
  } finally {
    keyPair?.secretKey?.fill(0);
  }
}

export default function WalletPanel() {
  // The wallet is an app-like surface on touch devices, not a document to
  // pinch-zoom or drag around. Keep its viewport at device scale while mounted;
  // restore the site's normal viewport if this component is ever unmounted.
  useEffect(() => {
    const meta = document.querySelector('meta[name="viewport"]');
    if (!meta) return undefined;
    const previous = meta.getAttribute('content');
    meta.setAttribute(
      'content',
      'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover',
    );
    return () => {
      if (previous == null) meta.removeAttribute('content');
      else meta.setAttribute('content', previous);
    };
  }, []);

  // gateway/network
  const [net, setNet] = useState(null);          // { ok, network, reason, ledger }
  const [liveLedger, setLiveLedger] = useState(null); // public ledger height, polled
  const [fee, setFee] = useState(null);          // live base fee (NSAT integer unit)
  const [reserve, setReserve] = useState(null);  // live base reserve (NSAT integer unit)
  // wallet session
  const [wallets, setWallets] = useState([]);
  const [biometricWallets, setBiometricWallets] = useState([]);
  const [active, setActive] = useState(null);    // { name, pubkey, seed32 }
  const [custodyWallet, setCustodyWallet] = useState(null); // { name, pubkey }
  const [custodyPhase, setCustodyPhase] = useState('idle'); // idle | loading | ready | migration | restore | error
  const [custodyRetry, setCustodyRetry] = useState(0);
  const custodyGeneration = useRef(0);
  const [balance, setBalance] = useState(null);  // exact stroops string
  const [funded, setFunded] = useState(null);    // true / false / unknown
  const [selfOpenPolicy, setSelfOpenPolicy] = useState(null);
  // Watch-only: PUBLIC addresses linked to the signed-in website account. They
  // show a balance and a receive screen on a device with no key, and can do
  // nothing else — there is no seed here, so nothing can be signed. One account
  // can link several wallets, so `watchPick` is which of them this screen shows.
  const [watchAddresses, setWatchAddresses] = useState([]);
  // The chat tab keeps its last addressed wallet while the wallet is locked, so
  // its saved conversations and payment inbox stay usable without a seed.
  const [chatAddress, setChatAddress] = useState('');
  const [watchPick, setWatchPick] = useState('');
  // The address this account named as primary for its profile. It only decides
  // which linked wallet opens first; it grants nothing, and a primary address
  // that is no longer linked is ignored rather than shown.
  const [primaryAddress, setPrimaryAddress] = useState('');
  // The profile ID, shown on the wallet screen so a handle the person chose is
  // visible where they use it. Display only: it grants no spending power.
  const [profileId, setProfileId] = useState('');
  // ui
  const [page, setPage] = useState(CHAT_RELAY_ENABLED ? 'chat' : 'overview');
  // Manifest shortcuts are plain query parameters. Accept only known internal
  // destinations, then remove the parameter so it is not replayed on refresh.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const target = sharePageForShortcut(params.get('view'));
    if (!target) return;
    setPage(target);
    params.delete('view');
    const query = params.toString();
    window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
  }, []);
  // Total "new" messages shown on the Chats tab. It is derived from the same
  // local snapshot as the Chats list (addresses and integer counts only) and is
  // refreshed whenever a poll writes a new snapshot.
  const [navUnread, setNavUnread] = useState(0);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);      // { text, kind }
  const [messengerLinkChallenge, setMessengerLinkChallenge] = useState(null);
  const [messengerLinkError, setMessengerLinkError] = useState('');
  const [messengerLinkBusy, setMessengerLinkBusy] = useState(false);
  const [messengerLinkDone, setMessengerLinkDone] = useState(false);
  // forms
  const [newName, setNewName] = useState('');
  const [newPass, setNewPass] = useState('');
  // Signed-in website account, if any. It seeds the wallet name so a Google
  // sign-up creates a wallet without typing one; the password stays the user's.
  const [accountEmail, setAccountEmail] = useState('');
  const [accountUid, setAccountUid] = useState('');
  // Every web wallet session requires an identified account. Keep the gate up
  // while Firebase restores its session so local wallet names never flash first.
  const signInRequired = SHOW_GOOGLE_ACCOUNT;
  const [accountReady, setAccountReady] = useState(!signInRequired);
  const [importSeed, setImportSeed] = useState('');
  const [unlockName, setUnlockName] = useState('');
  const [unlockPass, setUnlockPass] = useState('');
  const [usePasswordUnlock, setUsePasswordUnlock] = useState(false);
  // Chats ask for the password only when a conversation is opened, so that
  // request moves focus to this field instead of navigating away.
  const unlockPassRef = useRef(null);
  // The unlock card is the target of the chat “enable” buttons: they scroll to
  // it and preselect the wallet instead of leaving the person to find both.
  const unlockCardRef = useRef(null);
  // Account switcher, opened from the name pill in the app bar — the same
  // gesture as the iPhone build, where tapping the account name lists the
  // wallets on this device instead of jumping into Settings.
  const [accountsOpen, setAccountsOpen] = useState(false);
  const [walletManagerView, setWalletManagerView] = useState('list');
  const [walletDetails, setWalletDetails] = useState(null);
  const [walletRemoveState, setWalletRemoveState] = useState(null);
  const [switchName, setSwitchName] = useState('');
  const [switchPass, setSwitchPass] = useState('');
  // name -> { kind: 'loading' | 'exact' | 'missing' | 'unavailable', value }
  const [switchBalances, setSwitchBalances] = useState({});
  // Read-only account existence/balance for every local wallet on the homepage.
  const [overviewWalletStates, setOverviewWalletStates] = useState({});
  // public address -> balance state for linked wallet choices in Send
  const [sendRecipientBalances, setSendRecipientBalances] = useState({});
  const [dest, setDest] = useState('');
  const [createDest, setCreateDest] = useState(false);
  const [amount, setAmount] = useState('');
  const [review, setReview] = useState(null);    // { amount, fee, total }
  // The hash of the last signed envelope, so the chat can show what it paid.
  const lastSendRef = useRef(null);
  const [history, setHistory] = useState([]);
  // Indexed chain history for the address on screen, newest first, paged with a
  // `(ledger, tx, op)` cursor so "load older" never repeats a row. `coverage`
  // is what the index actually holds: history is never claimed beyond it.
  const [chainHistory, setChainHistory] = useState({
    phase: 'idle', items: [], total: null, coverage: null, next: null,
    loadingMore: false, error: '',
  });
  // Founder Mint state read from the latest indexed ledger header.
  const [mintStatus, setMintStatus] = useState({
    phase: 'idle', data: null, timeline: [], unattributed: null, error: '',
  });
  // Confirmed transfers this session announced, newest first. Built from the
  // indexer's committed rows for this wallet (both directions); nothing leaves
  // the device.
  const [notices, setNotices] = useState([]);

  // Stable identity: the event stream and other callbacks list it as a
  // dependency, and a new function every render would reconnect the stream.
  const notify = useCallback((text, kind = 'ok') => {
    setToast({ text, kind });
    window.setTimeout(() => setToast(null), 6000);
  }, []);

  // The one-time capability arrives only in the URL fragment, which browsers
  // never send to the wallet host or its logs. Keep it in memory while the
  // person signs in/unlocks, then remove it from the address bar immediately.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.hash.slice(1));
    if (!params.has('token') && !params.has('message')) return;
    try {
      setMessengerLinkChallenge(readMessengerWalletLink(window.location.hash));
      setMessengerLinkError('');
    } catch (error) {
      setMessengerLinkError(String(error?.message || 'This wallet-link request is invalid.'));
    } finally {
      window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`);
    }
  }, []);

  async function approveMessengerWalletLink() {
    if (!active || !messengerLinkChallenge) return;
    setMessengerLinkBusy(true);
    setMessengerLinkError('');
    try {
      await confirmMessengerWalletLink({
        challenge: messengerLinkChallenge,
        address: active.pubkey,
        seed32: active.seed32,
      });
      setMessengerLinkChallenge(null);
      setMessengerLinkDone(true);
      notify('This wallet is linked to the requested SatoshiCore Chat account.', 'ok');
    } catch (error) {
      setMessengerLinkError(String(error?.message || 'The wallet could not be linked. Start a new request from Chat.'));
    } finally {
      setMessengerLinkBusy(false);
    }
  }

  // Locking must destroy the seed bytes, not just drop the state reference:
  // an unreferenced Uint8Array is still readable until the GC runs. Reading the
  // session through a ref keeps the wipe correct even when an event handler
  // (background/pagehide) holds a stale closure.
  const activeRef = useRef(null);
  const lockEpoch = useRef(0);
  const pendingSeedsRef = useRef(new Set());
  // A row the wallet already shows is not news: the stream replays from
  // `since=0`, so the newest known ledger and the ids already announced keep a
  // page load from reporting months of history.
  const newestLedgerRef = useRef(0);
  const noticesSeenRef = useRef(new Set());
  const streamStartedRef = useRef(0);
  const lockWallet = useCallback((message) => {
    lockEpoch.current += 1;
    const current = activeRef.current;
    if (current?.pubkey) setChatAddress(current.pubkey);
    // The saved-history key comes from the seed, so it must not outlive the
    // session either. When the person asked for it, the stored history goes too.
    forgetArchiveKeys();
    if (current?.pubkey && readArchivePrefs().wipeOnLock) {
      void clearArchivedWallet(current.pubkey).catch(() => { /* storage may be unavailable */ });
    }
    if (current?.seed32) zeroSeed(current.seed32);
    for (const seed32 of pendingSeedsRef.current) zeroSeed(seed32);
    pendingSeedsRef.current.clear();
    activeRef.current = null;
    setActive(null);
    setUnlockPass('');
    setNewPass('');
    setImportSeed('');
    if (message) setToast({ text: message, kind: 'ok' });
  }, []);
  const activateWallet = useCallback((session) => {
    const previous = activeRef.current;
    if (previous?.seed32 && previous.seed32 !== session.seed32) zeroSeed(previous.seed32);
    if (session?.pubkey) setChatAddress(session.pubkey);
    activeRef.current = session;
    setActive(session);
  }, []);

  // Everything a session accumulated. `lockWallet` zeroes the signing key; this
  // also drops every screen state that belonged to the account — watch list,
  // balances, history, mint data, forms and open dialogs — so the next person
  // starts from the sign-in gate, not from the previous user's screen.
  const endSession = useCallback(() => {
    lockWallet();
    setChatAddress('');
    setWatchAddresses([]);
    setWatchPick('');
    setHistory([]);
    setChainHistory({ phase: 'idle', items: [], total: null, coverage: null, next: null, loadingMore: false, error: '' });
    setMintStatus({ phase: 'idle', data: null, timeline: [], unattributed: null, error: '' });
    // Signing out is a change of person: the stored notices for this address go
    // with the session, so the next one does not read the previous wallet's
    // payment history.
    if (typeof window !== 'undefined') clearAllStoredNotices(window.sessionStorage);
    setNotices([]);
    noticesSeenRef.current = new Set();
    newestLedgerRef.current = 0;
    setBalance(null);
    setReview(null);
    setAccountsOpen(false);
    setWalletDetails(null);
    setWalletRemoveState(null);
    setDest(''); setAmount(''); setCreateDest(false);
    setUnlockName('');
    setSwitchName(''); setSwitchPass('');
    setSwitchBalances({});
    setOverviewWalletStates({});
    setPrimaryAddress('');
    setProfileId('');
    setCustodyWallet(null);
    setCustodyPhase('idle');
    setSendRecipientBalances({});
    setToast(null);
    setPage(CHAT_RELAY_ENABLED ? 'chat' : 'overview');
    // A sign-out must not leave the panel busy: the same component instance is
    // still mounted behind the gate and serves the next sign-in.
    setBusy(false);
  }, [lockWallet]);

  // A sign-out — from Settings, from the account switcher, or from another tab
  // — ends the whole session, not just the Google identity.
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onSignedOut = () => endSession();
    window.addEventListener(ACCOUNT_SIGNED_OUT_EVENT, onSignedOut);
    return () => window.removeEventListener(ACCOUNT_SIGNED_OUT_EVENT, onSignedOut);
  }, [endSession]);

  // The auth callback is authoritative: a session that disappears without the
  // event (expired token, revoked access, another tab signing out) tears the
  // wallet down here too.
  const lastAccountUid = useRef('');
  useEffect(() => {
    const had = lastAccountUid.current;
    lastAccountUid.current = accountUid;
    if (had && had !== accountUid) endSession();
  }, [accountUid, endSession]);

  // An in-app route change unmounts this panel without a pagehide event, so
  // wipe the session buffer on unmount as well: a client-side navigation must
  // not leave signing-key bytes behind in a detached component.
  useEffect(() => () => {
    lockEpoch.current += 1;
    if (activeRef.current?.seed32) zeroSeed(activeRef.current.seed32);
    for (const seed32 of pendingSeedsRef.current) zeroSeed(seed32);
    pendingSeedsRef.current.clear();
    activeRef.current = null;
  }, []);

  // Lock immediately when the app leaves the foreground, and invalidate any
  // pending WebCrypto operation so an unlock cannot resurrect the session.
  useEffect(() => {
    // Locking on background is a guarantee, not an event to announce: on a
    // phone the user switches apps constantly, and the toast followed them
    // back over the unlock screen. The wallet still locks; the unlock form
    // already says so.
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        lockWallet();
      }
    };
    const onPageHide = () => lockWallet();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [lockWallet]);

  // Idle auto-lock: signing power must not outlive inattention. Any user
  // activity resets the timer; after the idle window the wallet locks via
  // lockWallet(), which wipes the seed. Default 5 min. The operator can tune
  // NEXT_PUBLIC_IDLE_LOCK_MS between 1 and 60 minutes, but cannot disable the
  // lock: values outside that range clamp instead of switching it off.
  const idleLockMs = Math.min(
    Math.max(Number(process.env.NEXT_PUBLIC_IDLE_LOCK_MS) || 5 * 60_000, 60_000),
    60 * 60_000,
  );
  useEffect(() => {
    if (!active) return undefined;
    let lastActive = Date.now();
    const bump = () => { lastActive = Date.now(); };
    const events = ['pointerdown', 'keydown', 'mousemove', 'wheel', 'touchstart'];
    events.forEach((ev) => window.addEventListener(ev, bump, { passive: true }));
    const timer = window.setInterval(() => {
      if (Date.now() - lastActive >= idleLockMs) {
        lockWallet('Wallet locked after inactivity — signing key cleared.');
      }
    }, 10_000);
    return () => {
      events.forEach((ev) => window.removeEventListener(ev, bump));
      window.clearInterval(timer);
    };
  }, [active, idleLockMs, lockWallet]);

  


  const configured = isGatewayConfigured();

  // Google sign-in restores the account's custody record on any device. New
  // Google accounts get their first key on the gateway; a pre-custody local
  // wallet is never replaced and must be unlocked once to migrate its exact
  // existing address. A known linked address without a local key is not
  // silently replaced with a different account.
  useEffect(() => {
    const generation = ++custodyGeneration.current;
    let alive = true;
    const isCurrent = () => alive && generation === custodyGeneration.current;
    if (!SHOW_GOOGLE_ACCOUNT || !accountUid || !accountEmail || !configured) {
      setCustodyWallet(null);
      setCustodyPhase('idle');
      return () => { alive = false; };
    }

    async function restoreAccountWallet() {
      setCustodyPhase('loading');
      let result;
      try {
        result = await getCustodialWallet();
      } catch (error) {
        if (error?.status !== 404) throw error;
        const ownedLocal = keystoreList().filter((wallet) =>
          ownerOf(wallet.name).trim().toLowerCase() === accountEmail.trim().toLowerCase());
        const profile = await readMyProfile().catch(() => null);
        if (ownedLocal.length) {
          if (isCurrent()) setCustodyPhase('migration');
          return;
        }
        if (profile?.primaryAddress && ACCOUNT_RE.test(profile.primaryAddress)) {
          if (isCurrent()) setCustodyPhase('restore');
          return;
        }
        result = await getCustodialWallet({ create: true });
      }
      const localMatch = keystoreList().find((wallet) => wallet.pubkey === result?.address);
      const baseName = localMatch?.name || walletNameForAccount(accountEmail);
      const collision = keystoreList().some((wallet) => wallet.name === baseName && wallet.pubkey !== result?.address);
      const name = collision ? `${baseName.slice(0, 20)} · Google` : baseName;
      const session = sessionFromCustody(result, name);
      if (!isCurrent() || generation !== custodyGeneration.current) {
        zeroSeed(session.seed32);
        return;
      }
      setCustodyWallet({ name, pubkey: session.pubkey });
      setCustodyPhase('ready');
      setUnlockName(name);
      if (!activeRef.current) activateWallet(session);
      else zeroSeed(session.seed32);
    }

    restoreAccountWallet().catch(() => {
      if (isCurrent()) setCustodyPhase('error');
    });
    return () => { alive = false; };
  }, [accountUid, accountEmail, configured, activateWallet, custodyRetry]);

  const verifyNetwork = useCallback(async () => {
    if (!configured) {
      setNet({ ok: false, network: null, reason: 'gateway not configured' });
      return null;
    }
    const r = await verifyNetworkIdentity();
    setNet(r);
    if (r.ok) {
      try { setFee(await estimateFee()); } catch { setFee(null); }
      try { setReserve(Number((await getChainInfo())?.info?.ledger?.baseReserve || 0)); }
      catch { setReserve(null); }
    }
    return r;
  }, [configured]);

  // What this browser may list for the session in progress. A wallet bound to
  // another account stays encrypted on disk — nothing is deleted — but its name
  // is not shown, so a shared browser does not hand the next person the
  // previous person's wallet list. Without the bound account, only unbound
  // wallets are listed. Signing back in as the bound account brings the rest back.
  const visibleWallets = useCallback(() => (
    (() => {
      const local = walletsForAccount(keystoreList(), accountEmail, { signInRequired });
      if (!custodyWallet || local.some((wallet) => wallet.pubkey === custodyWallet.pubkey)) return local;
      return [...local, { name: custodyWallet.name, pubkey: custodyWallet.pubkey, custodial: true }];
    })()
  ), [accountEmail, custodyWallet, signInRequired]);

  const refreshWallets = useCallback(() => {
    const listed = visibleWallets();
    setWallets(listed);
    setBiometricWallets(biometricWalletNames().filter((name) => listed.some((w) => w.name === name)));
    const accountWallet = listed.find((wallet) => accountEmail
      && ownerOf(wallet.name).toLowerCase() === accountEmail.trim().toLowerCase());
    const suggested = accountEmail ? walletNameForAccount(accountEmail) : '';
    const selected = accountWallet
      || listed.find((wallet) => wallet.name === suggested)
      || listed[0];
    setUnlockName((current) => current && listed.some((wallet) => wallet.name === current)
      ? current : selected?.name || '');
  }, [accountEmail, visibleWallets]);

  // The list depends on who is signed in, so it is rebuilt whenever that
  // changes — including sign-out, where it must empty.
  useEffect(() => { refreshWallets(); }, [refreshWallets]);

  // Signing in with Google pre-fills the wallet name, so a first wallet needs
  // one thing typed — the password — instead of a form. Only ever fills an
  // empty field, never overwrites what the user already typed.
  useEffect(() => {
    if (!accountEmail) return;
    setNewName((current) => current || walletNameForAccount(accountEmail));
  }, [accountEmail]);

  const refreshBalance = useCallback(async (pubkey) => {
    // A brand-new (unfunded) account reads as HTTP 404 from the gateway —
    // desktop parity: show exact 0 with a NOT-FUNDED badge, never "…".
    try {
      const r = await getAccount(pubkey);
      if (r.status === 'ok') {
        setBalance(r.balance128 ?? String(r.balance));
        setFunded(true);
      } else {
        setBalance('0');
        setFunded(false);
      }
    } catch (err) {
      if (err?.status === 404) { setBalance('0'); setFunded(false); }
      else { setBalance(null); setFunded(null); }
    }
  }, []);

  useEffect(() => { void verifyNetwork(); }, [verifyNetwork]);

  // Read the live, Mainnet-gated policy only for an unlocked address with no
  // on-chain account. This is discovery only; opening still requires a tap.
  useEffect(() => {
    let alive = true;
    setSelfOpenPolicy(null);
    if (!active?.pubkey || funded !== false || !net?.ok || net.network !== EXPECTED_NETWORK_ID) {
      return () => { alive = false; };
    }
    getSponsorshipPolicy().then((policy) => {
      if (!alive) return;
      const walletOpen = policy?.walletOpen || policy;
      const gate = selfOpenGate({
        network: net.network,
        expectedNetwork: EXPECTED_NETWORK_ID,
        protocolVersion: walletOpen?.protocolVersion ?? policy?.protocolVersion,
      });
      setSelfOpenPolicy({
        available: gate.available && walletOpen?.selfOpenAvailable === true,
        reason: gate.reason || (walletOpen?.selfOpenAvailable === true
          ? null : 'Free wallet opening is not enabled by the live Mainnet policy.'),
      });
    }).catch(() => {
      if (alive) setSelfOpenPolicy({ available: false, reason: 'Could not check the live Mainnet wallet-opening policy. Retry in a moment.' });
    });
    return () => { alive = false; };
  }, [active?.pubkey, funded, net?.ok, net?.network]);

  // Ledger height for the policy-issuance figure: public, cheap, key-free, so
  // it can run every few seconds whether or not a wallet is unlocked.
  useEffect(() => {
    if (!configured) return undefined;
    let alive = true;
    const tick = async () => {
      try {
        const info = await getChainInfo();
        const num = info?.info?.ledger?.num;
        if (alive && num != null) setLiveLedger(Number(num));
      } catch {
        // A miss keeps the last value; nothing is invented.
      }
    };
    void tick();
    const id = window.setInterval(tick, 4000);
    return () => { alive = false; window.clearInterval(id); };
  }, [configured]);
  // A picked address wins only while it is still linked; otherwise the
  // account's primary wallet, and failing that the first linked one.
  const watchAddress = watchAddresses.includes(watchPick)
    ? watchPick
    : (watchAddresses.includes(primaryAddress) ? primaryAddress : (watchAddresses[0] || ''));
  // Mint status belongs to the wallet the Founder Mint pays and to no other:
  // the unlocked wallet in view, or a linked watch-only address for it.
  const mintVisible = seesMintStatus(active?.pubkey || watchAddress);
  // Every wallet this account may see contributes its saved chat list, so the
  // Chats tab still lists conversations while the wallet is locked. These are
  // public addresses from the device's own storage, never key material.
  const chatAddresses = useMemo(
    () => wallets.map((wallet) => wallet.pubkey).filter(Boolean),
    [wallets],
  );
  // While no wallet is unlocked, use the last chat address or the first visible
  // wallet address so the saved chat list and inbox still have a stable owner.
  const chatOwnerAddress = active?.pubkey || chatAddress || watchAddress || wallets[0]?.pubkey || '';
  // The bottom-nav badge reads the same snapshot as the Chats list — addresses
  // and integer counts, never message text — and refreshes when a poll writes
  // new counts. Duplicates are removed: an unlocked wallet can also be in the
  // saved list, and its counts must not be added twice.
  const navChatOwners = useMemo(() => {
    const owners = [chatOwnerAddress, ...chatAddresses]
      .map((value) => String(value || '').toUpperCase())
      .filter(Boolean);
    return Array.from(new Set(owners));
  }, [chatOwnerAddress, chatAddresses]);
  const navChatAddress = String(active?.pubkey || chatOwnerAddress || '').toUpperCase();
  const navChatUnlocked = Boolean(active?.seed32 && navChatAddress);
  useEffect(() => {
    if (typeof window === 'undefined' || navChatOwners.length === 0) { setNavUnread(0); return undefined; }
    const refresh = () => {
      // Mirror the list exactly: the open wallet's own counts while unlocked, and
      // the merged per-wallet snapshots while locked (same rule ChatPanel uses).
      const counts = navChatUnlocked
        ? readUnreadSnapshot(navChatAddress).counts
        : mergeUnreadSnapshots(navChatOwners).counts;
      setNavUnread(Object.values(counts).reduce((sum, value) => sum + value, 0));
    };
    refresh();
    return subscribeUnreadSnapshots(refresh);
  }, [navChatUnlocked, navChatAddress, navChatOwners]);

  // Chat contacts are the other side of transfers this address already has, so
  // nobody can start a conversation with a wallet that never touched this one.
  const chatContacts = Array.from(new Set((chainHistory.items || [])
    .map((item) => String(item.counterparty || '').toUpperCase())
    .filter((address) => /^G[A-Z0-9]{55}$/.test(address)
      && address !== (active?.pubkey || watchAddress || '').toUpperCase())))
    .slice(0, 20);

  useEffect(() => {
    if (active) {
      void refreshBalance(active.pubkey);
      setHistory(historyLoad(active.name));
    } else if (chatOwnerAddress) {
      // Read-only balance for the linked address. No key, no history of ours:
      // this wallet never signed anything from this device.
      void refreshBalance(chatOwnerAddress);
      setHistory([]);
    } else { setBalance(null); setHistory([]); }
  }, [active, chatOwnerAddress, refreshBalance]);

  // Follow the website account: if it has a linked address and this device has
  // no wallet of its own, the wallet opens in watch-only mode instead of the
  // create/import forms. Signing in is not enough to spend anything — the link
  // is a public pointer, and every send path still requires a local key.
  useEffect(() => {
    if (!SHOW_GOOGLE_ACCOUNT) return undefined;
    if (!isFirebaseWebConfigured()) {
      setAccountReady(true);
      return undefined;
    }
    let alive = true;
    let unsubscribe = () => {};
    loadGoogleAuth().then(({ auth, authSdk }) => {
      if (!alive) return;
      unsubscribe = authSdk.onAuthStateChanged(auth, (user) => {
        const uid = user?.uid || '';
        if (alive) setAccountEmail(user?.email || '');
        if (alive) setAccountUid(uid);
        if (alive) setAccountReady(true);
      }, () => {
        // A session read failure must not leave the panel stuck on "checking";
        // with no confirmed account the gate stays closed.
        if (alive) setAccountReady(true);
      });
    }).catch(() => {
      // An unavailable auth SDK must release the loading state, never the gate.
      if (alive) setAccountReady(true);
    });
    return () => { alive = false; unsubscribe(); };
  }, []);

  // Which linked wallet this account calls primary. Read with the list so the
  // two cannot disagree, and re-read when Settings changes either one.
  useEffect(() => {
    if (!accountUid) { setPrimaryAddress(''); setProfileId(''); return undefined; }
    let alive = true;
    const reload = () => {
      readMyProfile().then((doc) => {
        if (!alive) return;
        setPrimaryAddress(doc?.primaryAddress || '');
        setProfileId(doc?.profileId || '');
      }).catch(() => { /* no profile yet, or no database: no preference */ });
    };
    reload();
    window.addEventListener('nsat:links-changed', reload);
    window.addEventListener('nsat:profile-changed', reload);
    return () => {
      alive = false;
      window.removeEventListener('nsat:links-changed', reload);
      window.removeEventListener('nsat:profile-changed', reload);
    };
  }, [accountUid]);

  // The linked-wallet list is read once per account and again whenever Settings
  // changes it. Without this, linking or removing a wallet left this screen
  // showing the old set until a reload.
  useEffect(() => {
    if (!accountUid) { setWatchAddresses([]); return undefined; }
    let alive = true;
    const reload = () => {
      pullLinkedAddressesForUser(accountUid).then((list) => {
        if (alive) setWatchAddresses(list);
      }).catch(() => { /* no database yet: leave the wallet as it is */ });
    };
    reload();
    window.addEventListener('nsat:links-changed', reload);
    return () => { alive = false; window.removeEventListener('nsat:links-changed', reload); };
  }, [accountUid]);

  // Activity reads the indexer for the address on screen, so older transfers
  // (and transfers signed elsewhere) appear. Read-only: no key, no signing.
  useEffect(() => {
    const address = active?.pubkey || watchAddress;
    if (page !== 'activity') return undefined;
    if (!address) {
      setChainHistory({ phase: 'none', items: [], total: null, coverage: null, next: null, loadingMore: false, error: '' });
      return undefined;
    }
    if (!isIndexerConfigured()) {
      setChainHistory({ phase: 'unavailable', items: [], total: null, coverage: null, next: null, loadingMore: false, error: 'indexer not configured' });
      return undefined;
    }
    let cancelled = false;
    setChainHistory({ phase: 'loading', items: [], total: null, coverage: null, next: null, loadingMore: false, error: '' });
    getAccountHistory(address, { limit: HISTORY_PAGE })
      .then((doc) => {
        if (cancelled) return;
        const items = Array.isArray(doc?.items) ? doc.items : [];
        setChainHistory({
          phase: 'ready',
          items,
          total: Number.isFinite(Number(doc?.total)) ? Number(doc.total) : items.length,
          coverage: doc?.coverage || null,
          next: doc?.next_cursor || null,
          loadingMore: false,
          error: '',
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setChainHistory({ phase: 'unavailable', items: [], total: null, coverage: null, next: null, loadingMore: false, error: String(err?.message || err) });
      });
    return () => { cancelled = true; };
  }, [page, active?.pubkey, watchAddress]);

  // Founder Mint is close-level accounting carried in the ledger header. Read it
  // from the index (the header itself), never recomputed from a policy rate.
  // It is read only when the wallet in view is the one the mint pays: other
  // wallets are not involved in it, so neither the read nor the card is for them.
  //
  // Every ledger close writes a new heartbeat and grows totalCoins, so a single
  // read freezes the figure the moment Activity opens. While the page is on
  // screen it is re-read on an interval, and again as soon as the tab becomes
  // visible — the card therefore shows the latest indexed header, not the one
  // that happened to be current at the first click.
  useEffect(() => {
    if (page !== 'activity' || !mintVisible || !isIndexerConfigured()) return undefined;
    let cancelled = false;
    let inFlight = false;
    const read = async ({ first = false } = {}) => {
      if (inFlight) return;
      inFlight = true;
      if (first) {
        setMintStatus({ phase: 'loading', data: null, timeline: [], unattributed: null, fetchedAt: null, error: '' });
      }
      try {
        const doc = await getMintStatus();
        if (cancelled) return;
        setMintStatus({
          phase: 'ready',
          data: doc?.mint || null,
          // Issuance eras derived by the index from consecutive header
          // totalCoins deltas, plus the growth they cannot attribute.
          timeline: Array.isArray(doc?.timeline) ? doc.timeline : [],
          unattributed: doc?.timeline_unattributed ?? null,
          fetchedAt: Date.now(),
          error: '',
        });
      } catch (err) {
        if (cancelled) return;
        // A refresh that fails must not blank the last known header: it stays
        // on screen, and the error travels with it.
        setMintStatus((cur) => (cur.data
          ? { ...cur, phase: 'ready', error: String(err?.message || err) }
          : {
            phase: 'unavailable', data: null, timeline: [], unattributed: null,
            fetchedAt: null, error: String(err?.message || err),
          }));
      } finally {
        inFlight = false;
      }
    };
    void read({ first: true });
    // The API is a live header read; avoid reusing the 5-second HTTP cache.
    // Poll at that same cadence so normal ledger closes are reflected promptly.
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void read();
    }, 5_000);
    const onVisible = () => {
      if (document.visibilityState === 'visible') void read();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [page, mintVisible]);

  // One older page, appended. Paging stops on an error and says so rather than
  // silently ending the list as if it were complete.
  const loadOlderHistory = useCallback(async () => {
    const address = active?.pubkey || watchAddress;
    const before = chainHistory.next;
    if (!address || !before || chainHistory.loadingMore) return;
    setChainHistory((cur) => ({ ...cur, loadingMore: true, error: '' }));
    try {
      const doc = await getAccountHistory(address, { limit: HISTORY_PAGE, before });
      setChainHistory((cur) => ({
        ...cur,
        phase: 'ready',
        items: mergeHistory(cur.items, doc),
        total: Number.isFinite(Number(doc?.total)) ? Number(doc.total) : cur.total,
        coverage: doc?.coverage || cur.coverage,
        next: doc?.next_cursor || null,
        loadingMore: false,
      }));
    } catch (err) {
      setChainHistory((cur) => ({
        ...cur,
        loadingMore: false,
        error: `Could not load older transfers (${String(err?.message || err)}).`,
      }));
    }
  }, [active?.pubkey, watchAddress, chainHistory.next, chainHistory.loadingMore]);

  // Read the signed-in account's other linked wallets for the Send shortcuts.
  // Their public balances are informational only; the sender's local key remains
  // the sole authority for signing, and the normal review gate is unchanged.
  useEffect(() => {
    const recipients = watchAddresses.filter((address) => address && address !== active?.pubkey);
    if (page !== 'send' || recipients.length === 0) return undefined;
    let cancelled = false;
    setSendRecipientBalances((current) => {
      const next = {};
      for (const address of recipients) {
        next[address] = current[address] ?? { kind: 'loading', value: null };
      }
      return next;
    });
    Promise.all(recipients.map(async (address) => {
      let entry;
      try { entry = readAccountBalance(await getAccount(address)); }
      catch { entry = { kind: 'unavailable', value: null }; }
      if (!cancelled) setSendRecipientBalances((current) => ({ ...current, [address]: entry }));
    }));
    return () => { cancelled = true; };
  }, [page, watchAddresses, active?.pubkey]);

  // A notice belongs to one wallet. Switching the wallet, or a new watch
  // address, starts a fresh list; the previous wallet's payments are not left
  // on screen for the next person. What was already announced stays remembered
  // (keyed by address), so a stream replay cannot toast the same payment twice.
  useEffect(() => {
    newestLedgerRef.current = 0;
    streamStartedRef.current = Date.now();
    const address = active?.pubkey || watchAddress;
    // The lock that fires when the app leaves the foreground must not erase what
    // the wallet was told: restoring this address's last notices is what lets a
    // recipient read them on the way back.
    const stored = address && typeof window !== 'undefined'
      ? loadStoredNotices(window.sessionStorage, address)
      : [];
    for (const notice of stored) {
      noticesSeenRef.current.add(`${String(address).toUpperCase()}:${notice.id}`);
    }
    setNotices(stored);
  }, [active?.pubkey, watchAddress]);

  // Whatever the history already shows is not news, so it becomes the floor for
  // the stream that replays from `since=0`.
  useEffect(() => {
    const newest = Number(chainHistory.items?.[0]?.ledger);
    if (chainHistory.phase === 'ready' && Number.isFinite(newest) && newest > 0) {
      newestLedgerRef.current = Math.max(newestLedgerRef.current, newest);
    }
  }, [chainHistory]);

  // One notice per confirmed row, for the sender and for the recipient: the
  // index writes the row for both accounts, and it only writes it once the
  // ledger result is attached. A failed payment is announced as failed instead
  // of as a payment, because only the fee moved.
  const announceTransfer = useCallback((rawData, address) => {
    let row = null;
    try { row = JSON.parse(rawData || 'null'); } catch { return; }
    if (!row || typeof row !== 'object') return;
    const notice = buildTransferNotice(row);
    if (!notice) return;
    // The same ledger row can arrive more than once (an `EventSource`
    // reconnect replays from its cursor, and a dev re-mount opens a second
    // stream). One announcement per address per row, not one per delivery.
    const seenKey = `${String(address || '').toUpperCase()}:${notice.id}`;
    if (noticesSeenRef.current.has(seenKey)) return;
    if (!isNewTransfer(row, {
      baselineLedger: newestLedgerRef.current,
      startedAt: streamStartedRef.current,
    })) return;
    noticesSeenRef.current.add(seenKey);
    if (notice.ledger) newestLedgerRef.current = Math.max(newestLedgerRef.current, notice.ledger);
    setNotices((current) => {
      const next = addNotice(current, notice);
      if (typeof window !== 'undefined') saveStoredNotices(window.sessionStorage, address, next);
      return next;
    });
    notify(`${notice.title}${notice.detail ? ` — ${notice.detail}` : ''}`,
      notice.failed ? 'err' : 'ok');
  }, [notify]);

  // Recipient/sender balance notifications.
  //
  // The index emits an event for every row it COMMITS (after the ledger result
  // is link-confirmed), so a balance refresh is triggered by verified ledger
  // application instead of a fixed timer. If the stream is unavailable — no
  // indexer configured, proxy buffering, EventSource missing — the shared
  // startBalanceRefresh() poller keeps the wallet usable (its contract lives in
  // lib/walletBalanceRefresh.mjs and tests/balance-refresh.test.mjs).
  // EventSource reconnects on its own and replays from `Last-Event-ID`, so a
  // dropped connection does not lose the transfer that caused the refresh.
  useEffect(() => {
    // The address on screen, unlocked or watch-only: the recipient of a payment
    // is often watching an address they hold on another device.
    const pubkey = active?.pubkey || watchAddress;
    if (!pubkey) return undefined;
    let closed = false;
    let stream = null;
    let stopPolling = null;
    const startPolling = () => {
      if (stopPolling || closed) return;
      stopPolling = startBalanceRefresh(pubkey, refreshBalance, window);
    };
    if (!isIndexerConfigured() || typeof window === 'undefined' || !window.EventSource) {
      startPolling();
      return () => { closed = true; stopPolling?.(); };
    }
    try {
      stream = new window.EventSource(accountEventsUrl(pubkey, 0));
      stream.addEventListener('tx', (event) => {
        void refreshBalance(pubkey);
        announceTransfer(event?.data, pubkey);
      });
      stream.addEventListener('error', () => {
        // The stream is bounded (the indexer closes it after ~1 minute) and a
        // proxy can buffer it; poll until EventSource reconnects.
        startPolling();
      });
    } catch {
      startPolling();
    }
    return () => {
      closed = true;
      if (stream) stream.close();
      stopPolling?.();
    };
  }, [active?.pubkey, watchAddress, refreshBalance, announceTransfer]);

  // Re-check one stored transfer against the exact-hash endpoint. This never
  // upgrades a row to "confirmed" without a ledger result for that hash.
  const recheckTransfer = useCallback(async (entry) => {
    if (!active?.name || !entry?.txhash) return;
    if (!isIndexerConfigured()) { notify('No indexer configured — cannot read the ledger result.', 'err'); return; }
    try {
      const verdict = await waitForConfirmation(entry.txhash, { timeoutMs: 8_000 });
      if (verdict.status === 'confirmed' || verdict.status === 'failed') {
        setHistory(historyPatch(active.name, entry.txhash, {
          status: verdict.status, ledger: verdict.ledger,
          ledger_hash: verdict.ledger_hash, result_code: verdict.result_code,
          evidence: verdict.evidence, confirmed_at: verdict.confirmation_time,
        }));
        notify(`Ledger ${verdict.ledger}: ${verdict.result_code}.`, verdict.status === 'confirmed' ? 'ok' : 'err');
      } else {
        notify(`Still ${verdict.status}${verdict.reason ? ` (${verdict.reason})` : ''} — no ledger result for this hash yet.`, 'warn');
      }
    } catch (err) { notify(String(err.message || err), 'err'); }
  }, [active?.name, notify]);

  // ---------------- wallet actions (logic unchanged from the audited build) ----
  async function doCreate(e) {
    e.preventDefault();
    // A form submitted without a real user click can skip the browser's
    // `required` check, and an unnamed wallet is a blank row nobody can pick.
    if (!newName.trim()) {
      notify('Give the wallet a name first.', 'err');
      return;
    }
    const operationEpoch = lockEpoch.current;
    setBusy(true);
    try {
      const r = await keystoreCreate(newName.trim(), newPass);
      const seed32 = decodeSeed(r.seedS);
      r.seedS = '';
      if (operationEpoch !== lockEpoch.current) {
        zeroSeed(seed32);
        return;
      }
      setWallets(visibleWallets());
      // The freshly created seed stays in this closure's memory only —
      // the same trust level as an explicit Unlock.
      activateWallet({ name: r.name, pubkey: r.pubkeyG, seed32 });
      setNewName(''); setNewPass(''); setImportSeed('');
      setAccountsOpen(false);
      setWalletManagerView('list');
      // A wallet created while signed in belongs to that account, so a later
      // account on this browser cannot adopt it.
      if (accountEmail) bindOwner(r.name, accountEmail);
      notify(`Wallet "${r.name}" created. Export the encrypted backup NOW (Settings) and store it privately — it is the only copy.`, 'ok');
      // Only refreshes a Drive backup this session already has access to; it
      // never opens a Google window on its own.
      void backupSilentlyAfterChange(r.name);
    } catch (err) { notify(String(err.message || err), 'err'); }
    finally {
      setNewPass('');
      setImportSeed('');
      setBusy(false);
    }
  }

  async function doImport(e) {
    e.preventDefault();
    if (!newName.trim()) {
      notify('Give the wallet a name first.', 'err');
      return;
    }
    const operationEpoch = lockEpoch.current;
    setBusy(true);
    try {
      const r = await keystoreImport(newName.trim(), importSeed.trim(), newPass);
      const seed32 = decodeSeed(r.seedS);
      r.seedS = '';
      if (operationEpoch !== lockEpoch.current) {
        zeroSeed(seed32);
        return;
      }
      setWallets(visibleWallets());
      activateWallet({ name: r.name, pubkey: r.pubkeyG, seed32 });
      setNewName(''); setNewPass(''); setImportSeed('');
      setAccountsOpen(false);
      setWalletManagerView('list');
      notify(`Wallet "${r.name}" imported.`, 'ok');
      void backupSilentlyAfterChange(r.name);
    } catch (err) { notify(String(err.message || err), 'err'); }
    finally {
      setNewPass('');
      setImportSeed('');
      setBusy(false);
    }
  }

  // A new or imported wallet is bound to the signed-in account and, when this
  // page already has Drive access, re-uploaded as ciphertext. Failures stay
  // silent here: Settings owns the visible status and the manual button.
  async function backupSilentlyAfterChange(name) {
    try {
      const result = await backupSilently(keystoreExport());
      if (result.backedUp && result.email) {
        bindOwner(name, result.email);
        // A silent upload counts: the copy in Drive is current again, and it
        // covers the wallet that was just added.
        recordDriveBackup(result.email, result.modifiedTime ? new Date(result.modifiedTime) : new Date(), {
          wallets: keystoreList().map((wallet) => wallet.pubkey),
        });
        setWallets(visibleWallets());
      }
    } catch { /* no session, no Drive grant, or offline: manual backup remains */ }
  }

  // A single wallet needs no picker: locking clears the selection, so the one
  // visible wallet is the target instead of leaving Unlock disabled.
  const unlockTarget = unlockName || (wallets.length === 1 ? wallets[0].name : '');

  async function doUnlock(e) {
    e.preventDefault();
    const name = unlockTarget;
    if (!name) return;
    const local = visibleWalletNamed(keystoreList(), accountEmail, name, { signInRequired });
    if (custodyWallet?.name === name && (!local || local.pubkey === custodyWallet.pubkey)) {
      const ok = await unlockWithGoogle(name);
      if (ok) setUnlockName('');
      return;
    }
    const password = unlockPass;
    setUnlockPass('');
    const ok = await unlockWithPassword(name, password);
    if (ok) setUnlockName('');
  }

  async function unlockWithGoogle(name = custodyWallet?.name) {
    if (!name || !custodyWallet || name !== custodyWallet.name) return false;
    const operationEpoch = lockEpoch.current;
    setBusy(true);
    try {
      const result = await getCustodialWallet();
      if (result?.address !== custodyWallet.pubkey) throw new Error('The Google wallet address changed. Signing was stopped.');
      const session = sessionFromCustody(result, name);
      if (operationEpoch !== lockEpoch.current || !accountUid) {
        zeroSeed(session.seed32);
        return false;
      }
      activateWallet(session);
      notify('Wallet unlocked with your Google account.', 'ok');
      return true;
    } catch (error) {
      notify(String(error?.message || 'Could not unlock this wallet. Sign in with Google again and retry.'), 'err');
      return false;
    } finally { setBusy(false); }
  }

  // One unlock path for both the sign-in card and the account switcher. The
  // password is only ever held for the duration of the call; the session it
  // produces replaces any previous one through activateWallet(), which wipes
  // the previous seed first.
  async function unlockWithPassword(name, password) {
    // Visibility is decided BEFORE any decryption. A wallet that belongs to
    // another account stays hidden even when its name is typed exactly: the
    // request is refused while it is still just a name, so no seed is ever
    // unwrapped for a wallet this session may not use.
    const entry = visibleWalletNamed(keystoreList(), accountEmail, name, { signInRequired });
    if (!entry) {
      notify('That wallet is not available in this session. Sign in with the account it belongs to, or check the name.', 'err');
      return false;
    }
    const operationEpoch = lockEpoch.current;
    setBusy(true);
    try {
      const seed32 = await keystoreUnlock(name, password);
      if (operationEpoch !== lockEpoch.current) {
        zeroSeed(seed32);
        return false;
      }
      if (custodyPhase === 'migration' && accountUid) {
        try {
          const migrated = await getCustodialWallet({ seed: encodeSeed(seed32), address: entry.pubkey });
          if (operationEpoch !== lockEpoch.current || !accountUid) {
            zeroSeed(seed32);
            return false;
          }
          if (migrated.address !== entry.pubkey) throw new Error('wallet_address_mismatch');
          setCustodyWallet({ name, pubkey: entry.pubkey });
          setCustodyPhase('ready');
          notify('Wallet moved to Google account recovery. This password is no longer needed to unlock it.', 'ok');
        } catch {
          // Keep the old device key usable if the custody service is not ready;
          // no local record is replaced and the existing address is preserved.
          notify('Wallet opened on this device. Google recovery setup is incomplete; your wallet was not changed.', 'warn');
        }
      }
      // The keystore's own integrity check proves the decrypted seed belongs to
      // this entry's address, so the visible address is the one we sign with.
      activateWallet({ name, pubkey: entry.pubkey, seed32 });
      notify(`Wallet "${name}" unlocked.`, 'ok');
      return true;
    } catch (err) {
      notify(String(err?.message || err), 'err');
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function unlockWithDevice(name = unlockName) {
    const entry = visibleWallets().find((wallet) => wallet.name === name);
    if (!entry || !hasBiometricUnlock(name)) {
      notify('Device unlock is not set up for this wallet. Use its password.', 'err');
      return false;
    }
    const operationEpoch = lockEpoch.current;
    setBusy(true);
    try {
      const seed32 = await unlockWithBiometric(name, entry.pubkey);
      if (operationEpoch !== lockEpoch.current) {
        zeroSeed(seed32);
        return false;
      }
      activateWallet({ name, pubkey: entry.pubkey, seed32 });
      setUnlockName('');
      notify(`Wallet "${name}" unlocked on this device.`, 'ok');
      return true;
    } catch (err) {
      notify(String(err.message || 'Device unlock failed. Use the wallet password.'), 'err');
      return false;
    } finally {
      setBusy(false);
    }
  }

  // The homepage shows whether each local wallet has been created on-chain.
  // Public account lookups need no unlock and never access key material.
  useEffect(() => {
    if (page !== 'overview' || wallets.length === 0) return undefined;
    let cancelled = false;
    setOverviewWalletStates((current) => {
      const next = {};
      for (const wallet of wallets) {
        next[wallet.name] = current[wallet.name]?.pubkey === wallet.pubkey
          ? current[wallet.name]
          : { pubkey: wallet.pubkey, balance: { kind: 'loading', value: null } };
      }
      return next;
    });
    Promise.all(wallets.map(async (wallet) => {
      let balanceState;
      try { balanceState = readAccountBalance(await getAccount(wallet.pubkey)); }
      catch { balanceState = { kind: 'unavailable', value: null }; }
      if (!cancelled) {
        setOverviewWalletStates((current) => ({
          ...current,
          [wallet.name]: { pubkey: wallet.pubkey, balance: balanceState },
        }));
      }
    }));
    return () => { cancelled = true; };
  }, [page, wallets]);

  // Balances inside the switcher come from a read-only lookup of each public
  // address — no key involved — so a locked wallet can still show its amount
  // and a person can pick by balance. One failure only affects its own row.
  useEffect(() => {
    if (!accountsOpen || wallets.length === 0) return undefined;
    let cancelled = false;
    setSwitchBalances((cur) => {
      const next = {};
      for (const w of wallets) next[w.name] = cur[w.name] ?? { kind: 'loading', value: null };
      return next;
    });
    (async () => {
      for (const w of wallets) {
        if (!w.pubkey) continue;
        let entry;
        try {
          entry = readAccountBalance(await getAccount(w.pubkey));
        } catch {
          entry = { kind: 'unavailable', value: null };
        }
        if (cancelled) return;
        setSwitchBalances((cur) => ({ ...cur, [w.name]: entry }));
      }
    })();
    return () => { cancelled = true; };
  }, [accountsOpen, wallets]);

  async function toggleBiometricUnlock() {
    if (!active?.seed32) {
      notify('Unlock this wallet with its password before setting up device unlock.', 'err');
      return;
    }
    const name = active.name;
    if (hasBiometricUnlock(name)) {
      removeBiometricUnlock(name);
      setBiometricWallets(biometricWalletNames());
      notify('Device unlock removed from this browser. Your wallet password still works.', 'ok');
      return;
    }
    const session = activeRef.current;
    const operationEpoch = lockEpoch.current;
    const canContinue = () => operationEpoch === lockEpoch.current && activeRef.current === session;
    const seed32 = session.seed32.slice();
    pendingSeedsRef.current.add(seed32);
    setBusy(true);
    try {
      await enableBiometricUnlock({
        name, pubkey: active.pubkey, seed32,
        shouldCancel: () => !canContinue(),
      });
      if (!canContinue()) return;
      setBiometricWallets(biometricWalletNames());
      notify('Device unlock enabled for this browser. Keep using your wallet password as a backup.', 'ok');
    } catch (err) {
      notify(String(err.message || err), 'err');
    } finally {
      zeroSeed(seed32);
      pendingSeedsRef.current.delete(seed32);
      setBusy(false);
    }
  }

  function doLock() {
    lockWallet('Wallet locked — signing key cleared from memory.');
  }

  async function checkWalletRemoval(wallet) {
    if (!wallet?.name || !wallet?.pubkey || wallet.name !== walletDetails?.name) return;
    setBusy(true);
    setWalletRemoveState({ phase: 'checking', message: 'Checking the live network…' });
    try {
      const identity = await verifyNetworkIdentity();
      if (!identity.ok || identity.network !== EXPECTED_NETWORK_ID) {
        throw new Error('Could not verify NSAT Mainnet. The wallet was not removed. Try again when the network is available.');
      }
      const account = await getAccount(wallet.pubkey);
      if (account?.status !== 'not_found') {
        throw new Error('This address has an on-chain account (or an unexpected response). It was not removed. Move any funds or retain the wallet safely.');
      }
      setWalletRemoveState({ phase: 'confirm', message: 'Mainnet confirms this address has no on-chain account. Confirm only if you have another backup or no longer need this key.' });
    } catch (error) {
      setWalletRemoveState({ phase: 'error', message: String(error?.message || 'Wallet was not removed.') });
    } finally {
      setBusy(false);
    }
  }

  async function confirmRemoveWallet(wallet) {
    if (!wallet?.name || !wallet?.pubkey || wallet.name !== walletDetails?.name
      || walletRemoveState?.phase !== 'confirm') return;
    setBusy(true);
    setWalletRemoveState({ phase: 'checking', message: 'Rechecking Mainnet before removal…' });
    try {
      const identity = await verifyNetworkIdentity();
      if (!identity.ok || identity.network !== EXPECTED_NETWORK_ID) {
        throw new Error('Could not verify NSAT Mainnet. The wallet was not removed.');
      }
      const account = await getAccount(wallet.pubkey);
      if (account?.status !== 'not_found') {
        throw new Error('The address now has an on-chain account or returned an unexpected response. The wallet was not removed.');
      }
      if (activeRef.current?.name === wallet.name) lockWallet();
      const removed = keystoreRemove(wallet.name);
      if (!removed) throw new Error('The wallet was not found in this device’s keystore.');
      removeBiometricUnlock(wallet.name);
      historyClear(wallet.name);
      unbindOwner(wallet.name);
      setWalletDetails(null);
      setWalletManagerView('list');
      refreshWallets();
      setOverviewWalletStates((current) => {
        const next = { ...current };
        delete next[wallet.name];
        return next;
      });
      setSwitchBalances((current) => {
        const next = { ...current };
        delete next[wallet.name];
        return next;
      });
      setWalletRemoveState(null);
      notify(`“${wallet.name}” was removed from this device. Its Google Drive backup was left unchanged.`, 'ok');
    } catch (error) {
      setWalletRemoveState({ phase: 'error', message: String(error?.message || 'Wallet was not removed.') });
    } finally {
      setBusy(false);
    }
  }

  // Account switching never reuses the previous key: it drops the active seed
  // and asks for THIS wallet's password, exactly like a fresh unlock. Nothing
  // is signed until that password is entered again.
  function switchTo(name) {
    if (activeRef.current?.name === name) {
      setAccountsOpen(false);
      return;
    }
    setSwitchName(name);
    setSwitchPass('');
    setAccountsOpen(true);
  }

  async function doSwitchAccount(e) {
    e.preventDefault();
    const name = switchName;
    const password = switchPass;
    setSwitchPass('');
    if (!name || !password) return;
    // Lock first so the previous key cannot survive a failed unlock.
    if (activeRef.current) lockWallet();
    const ok = await unlockWithPassword(name, password);
    if (ok) {
      setSwitchName('');
      setAccountsOpen(false);
      setPage('overview');
    }
  }

  function doBackup() {
    const blob = keystoreExport();
    const url = URL.createObjectURL(new Blob([blob], { type: 'application/json' }));
    // In the MV3 extension popup an anchor-click download is silently
    // dropped; the chrome.downloads API (granted by the manifest) is the
    // supported path there. The web page keeps the anchor-click flow.
    const ext = typeof chrome !== 'undefined' && chrome?.downloads?.download;
    if (ext) {
      chrome.downloads.download(
        { url, filename: 'scw-web-backup.json' },
        () => URL.revokeObjectURL(url),
      );
    } else {
      const a = document.createElement('a');
      a.href = url; a.download = 'scw-web-backup.json'; a.click();
      URL.revokeObjectURL(url);
    }
    // The file is the whole keystore, which is what makes it a backup — but in a
    // session that hides other accounts' wallets it still carries their names and
    // public addresses (the seeds stay encrypted). Say so instead of letting the
    // export look like it contained only what is on screen.
    const hiddenInFile = Math.max(0, keystoreList().length - wallets.length);
    notify(hiddenInFile
      ? `Encrypted keystore downloaded. It also carries ${hiddenInFile} wallet${hiddenInFile === 1 ? '' : 's'} this session does not show — names and public addresses included, seeds still encrypted. Keep it private.`
      : 'Encrypted keystore downloaded. Keep it private.', 'ok');
  }

  async function doRestore(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    try {
      const backup = await f.text();
      lockWallet();
      // Restore adds to what is here; it never replaces the device's wallets.
      const restored = keystoreRestore(backup);
      refreshWallets();
      const summary = `${restored.added} wallet${restored.added === 1 ? '' : 's'} added`
        + `${restored.updated ? `, ${restored.updated} updated` : ''}`;
      if (restored.conflicts.length) {
        notify(`Keystore restored: ${summary}. ${restored.conflicts.length} name${restored.conflicts.length === 1 ? '' : 's'} `
          + `already belong to a different wallet here and were left unchanged: ${restored.conflicts.join(', ')}.`, 'err');
      } else {
        notify(`Keystore restored: ${summary}. Wallets already on this device were kept — unlock one to sign.`, 'ok');
      }
    } catch (err) { notify(`restore failed: ${err.message}`, 'err'); }
  }

  // The real send pipeline (unchanged from the audited build). Returns true
  // when the caller may close the review modal; on failure leaves the modal
  // open with the exact reason surfaced as a toast.
  //
  // `toOverride` / `amountOverride` exist so the chat can pay the person in the
  // conversation without duplicating any of this: it calls the same function,
  // with its own explicit confirmation in front of it. `createOverride` keeps a
  // stale CREATE-account checkbox from changing a chat payment operation.
  async function submitSend({
    toOverride = null,
    amountOverride = null,
    createOverride = null,
    approvalSeed = null,
    approvalAddress = '',
    approvalName = '',
    requireSufficientBalance = false,
    approvedFee = null,
  } = {}) {
    const source = approvalSeed instanceof Uint8Array
      ? { pubkey: String(approvalAddress || '').toUpperCase(), name: approvalName }
      : active;
    const target = String(toOverride ?? dest).trim();
    const value = String(amountOverride ?? amount);
    const create = createOverride ?? createDest;
    lastSendRef.current = null;
    if (toOverride != null) {
      const clean = value.replace(/[,_ ]/g, '');
      if (!/^\d+$/.test(clean) || BigInt(clean) <= 0n) {
        notify('Enter a whole-number amount greater than zero.', 'err');
        return false;
      }
      if (target === source?.pubkey) {
        notify('This wallet cannot pay itself from a chat request.', 'err');
        return false;
      }
    }
    if (!source?.pubkey) { notify('Unlock the wallet first.', 'err'); return false; }
    if (!(approvalSeed instanceof Uint8Array) && !active?.seed32) {
      notify('Unlock the wallet first.', 'err');
      return false;
    }
    if (!net?.ok) { notify('Network identity not verified — refusing to sign.', 'err'); return false; }
    if (net.network !== EXPECTED_NETWORK_ID) {
      notify('Network identity changed since verification — refusing to sign.', 'err');
      return false;
    }
    const session = activeRef.current;
    if (!(approvalSeed instanceof Uint8Array) && (!session?.seed32 || session.name !== source.name)) {
      notify('Wallet locked. Unlock again before signing.', 'err');
      return false;
    }
    setBusy(true);
    const operationEpoch = lockEpoch.current;
    const canContinue = () => operationEpoch === lockEpoch.current
      && (approvalSeed instanceof Uint8Array || activeRef.current === session);
    // Sign from a tracked private copy. Lock zeroizes session and pending copy,
    // and the signing engine checks canContinue after every async boundary.
    const seed32 = approvalSeed instanceof Uint8Array
      ? approvalSeed.slice() : session.seed32.slice();
    pendingSeedsRef.current.add(seed32);
    const requireActiveSession = () => {
      if (!canContinue()) throw new Error('Wallet locked — transaction signing cancelled.');
    };
    try {
      requireActiveSession();
      // A wallet whose account is not on chain cannot be a source: the node
      // would answer "source account missing" after the signature existed.
      // Check first and say what actually has to happen.
      const sourceAccount = await getAccount(source.pubkey).catch(() => null);
      requireActiveSession();
      if (!sourceAccount) {
        notify('Could not read this account from the network — nothing was signed.', 'err');
        return false;
      }
      if (sourceAccount.status !== 'ok') {
        notify('This wallet has no on-chain account yet, so it cannot send. An account is created by its first incoming deposit (≈ 2× base reserve). Send funds to this address first.', 'err');
        return false;
      }
      const baseFee = await estimateFee();
      requireActiveSession();
      if (approvedFee !== null && baseFee !== approvedFee) {
        notify('The live network fee changed after review. Review the payment again; nothing was signed.', 'err');
        return false;
      }
      if (requireSufficientBalance) {
        // The review showed a balance; re-read it now so a stale figure cannot
        // buy a transfer the account no longer covers.
        const currentBalance = readAccountBalance(sourceAccount);
        const amountText = cleanAmount(value);
        if (currentBalance?.kind !== 'exact' || !/^\d+$/.test(amountText)
          || BigInt(currentBalance.value) < BigInt(amountText) + BigInt(baseFee)) {
          notify('Current confirmed balance is below amount plus network fee; nothing was signed.', 'err');
          return false;
        }
      }
      const info = await getChainInfo();
      requireActiveSession();
      const reserve = Number(info?.info?.ledger?.baseReserve || 0);
      const amtClean = value.replace(/[,_ ]/g, '');
      if (create && reserve > 0 && /^\d+$/.test(amtClean)
        && BigInt(amtClean) < BigInt(2 * reserve)) {
        notify(`CREATE starting balance must be ≥ ${BigInt(2 * reserve).toLocaleString()} NSAT (2× base reserve) — the chain would charge the fee and fail the operation.`, 'err');
        setBusy(false);
        return false;
      }
      const signed = await buildSignedTx({
        seed32,
        netPassphrase: EXPECTED_NETWORK_ID,   // the VERIFIED identity, exact
        seqFetch: async () => getAccount(source.pubkey),
        destG: target,
        amount: value.trim(),
        fee: baseFee,
        create,
        shouldCancel: () => !canContinue(),
      });
      requireActiveSession();
      requireActiveSession();
      const r = await submitSignedTransaction(signed.envelopeBase64);
      lastSendRef.current = { hash: signed.txHashHex, status: r.status };
      // Locking after submission cannot revoke a signed envelope already sent.
      // Core /tx statuses (verified in nsat-core TransactionQueue.cpp):
      //   PENDING | DUPLICATE | ERROR | TRY_AGAIN_LATER | FILTERED
      if (r.status === 'ERROR') {
        lastSendRef.current = { hash: signed.txHashHex, status: 'rejected' };
        notify('Node REJECTED the transaction before inclusion (invalid or insufficient). Nothing was signed again — see Activity.', 'err');
        historyPush(source.name, {
          time: new Date().toLocaleString(), dir: 'sent', to: target,
          amount: value.trim(), fee: 0, txhash: signed.txHashHex,
          ledger: null, ledger_hash: null, status: 'rejected',
        });
        setHistory(historyLoad(source.name));
        return true;
      }
      if (r.status !== 'PENDING') {
        const friendly = {
          DUPLICATE: 'the node already has this exact transaction (already submitted).',
          TRY_AGAIN_LATER: 'node queue is full — try again shortly; nothing was lost.',
          FILTERED: 'the node filtered this transaction (fee/size policy).',
        };
        notify(`Node responded ${r.status}: ${friendly[r.status] || JSON.stringify(r)}`,
          r.status === 'DUPLICATE' ? 'warn' : 'err');
        return true;
      }
      notify('Submitted — waiting for this exact hash to appear in a closed ledger…', 'warn');
      // The ONLY thing that may confirm a transfer is the ledger's own result
      // for THIS transaction hash. The account sequence also advances for a
      // failed operation, and the balance also moves for an unrelated later
      // transfer, so neither is evidence about this payment.
      const submittedAt = Math.floor(Date.now() / 1000);
      const verdict = await waitForConfirmation(signed.txHashHex, {
        submittedAt,
        timeoutMs: 90_000,
      });
      const base = {
        time: new Date().toLocaleString(), dir: 'sent', to: target,
        amount: value.trim(), fee: signed.fee, txhash: signed.txHashHex,
      };
      lastSendRef.current = { hash: signed.txHashHex, status: verdict.status };
      if (verdict.status === 'confirmed' || verdict.status === 'failed') {
        historyPush(source.name, {
          ...base,
          ledger: verdict.ledger, ledger_hash: verdict.ledger_hash,
          status: verdict.status, result_code: verdict.result_code,
          evidence: verdict.evidence, confirmed_at: verdict.confirmation_time,
        });
        setHistory(historyLoad(source.name));
        if (toOverride == null && amountOverride == null) {
          setAmount(''); setDest(''); setReview(null);
        }
        notify(
          verdict.status === 'confirmed'
            ? `Confirmed on ledger ${verdict.ledger} (${verdict.result_code}).`
            : `Included in ledger ${verdict.ledger} but FAILED on-chain: ${verdict.result_code}. Only the fee moved.`,
          verdict.status === 'confirmed' ? 'ok' : 'err');
      } else {
        // Not a confirmation and not a failure: the index could not decide yet.
        // The hash is kept so the transfer can be re-checked instead of guessed.
        historyPush(source.name, {
          ...base, ledger: null, ledger_hash: null,
          status: 'unconfirmed', reason: verdict.reason || verdict.status,
        });
        setHistory(historyLoad(source.name));
        notify(`Not confirmed yet (${verdict.status}${verdict.reason ? `: ${verdict.reason}` : ''}). Nothing is shown as confirmed until the ledger result for this hash is read.`, 'warn');
      }
      void refreshBalance(source.pubkey);
      // Re-read the header so the ledger number and live fee do not go stale.
      void verifyNetwork();
      return true;
    } catch (err) { notify(String(err.message || err), 'err'); return false; }
    finally {
      zeroSeed(seed32);
      pendingSeedsRef.current.delete(seed32);
      setBusy(false);
    }
  }

  async function openActiveAccount() {
    const session = activeRef.current;
    if (!session?.seed32 || !session.pubkey) {
      notify('Sign in with Google to unlock your wallet before activating it.', 'err');
      return false;
    }
    if (busy) return false;
    const operationEpoch = lockEpoch.current;
    const seed32 = session.seed32.slice();
    pendingSeedsRef.current.add(seed32);
    const canContinue = () => operationEpoch === lockEpoch.current && activeRef.current === session;
    const requireActiveSession = () => {
      if (!canContinue()) throw new Error('Wallet locked — activation cancelled before submission.');
    };
    setBusy(true);
    try {
      requireActiveSession();
      const verified = await verifyNetworkIdentity();
      requireActiveSession();
      if (!verified.ok || verified.network !== EXPECTED_NETWORK_ID) {
        throw new Error('Mainnet identity could not be verified. Nothing was signed or submitted.');
      }
      const policy = await getSponsorshipPolicy();
      requireActiveSession();
      const walletOpen = policy?.walletOpen || policy;
      const gate = selfOpenGate({
        network: verified.network,
        expectedNetwork: EXPECTED_NETWORK_ID,
        protocolVersion: walletOpen?.protocolVersion ?? policy?.protocolVersion,
      });
      if (!gate.available || walletOpen?.selfOpenAvailable !== true) {
        throw new Error(gate.reason || 'Free wallet opening is not enabled by the verified Mainnet policy.');
      }

      let account;
      try {
        account = await getAccount(session.pubkey);
      } catch (error) {
        if (error?.status !== 404) throw error;
      }
      requireActiveSession();
      if (account?.status === 'ok') {
        await refreshBalance(session.pubkey);
        notify('This wallet already has a Mainnet account. Its balance has been refreshed.', 'ok');
        return true;
      }
      if (account && !['not_found', 'missing'].includes(account.status)) {
        throw new Error('Could not confirm whether this wallet is already open. Nothing was signed or submitted.');
      }

      const signed = await buildSelfOpenTx({ seed32, netPassphrase: EXPECTED_NETWORK_ID });
      requireActiveSession();
      const submitted = await submitSignedTransaction(signed.envelopeBase64);
      if (!['PENDING', 'DUPLICATE'].includes(submitted?.status)) {
        throw new Error(`Mainnet did not accept the wallet-opening transaction (${submitted?.status || 'unknown'}).`);
      }
      notify('Free wallet opening submitted. Waiting for Mainnet to confirm it…', 'warn');
      const verdict = await waitForConfirmation(signed.txHashHex, {
        submittedAt: Math.floor(Date.now() / 1000),
        timeoutMs: 90_000,
      });
      if (verdict.status === 'confirmed') {
        await refreshBalance(session.pubkey);
        notify(`Wallet opened for free on Mainnet at ledger ${verdict.ledger}.`, 'ok');
        void verifyNetwork();
        return true;
      }
      if (verdict.status === 'failed') {
        notify(`Mainnet included the opening transaction but rejected it (${verdict.result_code || 'unknown result'}). No fee was charged.`, 'err');
        return false;
      }
      notify(`Opening is not confirmed yet. Check again using transaction ${signed.txHashHex}.`, 'warn');
      return false;
    } catch (error) {
      notify(String(error?.message || 'Could not open the wallet for free. Retry after checking the network.'), 'err');
      return false;
    } finally {
      zeroSeed(seed32);
      pendingSeedsRef.current.delete(seed32);
      setBusy(false);
    }
  }

  // Chat payments require a fresh local approval on every transfer. A Google
  // session only selects the account; it never supplies signing authority.
  async function sendCoinsFromChat(
    to, coinAmount, approvalPasswordInput = '', approvalMethod = 'passkey', fromAddress = '',
  ) {
    const targetFrom = String(fromAddress || active?.pubkey || watchAddress || '').toUpperCase();
    const wallet = wallets.find((entry) => String(entry.pubkey || '').toUpperCase() === targetFrom)
      || (active && String(active.pubkey || '').toUpperCase() === targetFrom ? active : null)
      || (unlockName && targetFrom ? { name: unlockName, pubkey: targetFrom } : null);
    if (!wallet?.name || !/^G[A-Z2-7]{55}$/.test(targetFrom)) {
      return { ok: false, error: 'Open this wallet once to approve a payment from it.' };
    }
    const approval = prepareChatCoinApproval({
      from: targetFrom,
      to,
      amount: coinAmount,
      balance,
      fee,
      network: net?.network,
      expectedNetwork: EXPECTED_NETWORK_ID,
    });
    if (!approval.ok) return { ok: false, error: approval.reason };

    const operationEpoch = lockEpoch.current;
    let approvalSeed;
    try {
      if (approvalMethod === 'passkey' && biometricWallets.includes(wallet.name)) {
        // A new user-verified platform assertion is required for every chat send.
        approvalSeed = await unlockWithBiometric(wallet.name, wallet.pubkey);
      } else {
        if (approvalMethod === 'passkey') {
          return { ok: false, error: 'Device passkey approval is not enrolled for this wallet.' };
        }
        if (!approvalPasswordInput) {
          return { ok: false, error: 'Enter this wallet’s password to approve the payment.' };
        }
        approvalSeed = await keystoreUnlock(wallet.name, approvalPasswordInput);
      }
      if (operationEpoch !== lockEpoch.current) {
        return { ok: false, error: 'Wallet locked during approval; nothing was signed.' };
      }
      const approvalKeys = nacl.sign.keyPair.fromSeed(approvalSeed);
      const unlockedAddress = encodeG(approvalKeys.publicKey);
      approvalKeys.secretKey.fill(0);
      if (unlockedAddress !== targetFrom) {
        return { ok: false, error: 'The unlocked wallet does not match this chat address.' };
      }
      const signingSeed = approvalSeed;
      approvalSeed = null;
      // submitSend copies the seed synchronously before its first await, so this
      // copy is dropped as soon as it hands the transaction to the pipeline.
      const pendingSend = submitSend({
        toOverride: to,
        amountOverride: coinAmount,
        createOverride: false,
        approvalSeed: signingSeed,
        approvalAddress: targetFrom,
        approvalName: wallet.name,
        requireSufficientBalance: true,
        approvedFee: Number(approval.fee),
      });
      zeroSeed(signingSeed);
      const ok = await pendingSend;
      return {
        ok,
        hash: lastSendRef.current?.hash || '',
        status: lastSendRef.current?.status || '',
      };
    } catch (error) {
      return { ok: false, error: String(error?.message || 'Payment approval failed.') };
    } finally {
      if (approvalSeed) zeroSeed(approvalSeed);
    }
  }

  function openReview() {
    const amtClean = amount.replace(/[,_ ]/g, '');
    const feeVal = fee ?? 0;
    setReview({
      amount: amtClean, fee: feeVal,
      total: (BigInt(amtClean) + BigInt(feeVal)).toString(),
    });
  }

  const netOk = !!net?.ok;
  const amtInt = /^\d+$/.test(amount.replace(/[,_ ]/g, ''))
    && BigInt(amount.replace(/[,_ ]/g, '') || '0') > 0n;
  const destOk = ACCOUNT_RE.test(dest.trim()) && dest.trim() !== active?.pubkey;
  const hasWallets = wallets.length > 0 || Boolean(custodyWallet);
  // Wallets still encrypted on this device but bound to a Google account that is
  // not signed in here: they are not listed, and the unlock form says so instead
  // of looking empty.
  const hiddenWallets = Math.max(0, keystoreList().length - wallets.length);

  const ledger = net?.ledger ?? null;

  // Signed out: the gate is the whole screen. Nothing from a local wallet is
  // reachable until the required website account session is established.
  if (signInRequired && (!accountReady || !accountUid)) {
    return (
      <div className="nw-root">
        <div className="nw-phone">
          <main className="nw-content">
            <h1 className="nw-visually-hidden">NSAT Wallet</h1>
            {messengerLinkChallenge ? <p className="nw-chat-link-hint" role="status">Sign in with Google, then unlock a wallet to approve the one-time SatoshiCore Chat link.</p> : null}
            {messengerLinkError ? <p className="nw-chat-link-error" role="alert">{messengerLinkError}</p> : null}
            <p className="nw-small nw-dim" role="note">
              This Google-linked web wallet stores an encrypted recovery key with SatoshiCore so it can follow your Google account to another device. SatoshiCore can recover this key. Review every payment before you confirm it.
            </p>
            <GoogleAccount variant="gate" />
          </main>
        </div>
      </div>
    );
  }

  return (
    <div className="nw-root">
      <div className="nw-phone">
        {/* App bar, iPhone-build order: the address on the left, the account
         * in a pill in the middle, search (or lock) on the right. A sub-page
         * swaps the address button for Back, so the tab bar keeps its job. */}
        <header className="nw-appbar">
          {SUB_PAGES.includes(page) ? (
            <button type="button" className="nw-round-btn" onClick={() => setPage('overview')}
              aria-label="Back to wallet" title="Back to wallet">←</button>
          ) : (
            <button type="button" className="nw-round-btn" onClick={() => setPage('receive')}
              aria-label="Show my address" title="Receive — show your address">▦</button>
          )}
          <button type="button" className="nw-account-pill"
            onClick={() => {
              setAccountsOpen(true);
              setWalletManagerView('list');
              setWalletDetails(null);
              setSwitchName('');
              setSwitchPass('');
            }}
            aria-haspopup="dialog"
            title={`${netOk ? 'Connected' : net == null ? 'Connecting…' : 'Offline'} — switch wallet`}>
            <span className="nw-tokenlogo"><NsatCoinMark className="nw-coin-mark" /></span>
            <span className="nw-account-name">
              {active ? active.name : hasWallets ? 'Locked' : watchAddress ? 'Watch only' : 'NSAT Wallet'}
            </span>
            <span className={'nw-dot ' + (netOk ? 'ok' : net == null ? 'wait' : 'err')} aria-hidden />
            <span className="nw-account-chevron" aria-hidden>⌄</span>
          </button>
          {active ? (
            <button type="button" className="nw-round-btn" onClick={doLock}
              aria-label="Lock wallet" title="Lock the active wallet (signing stops)">🔒</button>
          ) : (
            <a className="nw-round-btn" href="/explorer/" aria-label="Search the chain"
              title="Search accounts and transactions">⌕</a>
          )}
        </header>
        {/* The phone shell carries the page's only <h1>, kept out of the visual
         * layout because the app bar states the same thing in app-sized type. */}
        <h1 className="nw-visually-hidden">{active ? `${active.name} — NSAT Wallet` : 'NSAT Wallet'}</h1>

      <main className="nw-content">
          {messengerLinkChallenge ? (
            <section className="nw-card nw-chat-link-request" aria-labelledby="nw-chat-link-title" aria-live="polite">
              <h2 id="nw-chat-link-title">Link wallet to SatoshiCore Chat?</h2>
              <p className="nw-small nw-dim">Chat account: <strong>{messengerLinkChallenge.account}</strong></p>
              <p className="nw-small nw-dim">This request links the public wallet address only. It cannot send NSAT or reveal your recovery key.</p>
              {active ? <p className="nw-small">Wallet: <strong>{active.name}</strong> · <code>{active.pubkey}</code></p>
                : <p className="nw-small nw-dim">Unlock the wallet you want to link, then approve this request.</p>}
              {messengerLinkError ? <p className="nw-chat-link-error" role="alert">{messengerLinkError}</p> : null}
              <div className="nw-btn-row">
                <button type="button" className="nw-send-btn" disabled={!active || messengerLinkBusy} onClick={() => void approveMessengerWalletLink()}>
                  {messengerLinkBusy ? 'Verifying…' : 'Approve wallet link'}
                </button>
                <button type="button" className="nw-chip-btn" disabled={messengerLinkBusy} onClick={() => setMessengerLinkChallenge(null)}>
                  Not now
                </button>
              </div>
            </section>
          ) : null}
          {messengerLinkDone ? <p className="nw-chat-link-success" role="status">Wallet linked to SatoshiCore Chat. You may close this tab.</p> : null}
          {messengerLinkError && !messengerLinkChallenge ? <p className="nw-chat-link-error" role="alert">{messengerLinkError}</p> : null}
          {!configured && (
            <p className="nw-dim nw-small" style={{ marginTop: 0 }}>
              Offline: no gateway configured for this build.
            </p>
          )}

          {custodyPhase === 'loading' && !active ? (
            <section className="nw-card" role="status" aria-live="polite">
              <h2 style={{ color: 'var(--text)' }}>Opening your Google wallet</h2>
              <p className="nw-small nw-dim">Securely restoring the wallet linked to this account…</p>
            </section>
          ) : null}
          {custodyPhase === 'migration' ? (
            <section className="nw-card" role="status">
              <h2 style={{ color: 'var(--text)' }}>Move this wallet to Google recovery</h2>
              <p className="nw-small nw-dim">This wallet was created before Google recovery was enabled. Unlock it once on this device to preserve its exact address. After migration, Google sign-in will unlock it on your other devices.</p>
            </section>
          ) : null}
          {custodyPhase === 'restore' ? (
            <section className="nw-card" role="alert">
              <h2 style={{ color: 'var(--text)' }}>Recover your existing wallet</h2>
              <p className="nw-small nw-dim">This Google account already has a wallet address, but its signing key is not available on this device. Open the wallet on the original device and unlock it once to migrate, or restore its recovery key. No replacement wallet was created.</p>
            </section>
          ) : null}
          {custodyPhase === 'error' ? (
            <section className="nw-card" role="alert">
              <h2 style={{ color: 'var(--text)' }}>Could not open your Google wallet</h2>
              <p className="nw-small nw-dim">Your wallet was not changed. Check your connection and try again.</p>
              <button type="button" className="nw-send-btn" disabled={busy} onClick={() => setCustodyRetry((value) => value + 1)}>Try again</button>
            </section>
          ) : null}

          {/* Chats carries its own header, so it does not repeat the page title
           * above the conversation list. */}
          {page !== 'overview' && page !== 'chat' && (
            <div className="nw-section-head">
              <h2 className="nw-section-title">{PAGE_TITLE[page]}</h2>
              {PAGE_LEAD[page] ? <p className="nw-page-lead">{PAGE_LEAD[page]}</p> : null}
            </div>
          )}

          {/* Activity opens on the mint status for the wallet the mint pays:
           * read-only ledger-header accounting, so it does not need an unlocked
           * wallet and must not be pushed below the unlock form. Wallets the
           * mint does not pay do not show it at all. */}
          {page === 'activity' && mintVisible ? <MintStatusCard mint={mintStatus} /> : null}

          {/* Locked state: unlocking is the only thing that matters, so it is
           * a card in the flow instead of a control in a toolbar. */}
          {!active && hasWallets && custodyPhase !== 'loading' && (
            <form className="nw-unlock nw-unlock-card" onSubmit={doUnlock}
              ref={unlockCardRef}
              style={{ scrollMarginTop: 96 }}>
              <label className="nw-label" htmlFor="nw-unlock-name">Unlock a wallet</label>
              {wallets.length === 1 ? (
                <p className="nw-small nw-dim" style={{ margin: '0 0 8px' }}>{wallets[0].name}</p>
              ) : null}
              {wallets.length > 1 ? (
                <select id="nw-unlock-name" value={unlockName}
                  onChange={(e) => {
                    setUnlockName(e.target.value);
                    setUsePasswordUnlock(false);
                    setUnlockPass('');
                  }}>
                  <option value="">— choose a wallet —</option>
                  {wallets.map(w => <option key={w.name} value={w.name}>{w.name}</option>)}
                </select>
              ) : null}
              {custodyWallet?.name === unlockTarget ? (
                <>
                  <p className="nw-small nw-dim">This wallet is protected by your signed-in Google account.</p>
                  <button type="button" className="nw-send-btn" disabled={busy}
                    onClick={() => void unlockWithGoogle(unlockTarget)}>
                    {busy ? 'Unlocking…' : 'Unlock with Google'}
                  </button>
                </>
              ) : unlockTarget && biometricWallets.includes(unlockTarget) && !usePasswordUnlock ? (
                <>
                  <button type="button" className="nw-send-btn" disabled={busy}
                    onClick={() => void unlockWithDevice(unlockTarget)}>
                    Continue with Face ID / device passkey
                  </button>
                  <button type="button" className="nw-chip-btn" disabled={busy}
                    onClick={() => setUsePasswordUnlock(true)}>
                    Use wallet password instead
                  </button>
                </>
              ) : (
                <>
                  <input type="password" placeholder="Wallet password" value={unlockPass}
                    ref={unlockPassRef}
                    onChange={(e) => setUnlockPass(e.target.value)} autoComplete="current-password"
                    aria-label="Wallet password" />
                  <button className="nw-send-btn" type="submit"
                    disabled={busy || !unlockTarget || !unlockPass}>Unlock with password</button>
                  {unlockTarget && biometricWallets.includes(unlockTarget) ? (
                    <button type="button" className="nw-chip-btn" disabled={busy}
                      onClick={() => {
                        setUsePasswordUnlock(false);
                        setUnlockPass('');
                      }}>
                      Use Face ID / device passkey
                    </button>
                  ) : null}
                </>
              )}
              {hiddenWallets > 0 && (
                <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
                  {`${hiddenWallets} wallet${hiddenWallets === 1 ? '' : 's'} on this device `
                    + `${hiddenWallets === 1 ? 'belongs' : 'belong'} to a Google account that is not `
                    + 'signed in on this browser, and '
                    + `${hiddenWallets === 1 ? 'stays' : 'stay'} hidden until it signs in. `
                    + 'Nothing was deleted.'}
                </p>
              )}
            </form>
          )}

          {page === 'overview' && !active && wallets.length === 0 && watchAddress && (
            <WatchOnlyHome address={watchAddress} addresses={watchAddresses} balance={balance}
              funded={funded} onSelect={setWatchPick}
              onReceive={() => setPage('receive')} onSettings={() => setPage('settings')} />
          )}

          {page === 'overview' && !(watchAddress && !active && wallets.length === 0) && (
            <OverviewPage active={active} wallets={wallets} balance={balance} funded={funded}
              walletChainStates={overviewWalletStates} baseReserve={reserve}
              selfOpenPolicy={selfOpenPolicy} selfOpenBusy={busy} onSelfOpen={openActiveAccount}
              bus={{ busy, doCreate, doImport, newName, setNewName, newPass, setNewPass,
                importSeed, setImportSeed, accountEmail }}
              net={{ net, netOk, ledger: liveLedger ?? ledger, fee, reserve }}
              profileId={profileId}
              notify={notify}
              onSend={() => setPage('send')} onReceive={() => setPage('receive')}
              onActivity={() => setPage('activity')}
              onManage={() => setPage('settings')} />
          )}

          {page === 'send' && (
            <SendPage
              state={{ dest, setDest, amount, setAmount, createDest, setCreateDest }}
              gate={{ netOk, fee, amtInt, destOk, reserve }} busy={busy}
              active={active} balance={balance}
              funded={funded}
              linkedRecipients={watchAddresses
                .filter((address) => address && address !== active?.pubkey)
                .map((address) => ({
                  address,
                  name: wallets.find((wallet) => wallet.pubkey === address)?.name || 'Linked wallet',
                }))}
              recipientBalances={sendRecipientBalances}
              onChooseRecipient={(address) => setDest(address)}
              onReview={openReview} />
          )}

          {page === 'receive' && (
            <ReceivePage activePubkey={active?.pubkey || watchAddress || ''} notify={notify} />
          )}

          {page === 'shielded' && <ShieldedGatePage />}

          {page === 'activity' && (
            <ActivityPage history={history}
              activeName={active?.name || (watchAddress ? `watch only · ${shortAddr(watchAddress, 6)}` : '')}
              chain={chainHistory}
              notices={notices}
              onLoadOlder={loadOlderHistory}
              onRecheck={recheckTransfer} canRecheck={isIndexerConfigured()} />
          )}

          {page === 'chat' && (
            <ChatPanel seed32={active?.seed32 || null}
              address={chatOwnerAddress}
              addresses={chatAddresses}
              contacts={chatContacts}
              addressNames={Object.fromEntries(
                wallets.map((wallet) => [String(wallet.pubkey || '').toUpperCase(), wallet.name]),
              )}
              onEnableChat={(owner) => {
                // Pick this wallet in the unlock form, then put the cursor where
                // the person has to type, so the one-time setup is one action.
                const name = String(owner || '').toUpperCase();
                const target = wallets.find((wallet) => String(wallet.pubkey || '').toUpperCase() === name);
                if (target) {
                  setUnlockName(target.name);
                  setUsePasswordUnlock(false);
                  setUnlockPass('');
                }
                unlockCardRef.current?.scrollIntoView({ block: 'center' });
                const input = unlockPassRef.current;
                if (input) {
                  input.focus({ preventScroll: true });
                } else if (unlockCardRef.current) {
                  unlockCardRef.current.querySelector('button, select, input')?.focus?.();
                }
                notify(target
                  ? `Unlock ${target.name} once to turn on chat. After that it stays on while the wallet is locked.`
                  : 'Unlock the wallet once to turn on chat on this device.', 'warn');
              }}
              onRequestUnlock={() => {
                const input = unlockPassRef.current;
                if (input) {
                  input.scrollIntoView({ block: 'center' });
                  input.focus({ preventScroll: true });
                }
                notify('Unlock the wallet once to set up chat on this device.', 'warn');
              }}
              relayOrigin={chatRelayOrigin()}
              fee={fee}
              balance={balance == null ? null : formatExactBalance(balance)}
              netVerified={Boolean(net?.ok && net.network === EXPECTED_NETWORK_ID)}
              networkIdentity={net?.network || ''}
              canApproveWithPasskey={Boolean(wallets.some((wallet) => (
                String(wallet.pubkey || '').toUpperCase() === String(chatOwnerAddress).toUpperCase()
                && biometricWallets.includes(wallet.name)
              )))}
              onSendTo={(address, requestedAmount = '') => {
                setDest(address);
                setCreateDest(false);
                if (requestedAmount) setAmount(requestedAmount);
                setPage('send');
              }}
              onSendCoins={sendCoinsFromChat} />
          )}

          {page === 'contacts' && (
            <ContactsCard
              onSendTo={(address, requestedAmount = '') => {
                setDest(address);
                setCreateDest(false);
                if (requestedAmount) setAmount(requestedAmount);
                setPage('send');
              }}
              onOpenSettings={() => setPage('settings')} />
          )}

          {page === 'settings' && (
            <SettingsPage
              s={{ active,
                chatSession: active || (chatOwnerAddress ? {
                  name: wallets.find((wallet) => wallet.pubkey === chatOwnerAddress)?.name || 'Wallet',
                  pubkey: chatOwnerAddress,
                  seed32: null,
                } : null),
                busy, doLock, doBackup, doRestore, wallets, biometricWallets,
                onSwitch: switchTo, onToggleBiometric: toggleBiometricUnlock,
                onReloadWallets: refreshWallets }}
              onShielded={() => setPage('shielded')}
              onOpenContacts={() => setPage('contacts')} />
          )}
      </main>

      {/* The tab bar is the app's only navigation, so it is always present —
       * even before a wallet exists (Activity is empty, Settings still holds
       * the link out to the rest of the site). */}
      <nav className="nw-bottomnav" aria-label="Wallet sections">
          {NAV_PAGES.map((p) => {
            const newChats = p === 'chat' ? navUnread : 0;
            const unreadText = `${newChats} new message${newChats === 1 ? '' : 's'}`;
            return (
              <button key={p} type="button"
                className={'nw-navitem' + (page === p ? ' is-active' : '')}
                onClick={() => setPage(p)}
                aria-current={page === p ? 'page' : undefined}
                aria-label={newChats > 0 ? `${NAV_LABEL[p]}, ${unreadText}` : undefined}>
                <span className="nw-navicon" aria-hidden>
                  {p === 'overview'
                    ? <NsatCoinMark className="nw-nav-coin" />
                    : PAGE_GLYPH[p]}
                </span>
                <span className="nw-navlabel">{NAV_LABEL[p]}</span>
                {newChats > 0 ? (
                  <span className="nw-navbadge" aria-hidden>{newChats > 99 ? '99+' : newChats}</span>
                ) : null}
              </button>
            );
          })}
      </nav>
      </div>

      {review && (
        <div className="nw-modal-back" role="dialog" aria-modal="true"
          onKeyDown={(e) => { if (e.key === 'Escape' && !busy) setReview(null); }}
          onClick={(e) => { if (e.target === e.currentTarget && !busy) setReview(null); }}>
          <div className="nw-modal" tabIndex={-1} autoFocus>
            <div className="nw-step">REVIEW & SIGN · NSAT</div>
            <h3 style={{ color: 'var(--text)' }}>Review transaction</h3>
            <div className="nw-kv"><span className="nw-k">Recipient</span>
              <span className="nw-v nw-mono nw-small">{dest.trim()}</span></div>
            <div className="nw-kv"><span className="nw-k">Amount</span>
              <span className="nw-v">{formatExactBalance(review.amount)} NSAT</span></div>
            <div className="nw-kv"><span className="nw-k">Fee (live ledger)</span>
              <span className="nw-v">{review.fee} NSAT</span></div>
            <div className="nw-kv"><span className="nw-k">Total debit</span>
              <span className="nw-v">{formatExactBalance(review.total)} NSAT</span></div>
            {createDest && (
              <div className="nw-kv"><span className="nw-k">CREATE account</span>
                <span className="nw-v"><span className="nw-badge warn">new account funding</span></span></div>
            )}
            <div className="nw-kv"><span className="nw-k">Network</span>
              <span className="nw-v nw-mono nw-small">{net?.network ?? '—'}</span></div>
            <div className="nw-small nw-dim" style={{ marginTop: 8 }}>
              The signature is created in your browser with the VERIFIED network
              identity; the gateway receives the signed envelope only.
            </div>
            <div className="nw-btn-row">
              <button className="nw-send-btn" disabled={busy || !netOk}
                onClick={async () => {
                  const ok = await submitSend();
                  if (ok && review) {
                    // submitSend clears review itself on success paths that
                    // mutate; keep the modal only when it asked to stay.
                    setReview((cur) => (cur === review ? null : cur));
                  }
                }}>
                {busy ? 'Signing & submitting…' : 'Confirm and Send'}
              </button>
              <button className="nw-ghost-btn" onClick={() => setReview(null)}
                disabled={busy}>Cancel</button>
            </div>
          </div>
        </div>
      )}

      {/* Account switcher: the name pill opens this list, the way the iPhone
       * build does. Picking another wallet locks the current key and asks for
       * the chosen wallet's password — switching never carries a key over. */}
      {accountsOpen && (
        <div className="nw-modal-back" role="dialog" aria-modal="true"
          aria-labelledby="nw-accounts-title"
          onKeyDown={(e) => { if (e.key === 'Escape' && !busy) setAccountsOpen(false); }}
          onClick={(e) => { if (e.target === e.currentTarget && !busy) setAccountsOpen(false); }}>
          <div className="nw-modal" tabIndex={-1} autoFocus>
            <div className="nw-step">WALLETS ON THIS DEVICE</div>
            <h3 id="nw-accounts-title" style={{ color: 'var(--text)' }}>
              {walletManagerView === 'create' ? 'Create a New Wallet'
                : walletManagerView === 'import' ? 'Import an Existing Wallet'
                  : walletManagerView === 'details' ? 'Wallet details' : 'Wallets'}
            </h3>

            {walletManagerView === 'list' && (
              <>
                <div className="nw-wallet-manager-actions">
                  <button type="button" className="nw-manager-action"
                    onClick={() => { setSwitchName(''); setWalletManagerView('create'); }}>
                    <span className="nw-manager-action-icon" aria-hidden>＋</span>
                    Create a New Wallet
                  </button>
                  <button type="button" className="nw-manager-action"
                    onClick={() => { setSwitchName(''); setWalletManagerView('import'); }}>
                    <span className="nw-manager-action-icon" aria-hidden>↓</span>
                    Import an Existing Wallet
                  </button>
                </div>
                {wallets.length === 0 ? (
                  <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
                    No wallet is stored in this browser yet — create or import one to sign here.
                  </p>
                ) : (
                  <ul className="nw-acc-list">
                    {wallets.map((w) => {
                      const isActive = active?.name === w.name;
                      return (
                        <li key={w.name} className={'nw-acc-row' + (isActive ? ' is-active' : '')}>
                          <button type="button" className="nw-acc-main"
                            onClick={() => (isActive ? setAccountsOpen(false) : switchTo(w.name))}
                            aria-current={isActive ? 'true' : undefined}>
                            <span className="nw-acc-name">{w.name}</span>
                            <span className="nw-acc-meta">
                              <span className="nw-mono">{shortAddr(w.pubkey, 6)}</span>
                              <span className="nw-acc-bal">{accountBalanceLine(switchBalances[w.name])}</span>
                            </span>
                          </button>
                          {isActive ? <span className="nw-badge ok">active</span> : null}
                          <button type="button" className="nw-wallet-gear"
                            aria-label={`Details for ${w.name}`}
                            onClick={() => {
                              setWalletDetails(w);
                              setWalletRemoveState(null);
                              setWalletManagerView('details');
                            }}>
                            ⚙
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}

                {switchName && (
                  <form className="nw-unlock" onSubmit={doSwitchAccount} style={{ marginTop: 12 }}>
                    <label className="nw-label" htmlFor="nw-switch-pass">
                      {`Password for “${switchName}”`}
                    </label>
                    <input id="nw-switch-pass" type="password" placeholder="Password"
                      value={switchPass} onChange={(e) => setSwitchPass(e.target.value)}
                      autoComplete="current-password" autoFocus
                      aria-label={`Password for ${switchName}`} />
                    <button className="nw-send-btn" type="submit" disabled={busy || !switchPass}>
                      {busy ? 'Unlocking…' : 'Unlock and switch'}
                    </button>
                    {biometricWallets.includes(switchName) ? (
                      <button type="button" className="nw-chip-btn" disabled={busy}
                        onClick={async () => {
                          if (await unlockWithDevice(switchName)) {
                            setSwitchName('');
                            setAccountsOpen(false);
                            setPage('overview');
                          }
                        }}>
                        Unlock with this device
                      </button>
                    ) : null}
                  </form>
                )}
                <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
                  Switching locks the current wallet first and asks for the selected wallet’s password.
                </p>
              </>
            )}

            {walletManagerView === 'create' && (
              <>
                <button type="button" className="nw-ghost-btn nw-manager-back"
                  onClick={() => setWalletManagerView('list')}>← Wallets</button>
                <form onSubmit={doCreate} className="nw-txf">
                  <label className="nw-label" htmlFor="nw-manager-new-name">Wallet name</label>
                  <input id="nw-manager-new-name" value={newName}
                    onChange={(e) => setNewName(e.target.value)} placeholder="Personal wallet" required />
                  <label className="nw-label" htmlFor="nw-manager-new-pass">
                    Password (at least {MIN_PASSWORD_LENGTH} characters)
                  </label>
                  <input id="nw-manager-new-pass" type="password" value={newPass}
                    onChange={(e) => setNewPass(e.target.value)} autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH} required />
                  <p className="nw-small nw-dim">Google sign-in cannot recover this password.</p>
                  <button type="submit" className="nw-send-btn" disabled={busy}>
                    {busy ? 'Creating…' : 'Create Wallet'}
                  </button>
                </form>
              </>
            )}

            {walletManagerView === 'import' && (
              <>
                <button type="button" className="nw-ghost-btn nw-manager-back"
                  onClick={() => setWalletManagerView('list')}>← Wallets</button>
                <form onSubmit={doImport} className="nw-txf">
                  <label className="nw-label" htmlFor="nw-manager-import-name">Wallet name</label>
                  <input id="nw-manager-import-name" value={newName}
                    onChange={(e) => setNewName(e.target.value)} required />
                  <label className="nw-label" htmlFor="nw-manager-import-seed">Secret seed (S…)</label>
                  <input id="nw-manager-import-seed" type="password" spellCheck={false}
                    autoComplete="off" value={importSeed}
                    onChange={(e) => setImportSeed(e.target.value)} required />
                  <label className="nw-label" htmlFor="nw-manager-import-pass">
                    Password (at least {MIN_PASSWORD_LENGTH} characters)
                  </label>
                  <input id="nw-manager-import-pass" type="password" value={newPass}
                    onChange={(e) => setNewPass(e.target.value)} autoComplete="new-password"
                    minLength={MIN_PASSWORD_LENGTH} required />
                  <button type="submit" className="nw-send-btn" disabled={busy}>
                    {busy ? 'Importing…' : 'Import Wallet'}
                  </button>
                </form>
              </>
            )}

            {walletManagerView === 'details' && walletDetails && (
              <div className="nw-wallet-details">
                <button type="button" className="nw-ghost-btn nw-manager-back"
                  onClick={() => setWalletManagerView('list')}>← Wallets</button>
                <div className="nw-wallet-details-mark" aria-hidden>
                  <NsatCoinMark className="nw-coin-mark" />
                </div>
                <strong>{walletDetails.name}</strong>
                <div className="nw-small nw-dim nw-mono">{walletDetails.pubkey}</div>
                <button type="button" className="nw-chip-btn"
                  onClick={async () => {
                    await navigator.clipboard.writeText(walletDetails.pubkey);
                    notify('Copied public address.');
                  }}>Copy address</button>
                {active?.name === walletDetails.name
                  ? <span className="nw-badge ok">active</span>
                  : <button type="button" className="nw-send-btn" onClick={() => {
                    setWalletManagerView('list');
                    switchTo(walletDetails.name);
                  }}>Switch wallet</button>}
                <p className="nw-small nw-dim">
                  Private keys stay in the encrypted browser keystore and are never displayed here.
                </p>
                <p className="nw-small nw-dim">
                  Remove deletes only this device&apos;s encrypted key and local history. A Google Drive backup is not changed. Removal is available only after Mainnet confirms the address has no on-chain account.
                </p>
                {walletRemoveState?.phase === 'checking' && (
                  <p className="nw-small nw-dim" role="status">{walletRemoveState.message}</p>
                )}
                {walletRemoveState?.phase === 'error' && (
                  <p className="nw-small nw-google-error" role="alert">{walletRemoveState.message}</p>
                )}
                {walletRemoveState?.phase === 'confirm' ? (
                  <div className="nw-remove-confirm" role="alert">
                    <p className="nw-small">{walletRemoveState.message}</p>
                    <p className="nw-small nw-dim">
                      This permanently removes the encrypted key, device-unlock entry, and local history from this browser. It does not delete the Google Drive backup.
                    </p>
                    <div className="nw-btn-row">
                      <button type="button" className="nw-danger-btn" disabled={busy}
                        onClick={() => void confirmRemoveWallet(walletDetails)}>
                        Confirm remove
                      </button>
                      <button type="button" className="nw-ghost-btn" disabled={busy}
                        onClick={() => setWalletRemoveState(null)}>
                        Keep wallet
                      </button>
                    </div>
                  </div>
                ) : (
                  <button type="button" className="nw-danger-btn nw-remove-wallet"
                    disabled={busy}
                    onClick={() => void checkWalletRemoval(walletDetails)}>
                    {busy ? 'Checking…' : 'Check before removing'}
                  </button>
                )}
              </div>
            )}

            <div className="nw-btn-row">
              <button type="button" className="nw-ghost-btn" disabled={busy}
                onClick={() => setAccountsOpen(false)}>Close</button>
              {signInRequired && accountEmail ? (
                <button type="button" className="nw-danger-btn" disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      // Locks the wallet and clears the session before the
                      // Google call returns, then the gate replaces this screen.
                      await signOutGoogleSession();
                    } catch {
                      notify('Could not sign out of Google. Please try again.', 'err');
                    } finally {
                      // endSession also clears it; this keeps the panel usable
                      // when the sign-out request itself failed.
                      setBusy(false);
                    }
                  }}>
                  {busy ? 'Signing out…' : 'Sign out of Google'}
                </button>
              ) : null}
            </div>
            {signInRequired && accountEmail ? (
              <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
                {`Signing out ends this session as ${accountEmail}: the wallet locks, this screen is cleared and the next person starts at the sign-in screen. Wallets are not deleted.`}
              </p>
            ) : null}
          </div>
        </div>
      )}

      {toast && (
        <div className={`nw-toast ${toast.kind}`} role="status">{toast.text}</div>
      )}
    </div>
  );
}

/* ------------------------------ Watch only ------------------------------- */
// The address is a public pointer on the signed-in website account, so this
// device can show the balance and the receive screen without a key. Everything
// that needs a signature is explicitly out of reach here instead of failing
// later: no Send button, and a plain sentence saying why.
function WatchOnlyHome({ address, addresses = [], balance, funded, onSelect, onReceive, onSettings }) {
  const exact = balance == null ? '…' : formatExactBalance(balance);
  return (
    <div className="nw-home">
      <section className="nw-hero">
        <div className="nw-hero-amount">
          {exact}
          <span className="nw-hero-unit">NSAT</span>
        </div>
        <div className="nw-hero-foot">
          <span className={'nw-badge ' + (funded === true ? 'ok' : 'warn')}>
            {funded === true ? 'funded' : funded === false ? 'not funded yet' : 'funding unknown'}
          </span>
          <span className="nw-badge info">watch only</span>
          <span className="nw-chip-btn nw-mono">{shortAddr(address, 8)}</span>
        </div>
      </section>

      <div className="nw-quick-actions">
        <button type="button" className="nw-action-card" onClick={onReceive}>
          <span className="nw-action-icon" aria-hidden>▦</span>
          <span className="nw-action-label">Receive</span>
        </button>
        <button type="button" className="nw-action-card" onClick={onSettings}>
          <span className="nw-action-icon" aria-hidden>⚙</span>
          <span className="nw-action-label">Settings</span>
        </button>
      </div>

      {addresses.length > 1 ? (
        <section className="nw-card" aria-labelledby="nw-watch-pick-title">
          <h2 id="nw-watch-pick-title" style={{ color: 'var(--text)' }}>Linked wallets</h2>
          <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
            {`${addresses.length} wallets on this account. Pick the one to watch on this device.`}
          </p>
          <div className="nw-btn-row" style={{ margin: '8px 0 0' }}>
            {addresses.map((item) => (
              <button key={item} type="button" className="nw-chip-btn nw-mono"
                aria-pressed={item === address}
                onClick={() => onSelect?.(item)}>
                {item === address ? `● ${shortAddr(item, 6)}` : shortAddr(item, 6)}
              </button>
            ))}
          </div>
        </section>
      ) : null}

      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Read-only on this device</h2>
        <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
          This address is linked to your signed-in account. An address is public, so it can be
          watched, but it cannot move funds: sending needs the wallet&apos;s password and key
          on the device that holds them.
        </p>
        <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
          To send from here, restore your encrypted keystore in Settings, or open the wallet on
          the device where it was created.
        </p>
      </section>
    </div>
  );
}

/* ------------------------- On-chain wallet status ----------------------- */
function WalletChainStatus({ wallets, states = {}, baseReserve, activeName = '', selfOpenAvailable = false }) {
  if (!wallets?.length) return null;
  const reserveKnown = Number.isSafeInteger(baseReserve) && baseReserve > 0;
  const minimum = reserveKnown ? (BigInt(baseReserve) * 2n).toString() : null;
  const missing = wallets.filter((wallet) => states[wallet.name]?.balance?.kind === 'missing');

  return (
    <section className="nw-card nw-wallet-chain-status" aria-labelledby="nw-wallet-chain-title">
      <h2 id="nw-wallet-chain-title" style={{ color: 'var(--text)' }}>
        Wallet account status
      </h2>
      <p className="nw-small nw-dim" style={{ margin: '6px 0 10px' }}>
        Each address is checked directly against the network; this does not unlock or use its key.
      </p>
      <ul className="nw-acc-list">
        {wallets.map((wallet) => {
          const entry = states[wallet.name]?.balance;
          const notCreated = entry?.kind === 'missing';
          const exists = entry?.kind === 'exact';
          return (
            <li key={wallet.name} className="nw-acc-row nw-chain-wallet-row">
              <div className="nw-acc-main">
                <span className="nw-acc-name">{wallet.name}{wallet.name === activeName ? ' · active' : ''}</span>
                <span className="nw-acc-meta">
                  <span className="nw-mono">{shortAddr(wallet.pubkey, 6)}</span>
                  {exists ? (
                    <span className="nw-acc-bal">on chain · {formatExactBalance(entry.value)} NSAT</span>
                  ) : notCreated ? (
                    <span className="nw-badge warn">no on-chain account yet</span>
                  ) : entry?.kind === 'unavailable' ? (
                    <span className="nw-badge info">status unavailable</span>
                  ) : (
                    <span className="nw-acc-bal">checking…</span>
                  )}
                </span>
                {notCreated && (
                  <span className="nw-small nw-chain-minimum">
                    {selfOpenAvailable && wallet.name === activeName
                      ? 'This active wallet can open its Mainnet account with zero balance and zero fee.'
                      : minimum
                      ? `Needs at least ${fmtGroup(minimum)} NSAT in its first deposit (2× live base reserve).`
                      : 'Minimum first deposit unavailable — waiting for the live base reserve.'}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ul>
      {missing.length > 0 && (
        <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
          {selfOpenAvailable
            ? 'Open the active wallet for free before sending. Other wallets need to be opened from their own unlocked session.'
            : 'Until a wallet receives its minimum first deposit, it has no account on-chain and cannot send.'}
        </p>
      )}
    </section>
  );
}

/* --------------------------------- Overview ------------------------------ */
function OverviewPage({ active, wallets, balance, funded, walletChainStates, baseReserve, selfOpenPolicy, selfOpenBusy, onSelfOpen, bus, net, profileId, notify, onSend, onReceive, onActivity, onManage }) {
  // First run is one decision, not two competing forms: a phone wallet offers
  // Create or Import as a segmented control, then shows the chosen form.
  const [mode, setMode] = useState('create');
  // With a wallet already stored, creating another one is a deliberate act,
  // not something to put in front of the unlock form.
  const [showNew, setShowNew] = useState(false);
  const hideSetup = wallets.length > 0 && !showNew;
  if (!active) {
    return (
      <div>
        {wallets.length > 0 && (
          <WalletChainStatus wallets={wallets} states={walletChainStates} baseReserve={baseReserve} />
        )}
        {wallets.length > 0 && (
          <section className="nw-card" hidden={!hideSetup}>
            <h2 style={{ color: 'var(--text)' }}>Add another wallet</h2>
            <p className="nw-small nw-dim" style={{ margin: '8px 0 12px' }}>
              Create a new wallet or restore one from a backup. Existing wallets stay as they are.
            </p>
            <button type="button" className="nw-chip-btn" onClick={() => setShowNew(true)}>
              Create or import another wallet
            </button>
          </section>
        )}
        <div hidden={hideSetup}>
        <div className="nw-segmented" role="tablist" aria-label="Wallet setup">
          <button type="button" role="tab" aria-selected={mode === 'create'}
            className={'nw-seg' + (mode === 'create' ? ' is-active' : '')}
            onClick={() => setMode('create')}>Create</button>
          <button type="button" role="tab" aria-selected={mode === 'import'}
            className={'nw-seg' + (mode === 'import' ? ' is-active' : '')}
            onClick={() => setMode('import')}>Import</button>
        </div>

        {/* The website account belongs on the wallet screen itself: signing in
         * identifies the session, and someone who never opens Settings would
         * otherwise never see it. It touches no key, no balance and no seed. */}
        {SHOW_GOOGLE_ACCOUNT ? (
          <div className="nw-signin-entry"><GoogleAccount variant="row" /></div>
        ) : null}

        {/* Both forms stay in the markup — the segmented control only chooses
         * which one is shown, so a static export still carries both actions
         * and Import is one tap away instead of a page away. */}
        <section className="nw-card" hidden={mode !== 'create'}>
          <h2 style={{ color: 'var(--text)' }}>Create a New Wallet</h2>
          <p className="nw-small nw-dim">
            {bus.accountEmail
              ? `Signed in as ${bus.accountEmail}. The wallet name is already filled in — set a password and it is ready. Keys are generated and encrypted in this browser.`
              : `Generated and encrypted in this browser. Use a unique passphrase of at least ${MIN_PASSWORD_LENGTH} characters.`}
          </p>
          <form onSubmit={bus.doCreate} className="nw-txf" style={{ marginTop: 10 }}>
            <label className="nw-label" htmlFor="nw-new-name">Wallet name</label>
            <input id="nw-new-name" value={bus.newName}
              onChange={(e) => bus.setNewName(e.target.value)}
              placeholder="Personal wallet" required />
            <label className="nw-label" htmlFor="nw-new-pass">Password (≥ {MIN_PASSWORD_LENGTH} chars, needed to sign)</label>
            <input id="nw-new-pass" type="password" value={bus.newPass}
              onChange={(e) => bus.setNewPass(e.target.value)}
              minLength={MIN_PASSWORD_LENGTH} autoComplete="new-password" required />
            <div className="nw-small nw-dim">There is no server-side recovery.</div>
            <div className="nw-btn-row" style={{ margin: '4px 0 0' }}>
              <button type="submit" className="nw-send-btn" disabled={bus.busy}>
                Create Wallet</button>
            </div>
          </form>
        </section>
        <section className="nw-card" hidden={mode !== 'import'}>
          <h2 style={{ color: 'var(--text)' }}>Import Existing Wallet</h2>
          <p className="nw-small nw-dim">Encrypted immediately; never shown again.</p>
          <form onSubmit={bus.doImport} className="nw-txf" style={{ marginTop: 10 }}>
            <label className="nw-label" htmlFor="nw-imp-name">Wallet name</label>
            <input id="nw-imp-name" value={bus.newName}
              onChange={(e) => bus.setNewName(e.target.value)} required />
            <label className="nw-label" htmlFor="nw-imp-seed">Secret seed (S…)</label>
            <input id="nw-imp-seed" type="password" spellCheck={false} autoComplete="off"
              value={bus.importSeed} onChange={(e) => bus.setImportSeed(e.target.value)} required />
            <label className="nw-label" htmlFor="nw-imp-pass">Password (≥ {MIN_PASSWORD_LENGTH} chars)</label>
            <input id="nw-imp-pass" type="password" value={bus.newPass}
              onChange={(e) => bus.setNewPass(e.target.value)}
              minLength={MIN_PASSWORD_LENGTH} autoComplete="new-password" required />
            <div className="nw-btn-row" style={{ margin: '4px 0 0' }}>
              <button type="submit" className="nw-send-btn" disabled={bus.busy}>
                Import</button>
            </div>
          </form>
        </section>
        </div>
      </div>
    );
  }

  // `funded` comes from the gateway answer (404 → false). A known balance of 0
  // is not the same thing as a funded account, so never derive it from balance.
  const fundedBadge = funded;
  const exact = balance == null ? '…' : formatExactBalance(balance);
  return (
    <div className="nw-home">
      {/* The one number the app exists to show, centred the way the phone
       * build centres it: no card, no label competing with it. */}
      <section className="nw-hero">
        <div className="nw-hero-amount">
          {exact}
          <span className="nw-hero-unit">NSAT</span>
        </div>
        <div className="nw-hero-foot">
          <span className={'nw-badge ' + (fundedBadge === true ? 'ok' : 'warn')}>
            {fundedBadge === true ? 'funded' : fundedBadge === false ? 'not funded yet' : 'funding unknown'}
          </span>
          <button type="button" className="nw-chip-btn nw-mono"
            title="Copy your public address"
            onClick={async () => {
              await navigator.clipboard.writeText(active.pubkey);
              notify('📋 Copied: Address');
            }}>
            {shortAddr(active.pubkey, 8)}
          </button>
          {profileId ? (
            <button type="button" className="nw-chip-btn nw-mono"
              title="Copy your profile ID — a handle, not a payment address"
              onClick={async () => {
                await navigator.clipboard.writeText(profileId);
                notify('📋 Copied: profile ID');
              }}>
              {profileId}
            </button>
          ) : null}
        </div>
      </section>

      {wallets.length > 0 && (
        <WalletChainStatus wallets={wallets} states={walletChainStates} baseReserve={baseReserve}
          activeName={active.name} selfOpenAvailable={selfOpenPolicy?.available === true} />
      )}

      {funded === false && (
        <section className="nw-card nw-free-wallet-open" aria-labelledby="nw-free-wallet-open-title">
          <h2 id="nw-free-wallet-open-title" style={{ color: 'var(--text)' }}>Open your wallet on Mainnet</h2>
          <p className="nw-small nw-dim" style={{ margin: '8px 0 12px' }}>
            {selfOpenPolicy?.available
              ? 'Open it now with a zero balance and zero network fee. No 200,000,000 NSAT deposit or separate password is required.'
              : selfOpenPolicy?.reason || 'Checking whether free opening is available on the verified Mainnet…'}
          </p>
          {selfOpenPolicy?.available ? (
            <button type="button" className="nw-send-btn" disabled={selfOpenBusy || !net.netOk}
              onClick={onSelfOpen}>
              {selfOpenBusy ? 'Opening…' : 'Activate wallet for free'}
            </button>
          ) : selfOpenPolicy?.reason ? (
            <p role="status" className="nw-small nw-dim" style={{ margin: 0 }}>
              The wallet will remain available to receive funds. Retry the policy check after the network is reachable.
            </p>
          ) : null}
        </section>
      )}

      {/* Money on this device with a stale Drive copy is the one failure the
       * wallet cannot undo, so it is raised here and recedes on its own. */}
      <BackupReminder balance={balance} email={bus.accountEmail} notify={notify} />

      {/* Send · Receive · Backup — the round actions the phone build puts under
       * the balance. There is no Buy button: nothing behind it can sell NSAT. */}
      <div className="nw-quick-actions">
        <button type="button" className="nw-action-card" onClick={onSend}>
          <span className="nw-action-icon" aria-hidden>↗</span>
          <span className="nw-action-label">Send</span>
        </button>
        <button type="button" className="nw-action-card" onClick={onReceive}>
          <span className="nw-action-icon" aria-hidden>▦</span>
          <span className="nw-action-label">Receive</span>
        </button>
        <button type="button" className="nw-action-card" onClick={onManage}>
          <span className="nw-action-icon" aria-hidden>⇩</span>
          <span className="nw-action-label">Backup</span>
        </button>
      </div>

      {/* Same entry as on first run, above the asset list so it stays visible
       * without hunting through Settings. */}
      {SHOW_GOOGLE_ACCOUNT ? (
        <div className="nw-signin-entry"><GoogleAccount variant="row" /></div>
      ) : null}

      {/* One asset, listed the way a wallet lists tokens: name and exact
       * balance, with the live chain state directly under it. */}
      <div className="nw-assets">
        <button type="button" className="nw-asset" onClick={onActivity}>
          <span className="nw-asset-logo"><NsatCoinMark className="nw-coin-mark" /></span>
          <span className="nw-asset-main">
            <span className="nw-asset-name">NSAT</span>
            <span className="nw-asset-sub">SatoshiCore mainnet</span>
          </span>
          <span className="nw-asset-value">{exact}</span>
          <span className="nw-asset-chevron" aria-hidden>›</span>
        </button>
        <button type="button" className="nw-asset" onClick={onManage}>
          <span className="nw-asset-logo" aria-hidden>≣</span>
          <span className="nw-asset-main">
            <span className="nw-asset-name">Network &amp; fee</span>
            <span className="nw-asset-sub">
              <NetworkBadge net={net.net ? { ...net.net, ledger: net.ledger } : null} />
              {' · '}{net.fee != null ? `fee ${net.fee} NSAT` : 'fee …'}
            </span>
          </span>
          <span className="nw-asset-chevron" aria-hidden>›</span>
        </button>
      </div>
    </div>
  );
}

/* ---------------------------------- Send --------------------------------- */
function SendPage({ state, gate, busy, active, balance, funded, linkedRecipients = [], recipientBalances = {}, onChooseRecipient, onReview }) {
  // ONE preflight decides the disabled state and shows WHY (shared with the
  // Desktop wallet / prototype — NSAT-WALLET-BUTTON-STATES.md).
  const pf = sendPreflight({
    active,
    netOk: gate.netOk,
    dest: state.dest,
    amount: state.amount,
    balance,
    fee: gate.fee ?? '0',
    createDest: state.createDest,
    baseReserve: gate.reserve ?? 0,
  });
  const canReview = pf.ok;
  const block = pf.block;
  const hasBalance = balance != null;
  const mx = hasBalance ? maxSendable(balance, gate.fee ?? '0') : 0n;
  const doMax = () => {
    if (!hasBalance) return;
    // Max = exact balance − fee, BigInt only; empty form if nothing sendable
    const v = mx.toString();
    state.setAmount(v === '0' ? '' : v);
  };
  return (
    <section className="nw-card">
      <div className="nw-txf">
        <div className="nw-row">
          <label htmlFor="nw-dest">Recipient</label>
          <input id="nw-dest" spellCheck={false} className="nw-mono" value={state.dest}
            onChange={(e) => state.setDest(e.target.value)}
            placeholder="G… (56-char account address)" />
        </div>
        {linkedRecipients.length > 0 && (
          <div>
            <div className="nw-label">Other wallets linked to this account</div>
            <ul className="nw-acc-list nw-send-recipient-list">
              {linkedRecipients.map(({ address, name }) => (
                <li key={address}>
                  <button type="button"
                    className={'nw-acc-row nw-send-recipient' + (state.dest.trim() === address ? ' is-selected' : '')}
                    aria-pressed={state.dest.trim() === address}
                    onClick={() => onChooseRecipient?.(address)}>
                    <span className="nw-acc-main">
                      <span className="nw-acc-name">{name}</span>
                      <span className="nw-acc-meta">
                        <span className="nw-mono">{shortAddr(address, 6)}</span>
                        <span className="nw-acc-bal">{accountBalanceLine(recipientBalances[address])}</span>
                      </span>
                    </span>
                    <span className="nw-chip-btn">Use</span>
                  </button>
                </li>
              ))}
            </ul>
            <p className="nw-small nw-dim" style={{ margin: '6px 0 0' }}>
              Selecting a wallet fills its public address. Review the recipient before sending.
            </p>
          </div>
        )}
        <div className="nw-row">
          <label htmlFor="nw-amt">Amount NSAT</label>
          <input id="nw-amt" inputMode="numeric" value={state.amount}
            onChange={(e) => state.setAmount(e.target.value)}
            placeholder="exact integers — no decimals" />
        </div>
        <div className="nw-row nw-small">
          <label htmlFor="nw-max">Max</label>
          <button id="nw-max" type="button" className="nw-chip-btn"
            disabled={!hasBalance || mx <= 0n}
            title={hasBalance ? 'Set amount to exact balance − fee (BigInt math)' : 'Funding a brand-new account needs ≥ 2× base reserve.'}
            onClick={doMax}>
            Max (balance − fee)
          </button>
          {hasBalance && mx > 0n && (
            <span className="nw-small nw-dim">{fmtGroup(mx.toString())} NSAT sendable</span>
          )}
        </div>
        <div className="nw-row nw-small">
          <label htmlFor="nw-create">CREATE account</label>
          <label htmlFor="nw-create" style={{ display: 'flex', gap: 6, width: 'auto', alignItems: 'center' }}>
            <input id="nw-create" type="checkbox" style={{ width: 'auto' }}
              aria-label="Destination has no account yet (CREATE)"
              checked={state.createDest}
              onChange={(e) => state.setCreateDest(e.target.checked)} />
            Destination has no account yet (CREATE — funds act as starting balance)
          </label>
        </div>
        {state.createDest && (gate.reserve ?? 0) > 0 && (
          <div className="nw-small" style={{ color: 'var(--warn)' }}>
            CREATE needs ≥ {fmtGroup((BigInt(2 * gate.reserve)).toString())} NSAT at once (2× base reserve).
          </div>
        )}
        <div className="nw-row nw-small nw-dim"><label>Fee</label>
          <span>{gate.fee ?? '…'} NSAT per operation (live from the verified ledger; exact total shown at Review)</span></div>
        {funded === false && (
          <div role="status" className="nw-small nw-send-warning">
            This wallet has no on-chain account yet. Activate it for free from Wallet overview before sending.
          </div>
        )}
        <div className="nw-row">
          <button className="nw-send-btn" disabled={!canReview}
            onClick={onReview} aria-describedby={block ? 'nw-send-block-reason' : undefined}>
            Review Transaction</button>
        </div>
        {block && (
          <div id="nw-send-block-reason" role="status" className="nw-small"
            style={{
              color: block.kind === 'insufficient'
                ? 'var(--warn)'
                : block.kind === 'recipient' && !state.dest.trim()
                  ? 'var(--text-dim)'
                  : 'var(--danger)',
              marginTop: 2
            }}>
            {block.reason}
          </div>
        )}
        {pf.warn && (
          <div role="status" className="nw-small" style={{ color: 'var(--warn)', marginTop: 2 }}>
            {pf.warn.reason}
          </div>
        )}
      </div>
      {busy && <p className="nw-small nw-dim" style={{ marginTop: 8 }}>Working…</p>}
    </section>
  );
}

/* -------------------------------- Receive -------------------------------- */
function ReceivePage({ activePubkey, notify }) {
  return (
    <section className="nw-card" style={{ textAlign: 'center' }}>
      {!activePubkey
        ? <EmptyState text="No wallet selected" />
        : (<>
          <div className="nw-mono"
            style={{ wordBreak: 'break-all', padding: '12px 0', color: 'var(--cyan)' }}>
            {activePubkey}
          </div>
          <button className="nw-chip-btn"
            onClick={async () => {
              await navigator.clipboard.writeText(activePubkey);
              notify('📋 Copied: Address');
            }}>
            Copy address
          </button>
          <p className="nw-small nw-dim" style={{ marginTop: 14 }}>
            Public address only. A brand-new account needs 2× base reserve.
          </p>
        </>)}
    </section>
  );
}

/* -------------------------------- Shielded ------------------------------- */
// Honest parity with the Desktop wallet's gate model: the browser cannot run
// the native Orchard kernel, so Shielded operations are NOT offered here.
function ShieldedGatePage() {
  return (
    <div>
      <section className="nw-card nw-balance-card">
        <div className="nw-balance-row">
          <div>
            <div className="nw-balance-label">SHIELDED NSAT</div>
            <div className="nw-balance-amount">DESKTOP ONLY</div>
            <div className="nw-small nw-dim">
              Needs the native prover, which only the Desktop Wallet runs.
            </div>
          </div>
        </div>
      </section>
    </div>
  );
}

/* -------------------------------- Activity ------------------------------- */
/* Mint status card. It is the first thing Activity shows: the mint is
 * close-level accounting carried in the ledger header, so it can never be a row
 * in the transfer list, it needs no unlocked wallet to read, and it must not sit
 * below the unlock form the page body renders. Every figure comes from that
 * header — never from a rate applied to the current height. */
function MintStatusCard({ mint }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const chainTime = (seconds) => {
    const n = Number(seconds);
    return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toLocaleString() : '';
  };
  const mintData = mint?.data;
  const eras = Array.isArray(mint?.timeline) ? mint.timeline : [];
  const { supply, minted } = supplyAndMinted(mintData?.total_coins);
  return (
    <section className="nw-card nw-mint-head" aria-labelledby="nw-mint-title">
        <div className="nw-mint-compact-top">
          <h2 id="nw-mint-title">Mint status</h2>
          <span className={`nw-badge ${mint?.error ? 'warn' : mintData ? 'ok' : 'info'}`}>
            {mint?.error ? 'stale' : mintData ? 'live' : 'loading'}
          </span>
        </div>
        {mint?.phase === 'loading' || mint?.phase === 'idle' ? (
          <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
            Reading the mint state from the ledger header…
          </p>
        ) : !mintData ? (
          <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
            {`No indexed ledger header carries the Founder Mint extension yet${mint?.error ? ` (${mint.error})` : ''}. No minted total is shown rather than an estimate.`}
          </p>
        ) : (
          <>
            <div className="nw-mint-head-value">{minted == null ? '—' : `${fmtGroup(minted)} NSAT`}</div>
            <div className="nw-mint-live-meta">
              {`Minted since activation · ledger ${fmtGroup(String(mintData.ledger))}`}
              {` · heartbeat ${fmtGroup(String(mintData.heartbeat ?? 0))}`}
              {mint?.fetchedAt
                ? ` · updated ${Math.max(0, Math.floor((now - mint.fetchedAt) / 1000))}s ago`
                : ''}
            </div>
            <details className="nw-mint-details">
              <summary>More mint status</summary>
            <div className="nw-kv" style={{ marginTop: 6 }}>
              <span className="nw-k">Total supply on chain</span>
              <span className="nw-v">{supply == null ? '—' : `${fmtGroup(supply)} NSAT`}</span>
            </div>
            <div className="nw-kv">
              <span className="nw-k">Heartbeats counted</span>
              <span className="nw-v">{fmtGroup(String(mintData.heartbeat ?? 0))}</span>
            </div>
            <div className="nw-kv">
              <span className="nw-k">Pending escrow</span>
              <span className="nw-v">{String(mintData.escrow ?? '0') === '0'
                ? 'none — fully delivered'
                : `${fmtGroup(String(mintData.escrow))} NSAT`}</span>
            </div>
            <div className="nw-kv">
              <span className="nw-k">As of ledger</span>
              <span className="nw-v">{`${fmtGroup(String(mintData.ledger))}${chainTime(mintData.close_time) ? ` · ${chainTime(mintData.close_time)}` : ''}`}</span>
            </div>
            {mintData.activation_ledger != null && (
              <div className="nw-kv">
                <span className="nw-k">Activation ledger</span>
                <span className="nw-v">{fmtGroup(String(mintData.activation_ledger))}</span>
              </div>
            )}
            {eras.length > 0 && (
              <details className="nw-mint-eras">
                <summary>
                  <span>{`Issuance eras · ${eras.length}`}</span>
                  <span className="nw-dim">
                    {`${fmtGroup(String(eras.reduce((sum, era) => sum + Number(era.ledgers || 0), 0)))} ledgers`}
                  </span>
                </summary>
                <p className="nw-small nw-dim" style={{ margin: '6px 0 0' }}>
                  Each era is a run of finalized ledgers whose header supply (totalCoins) grew by the
                  same exact amount at every close, read from the headers themselves.
                </p>
                <ul className="nw-tx-list" style={{ marginTop: 8 }}>
                  {eras.map((era) => (
                    <li key={`${era.from_ledger}-${era.to_ledger}`} className="nw-tx-row"
                      style={{ alignItems: 'flex-start' }}>
                      <div style={{ flex: 1 }}>
                        <div>
                          {`Ledger ${fmtGroup(String(era.from_ledger))}–${fmtGroup(String(era.to_ledger))}`}{' '}
                          <span className="nw-badge info">{`${fmtGroup(String(era.ledgers))} ledgers`}</span>
                        </div>
                        <div className="nw-small nw-dim">
                          {`heartbeats ${fmtGroup(String(era.heartbeat_from))}–${fmtGroup(String(era.heartbeat_to))}`}
                          {chainTime(era.opened_at) ? ` · ${chainTime(era.opened_at)}` : ''}
                        </div>
                      </div>
                      <div style={{ textAlign: 'right' }}>
                        {era.per_ledger == null
                          ? <span className="nw-badge warn">rate unknown</span>
                          : `${fmtGroup(String(era.per_ledger))} / ledger`}
                        <div className="nw-small nw-dim">
                          {`${fmtGroup(String(era.minted))} NSAT${era.complete ? '' : ' · partial'}`}
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
                {mint?.unattributed != null && mint.unattributed !== '0' && (
                  <p className="nw-small" style={{ margin: '8px 0 0', color: 'var(--warn)' }}>
                    {`${fmtGroup(String(mint.unattributed))} NSAT of header supply growth is not attributable to an era: this index is missing ledgers inside that range.`}
                  </p>
                )}
              </details>
            )}
            {mint?.error ? (
              <p className="nw-small" style={{ margin: '8px 0 0', color: 'var(--warn)' }}>
                {`The last refresh did not answer (${mint.error}). The figures above are the last header read, not a frozen estimate.`}
              </p>
            ) : null}
            <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
              {`Read from the ledger header: totalCoins minus the fixed genesis supply of ${fmtGroup(GENESIS_SUPPLY.toString())} NSAT. `}
              One heartbeat is one finalized ledger; the mint is written during the close, so it is
              not a transaction and never appears in a transfer list. Re-read every 5 seconds while
              this page is open, and again when you return to the tab.
            </p>
            </details>
          </>
        )}
      </section>

  );
}

function TransferNotices({ notices }) {
  if (!notices || notices.length === 0) return null;
  return (
    <section className="nw-card nw-notices" aria-labelledby="nw-notices-title">
      <div className="nw-notices-head">
        <h2 id="nw-notices-title">Transfer notices</h2>
        <span className="nw-badge info">{notices.length}</span>
      </div>
      <p className="nw-small nw-dim" style={{ margin: '6px 0 0' }}>
        Confirmed by the ledger for this wallet. Each notice is built on this device from the
        indexer&rsquo;s committed row — nothing is sent to the other party or to any server.
      </p>
      <ul className="nw-notice-list">
        {notices.map((notice) => (
          <li key={notice.id} className={'nw-notice' + (notice.failed ? ' is-failed' : '')}>
            <span className="nw-notice-dir" aria-hidden>
              {notice.direction === 'in' ? '↙' : notice.direction === 'out' ? '↗' : '⇄'}
            </span>
            <div style={{ flex: 1 }}>
              <div className="nw-notice-title">{notice.title}</div>
              {notice.detail ? <div className="nw-small nw-dim">{notice.detail}</div> : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ActivityPage({ history, activeName, chain, notices, onLoadOlder, onRecheck, canRecheck }) {
  // Anything the index already knows is shown from the index; the local list
  // keeps only what the chain has not reported yet (a transfer sent moments
  // ago, or one the node rejected before inclusion).
  const chainItems = chain?.items || [];
  const onChainHashes = new Set(chainItems.map((item) => String(item.hash || '').toLowerCase()));
  const localOnly = (history || []).filter(
    (entry) => !onChainHashes.has(String(entry.txhash || '').toLowerCase()),
  );
  const chainTime = (seconds) => {
    const n = Number(seconds);
    return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toLocaleString() : '';
  };
  const coverage = chain?.coverage;
  const total = chain?.total;
  const shown = chainItems.length;
  const sent = chainItems.filter((item) => item.direction === 'out').length;
  const received = chainItems.filter((item) => item.direction !== 'out').length;
  return (
    <div>
      <TransferNotices notices={notices} />
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          {activeName ? `On-chain activity — ${activeName}` : 'On-chain activity'}
          <span className="nw-badge info">from the chain index · read-only</span>
        </h2>
        {chain?.phase === 'none' ? (
          <EmptyState text="No wallet selected." />
        ) : chain?.phase === 'loading' || chain?.phase === 'idle' ? (
          <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>Reading the chain index…</p>
        ) : chain?.phase === 'unavailable' ? (
          <p className="nw-small" style={{ margin: '10px 0 0', color: 'var(--warn)' }}>
            {`Chain history is unavailable right now${chain.error ? ` (${chain.error})` : ''}. Transfers signed on this device still appear below.`}
          </p>
        ) : chainItems.length === 0 ? (
          <>
            <EmptyState text="No indexed transfers for this address." />
            {coverage?.from_ledger != null && (
              <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
                {`The index covers ledgers ${fmtGroup(String(coverage.from_ledger))}–${fmtGroup(String(coverage.to_ledger))}, and no transfer in that range involves this address.`}
              </p>
            )}
          </>
        ) : (
          <>
          <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
            {`Showing ${fmtGroup(String(shown))}${total != null && total > shown ? ` of ${fmtGroup(String(total))}` : ''} indexed transfers · ${fmtGroup(String(sent))} sent · ${fmtGroup(String(received))} received`}
          </p>
          <ul className="nw-tx-list" style={{ marginTop: 10 }}>
            {chainItems.map((item) => (
              <li key={historyKey(item)} className="nw-tx-row">
                {explorerHrefFor(item.hash) ? (
                  <a className="nw-tx-open" href={explorerHrefFor(item.hash)}
                    target="_blank" rel="noreferrer"
                    aria-label={`Open transaction ${item.hash} in the chain explorer (new tab)`} />
                ) : null}
                <div className={'nw-tx-dir ' + (item.direction === 'out' ? 'sent' : 'rec')}>
                  {item.direction === 'out' ? '↗' : '↙'}</div>
                <div style={{ flex: 1 }}>
                  <div>
                    {item.direction === 'out' ? 'To' : 'From'}{' '}
                    {explorerAccountHref(item.counterparty) ? (
                      <a className="nw-mono nw-addr-link" href={explorerAccountHref(item.counterparty)}
                        target="_blank" rel="noreferrer"
                        title={`Open ${item.counterparty} in the chain explorer`}>
                        {shortAddr(item.counterparty)}
                      </a>
                    ) : (
                      <span className="nw-mono">{shortAddr(item.counterparty)}</span>
                    )}{' '}
                    <span className={'nw-badge ' + (item.success ? 'ok' : 'err')}>
                      {item.success ? 'confirmed' : (item.result_code || 'failed')}</span>
                  </div>
                  <div className="nw-small nw-dim">
                    {`${item.kind || 'payment'} · fee ${item.fee ?? '—'}${chainTime(item.close_time) ? ` · ${chainTime(item.close_time)}` : ''}`}
                  </div>
                  {String(item.hash || '') && (
                    <div className="nw-small nw-dim nw-mono">
                      {`${String(item.hash).slice(0, 10)}…${String(item.hash).slice(-8)}`}
                      {explorerHrefFor(item.hash) ? <span className="nw-tx-go">explorer ↗</span> : null}
                    </div>
                  )}
                </div>
                <div style={{ textAlign: 'right' }}>
                  {`${item.direction === 'out' ? '−' : '+'}${fmtGroup(String(item.amount_stroops ?? item.amount ?? '0'))} NSAT`}
                  <div className="nw-small nw-dim">
                    {item.success ? `ledger ${item.ledger}` : `ledger ${item.ledger} · not moved`}
                  </div>
                </div>
              </li>
            ))}
          </ul>
          {chain.error && (
            <p className="nw-small" style={{ margin: '8px 0 0', color: 'var(--warn)' }}>{chain.error}</p>
          )}
          <div className="nw-btn-row" style={{ margin: '10px 0 0' }}>
            {chain.next ? (
              <button type="button" className="nw-chip-btn" onClick={onLoadOlder}
                disabled={Boolean(chain.loadingMore)}>
                {chain.loadingMore ? 'Loading older transfers…' : 'Load older transfers'}
              </button>
            ) : (
              <span className="nw-badge ok">end of indexed history</span>
            )}
          </div>
          {coverage?.from_ledger != null && (
            <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
              {`Index coverage: ledgers ${fmtGroup(String(coverage.from_ledger))}–${fmtGroup(String(coverage.to_ledger))} (${fmtGroup(String(coverage.ledgers))} ledgers). Transfers outside that range are not in this index.`}
            </p>
          )}
          </>
        )}
      </section>

      <section className="nw-card">
        <h2 style={{ color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          Signed on this device
          <span className="nw-badge info">local record</span>
        </h2>
        {localOnly.length === 0 ? (
          <EmptyState text={chainItems.length > 0
            ? 'Nothing pending — every transfer signed here also appears in the chain index.'
            : 'No signed transfers yet.'} />
        ) : (
          <ul className="nw-tx-list" style={{ marginTop: 10 }}>
            {localOnly.map((h, i) => (
              <li key={`${h.txhash || 'row'}-${i}`} className="nw-tx-row">
                {explorerHrefFor(h.txhash) ? (
                  <a className="nw-tx-open" href={explorerHrefFor(h.txhash)}
                    target="_blank" rel="noreferrer"
                    aria-label={`Open transaction ${h.txhash} in the chain explorer (new tab)`} />
                ) : null}
                <div className={'nw-tx-dir ' + (h.dir === 'sent' ? 'sent' : 'rec')}>
                  {h.dir === 'sent' ? '↗' : '↙'}</div>
                <div style={{ flex: 1 }}>
                  <div>
                    {h.dir === 'sent' ? 'To' : 'Received'}{' '}
                    {explorerAccountHref(h.to) ? (
                      <a className="nw-mono nw-addr-link" href={explorerAccountHref(h.to)}
                        target="_blank" rel="noreferrer"
                        title={`Open ${h.to} in the chain explorer`}>
                        {shortAddr(h.to)}
                      </a>
                    ) : (
                      <span className="nw-mono">{shortAddr(h.to)}</span>
                    )}{' '}
                    <span className={'nw-badge ' + (h.status === 'confirmed' ? 'ok' : h.status === 'failed' ? 'err' : 'warn')}>
                      {h.status}</span>
                  </div>
                  <div className="nw-small nw-dim">{h.time} · fee {h.fee}</div>
                  {h.result_code && (
                    <div className="nw-small nw-dim">result {h.result_code}{h.evidence ? ` · ${h.evidence}` : ''}</div>
                  )}
                  {h.reason && <div className="nw-small nw-dim">reason {h.reason}</div>}
                  {explorerHrefFor(h.txhash) ? (
                    <div className="nw-small nw-dim nw-mono">
                      {`${String(h.txhash).slice(0, 10)}…${String(h.txhash).slice(-8)}`}
                      <span className="nw-tx-go">explorer ↗</span>
                    </div>
                  ) : null}
                </div>
                <div style={{ textAlign: 'right' }}>
                  {fmtGroup(h.amount)} NSAT
                  {h.ledger && <div className="nw-small nw-dim">ledger {h.ledger}</div>}
                  {canRecheck && h.status !== 'confirmed' && h.status !== 'failed' && (
                    <button type="button" className="nw-chip-btn" style={{ marginTop: 4 }}
                      onClick={() => onRecheck(h)}>Check ledger</button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

    </div>
  );
}

/* ------------------------------- Settings -------------------------------- */
function SettingsPage({ s, onShielded, onOpenContacts }) {
  return (
    <div>
      {SHOW_GOOGLE_ACCOUNT ? <GoogleAccount /> : null}
      {SHOW_GOOGLE_ACCOUNT ? <ProfileCard /> : null}
      {/* Contacts are account state, so the entry point sits next to the account
       * and the profile rather than in the tab bar: the bar stays a wallet. */}
      {SHOW_GOOGLE_ACCOUNT ? (
        <section className="nw-card">
          <h2 style={{ color: 'var(--text)' }}>Contacts</h2>
          <p className="nw-small nw-dim" style={{ margin: '8px 0 12px' }}>
            Who may start a conversation with you, who is waiting for an answer, and who
            is blocked. Find people by @profile ID, wallet address or a consented email.
          </p>
          <button type="button" className="nw-chip-btn" onClick={onOpenContacts}>
            Manage contacts
          </button>
        </section>
      ) : null}
      <ChatArchiveCard session={s.chatSession || s.active} />
      <PwaStorageCard />
      {SHOW_GOOGLE_ACCOUNT ? <DriveBackupCard onKeystoreChanged={s.onReloadWallets} /> : null}
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Privacy</h2>
        <div className="nw-kv" style={{ marginTop: 10 }}>
          <span className="nw-k">Device unlock</span>
          <span className="nw-v">
            {s.active ? (
              <button className="nw-chip-btn" onClick={s.onToggleBiometric} disabled={s.busy}>
                {s.biometricWallets.includes(s.active.name) ? 'Turn off on this browser' : 'Set up Face ID / device unlock'}
              </button>
            ) : <span className="nw-badge info">{s.biometricWallets.length ? 'available on this browser' : 'not set up'}</span>}
          </span>
        </div>
        <p className="nw-small nw-dim" style={{ margin: '6px 0 10px' }}>
          Uses your device&apos;s secure check (Face ID, fingerprint, Windows Hello, or device PIN, depending on the device). This site never sees face or fingerprint data. Your password remains the backup; this setup works only in this browser.
        </p>
        <div className="nw-kv">
          <span className="nw-k">Signing power</span>
          <span className="nw-v">
            {s.active
              ? <button className="nw-chip-btn" onClick={s.doLock}>Lock now (clears key from memory)</button>
              : <span className="nw-badge warn">locked — no seed in memory</span>}
          </span>
        </div>
      </section>
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Stored wallets</h2>
        {s.wallets.length === 0
          ? <EmptyState text="No wallets stored yet" />
          : <ul className="nw-tx-list" style={{ marginTop: 10 }}>
            {s.wallets.map((w) => (
              <li key={w.name} className="nw-tx-row">
                <div style={{ flex: 1 }}>
                  <div>{w.name}</div>
                  <div className="nw-small nw-dim nw-mono">{shortAddr(w.pubkey)}</div>
                </div>
                {s.active?.name === w.name
                  ? <span className="nw-badge ok">active</span>
                  : (
                    <button type="button" className="nw-chip-btn"
                      onClick={() => s.onSwitch(w.name)}
                      title="Lock the current wallet and unlock this one">
                      Switch
                    </button>
                  )}
              </li>
            ))}
          </ul>}
      </section>
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Backup & restore</h2>
        <p className="nw-small nw-dim" style={{ margin: '8px 0 12px' }}>
          Encrypted keystore. Restores here or in another browser.
        </p>
        <div className="nw-btn-row" style={{ margin: 0 }}>
          <button className="nw-send-btn" onClick={s.doBackup}>Export encrypted backup</button>
          <label className="nw-chip-btn" style={{ cursor: 'pointer' }}>
            Restore keystore
            <input type="file" accept=".json" style={{ display: 'none' }}
              onChange={s.doRestore} />
          </label>
        </div>
      </section>
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Shielded transfers</h2>
        <p className="nw-small nw-dim" style={{ margin: '8px 0 12px' }}>
          Desktop only — the browser has no verified Orchard prover, so this wallet will not
          pretend to offer a private transfer.
        </p>
        <button type="button" className="nw-chip-btn" onClick={onShielded}>
          Why shielded is desktop-only
        </button>
      </section>
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Appearance</h2>
        <div className="nw-kv" style={{ marginTop: 10, alignItems: 'center' }}>
          <span className="nw-k">Theme</span>
          <span className="nw-v" style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <ThemeToggle />
          </span>
        </div>
        <p className="nw-small nw-dim" style={{ margin: '8px 0 0' }}>
          Follows this browser. If you opted in, the choice is also stored with your Google
          account.
        </p>
      </section>
      {/* The wallet is the whole site now — no site header above it — so the
       * rest of SatoshiCore is reached from here instead of from a nav bar. */}
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>SatoshiCore</h2>
        <div className="nw-linklist">
          <a className="nw-linkrow" href="/explorer/">Search the chain<span aria-hidden>›</span></a>
          <a className="nw-linkrow" href="/dashboard/">Explorer<span aria-hidden>›</span></a>
          <a className="nw-linkrow" href="/docs/">Docs<span aria-hidden>›</span></a>
          <a className="nw-linkrow" href="/status/">Network status<span aria-hidden>›</span></a>
        </div>
        <p className="nw-small nw-dim" style={{ margin: '10px 0 0' }}>
          Non-custodial · {NSAT.baseFee} NSAT per operation · not a sale or investment offer.
        </p>
      </section>
      <section className="nw-card">
        <h2 style={{ color: 'var(--text)' }}>Security model</h2>
        <div className="nw-kv" style={{ marginTop: 10 }}>
          <span className="nw-k">Keys</span>
          <span className="nw-v">Ed25519 · PBKDF2 + AES-GCM in this browser</span></div>
        <div className="nw-kv"><span className="nw-k">Signing</span>
          <span className="nw-v">client-side only — the gateway never sees a key</span></div>
        <div className="nw-kv"><span className="nw-k">Network gate</span>
          <span className="nw-v">exact identity match before any signature</span></div>
      </section>
    </div>
  );
}

/* --------------------------------- Shared -------------------------------- */
function NetworkBadge({ net }) {
  if (net == null) return <span className="nw-badge warn">● connecting…</span>;
  if (net.ok) {
    return (
      <span className="nw-badge ok">
        ● Mainnet verified
        {net.ledger != null ? ` · ledger ${Number(net.ledger).toLocaleString()}` : ''}
      </span>
    );
  }
  return <span className="nw-badge err">● Offline / identity mismatch</span>;
}

/* The NSAT coin: the gold ring and N from the app icon (public/icons),
 * redrawn as inline SVG so it stays sharp at any size and needs no raster
 * fetch inside the wallet shell. */
function NsatCoinMark({ className = '' }) {
  return (
    <svg className={className} viewBox="0 0 64 64" aria-hidden="true" focusable="false">
      <circle cx="32" cy="32" r="27" fill="#050a14" stroke="#f0b90b" strokeWidth="4" />
      <path d="M21 44V20l22 24V20" fill="none" stroke="#f0b90b"
        strokeWidth="5.5" strokeLinecap="square" strokeLinejoin="miter" />
    </svg>
  );
}

function EmptyState({ text }) {
  const [first, ...rest] = String(text).split('\n');
  return (
    <div className="nw-empty">
      <div className="nw-empty-big" aria-hidden>◇</div>
      {first}
      {rest.length > 0 && (
        <div className="nw-small nw-dim" style={{ marginTop: 4 }}>{rest.join(' ')}</div>
      )}
    </div>
  );
}

// One line per wallet in the switcher. "not on chain yet" is a real state (a
// fresh address is invisible until its first deposit), not a failure.
function accountBalanceLine(entry) {
  if (!entry || entry.kind === 'loading') return '…';
  if (entry.kind === 'missing') return 'not on chain yet';
  if (entry.kind === 'unavailable') return 'balance unavailable';
  return `${formatExactBalance(entry.value)} NSAT`;
}

function shortAddr(addr, keep = 8) {
  if (!addr) return '—';
  return addr.length <= keep * 2 + 3 ? addr : `${addr.slice(0, keep)}…${addr.slice(-4)}`;
}

// The explorer accepts an account ID or a transaction hash as `?q=`. Only a
// well-formed hash is offered as a link: a local row that never got one (or a
// malformed index row) would otherwise open the explorer on an error.
const EXPLORER_HASH_RE = /^[0-9a-f]{64}$/i;
const ACCOUNT_ID_RE = /^G[A-Z2-7]{55}$/;

function explorerHrefFor(hash) {
  const value = String(hash || '').trim();
  return EXPLORER_HASH_RE.test(value) ? `/explorer/?q=${value.toLowerCase()}` : '';
}

// The same lookup takes an account ID, so the other party in a transfer is one
// click away too. Mixed case is normalised rather than rejected: the node and
// the indexer both answer for the upper-case form.
function explorerAccountHref(address) {
  const value = String(address || '').trim().toUpperCase();
  return ACCOUNT_ID_RE.test(value) ? `/explorer/?q=${value}` : '';
}
