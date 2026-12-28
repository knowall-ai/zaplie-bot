import React, {
  useState,
  useEffect,
  useCallback,
  useContext,
  useRef,
} from 'react';
import styles from './SendZapsPopup.module.css';
import { RewardNameContext } from './RewardNameContext';
import { isFunded } from '../services/wallet/walletSelection';
import { useCache } from '../utils/CacheContext';
import { sendZap, newIdempotencyKey } from '../services/wallet/payments';
import { getUsers } from '../services/wallet/users';
import { getUserWallets } from '../services/wallet/wallets';
import { useMsal } from '@azure/msal-react';
import { signedInAccount } from '../services/adminRole';
import loaderGif from '../images/Loader.gif';
import ZapIcon from '../images/ZapIcon.svg';
import checkmarkIcon from '../images/CheckmarkCircleGreen.svg';
import dismissIcon from '../images/DismissCircleRed.svg';

interface SendZapsPopupProps {
  onClose: () => void;
}

// Extended User type with wallet information for this component

const PRESET_AMOUNTS = [5000, 10000, 25000];

const MAX_ZAP_AMOUNT = 1000000;

// Three gateway answers mean this key can never succeed again, and none of
// them means "definitely not paid" (see lnbitsGatewayService.js):
//
//   - outcome_unknown - the zap was paid but the success could not be recorded
//   - failed - the payment was attempted and threw, so the key is poisoned
//     deliberately; that is fail-closed, not proof the money stayed put
//   - the key is already bound to a different zap
//
// Retrying any of them with the same key 409s forever, and minting a fresh key
// would risk a second payment for the first two, so the popup closes instead.
// "Zap request is already in progress" is deliberately absent: retrying that
// one replays the in-flight attempt's result once it settles, which is safe.
const TERMINAL_ZAP_ERRORS = [
  /contact support/i,
  /cannot be retried safely/i,
  /already used for another zap/i,
];

// The recipient select's test id, shared with the tests.
export const RECIPIENT_SELECT_TEST_ID = 'zap-recipient-select';

export const BALANCE_UNAVAILABLE_ERROR =
  'Your allowance balance is unavailable, so zaps cannot be sent right now.';

const isDoNotRetryError = (message: string | null) =>
  Boolean(
    message && TERMINAL_ZAP_ERRORS.some(pattern => pattern.test(message)),
  );

const parseZapAmount = (value: string): number | null => {
  if (!/^\d+$/.test(value.trim())) {
    return null;
  }
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_ZAP_AMOUNT
    ? parsed
    : null;
};

const SendZapsPopup: React.FC<SendZapsPopupProps> = ({ onClose }) => {
  const [selectedUser, setSelectedUser] = useState<string>('');
  const [amount, setAmount] = useState<string>('');
  const [memo, setMemo] = useState<string>('');
  // One key per zap attempt, deliberately outside React state so a re-render
  // cannot change it mid-flight. The gateway can time the browser out while it
  // is still paying, so pressing Send again has to replay the same key or it
  // pays a second time.
  //
  // It is keyed on the request actually sent, not on the raw form fields: an
  // empty memo goes out as "Zap payment", so typing that into the memo box
  // between attempts changes the field without changing the request, and
  // minting a new key there would pay twice. Cleared on success, because the
  // next Send is a new zap.
  const zapKeyRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isLoadingUsers, setIsLoadingUsers] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [users, setUsers] = useState<User[]>([]);
  const [currentUserWallets, setCurrentUserWallets] = useState<{
    allowance: Wallet | null;
    /** null when the gateway could not read the allowance balance. */
    balance: number | null;
  }>({
    allowance: null,
    balance: null,
  });
  const [sendAnonymously, setSendAnonymously] = useState(false);
  const [selectedValue, setSelectedValue] = useState<string>('');
  const [paymentHash, setPaymentHash] = useState<string | null>(null);

  const { cache, setCache } = useCache();
  const { instance, accounts } = useMsal();
  const rewardNameContext = useContext(RewardNameContext);
  const rewardsName = rewardNameContext.rewardNameLabel;

  const loadUsers = useCallback(async () => {
    setIsLoadingUsers(true);
    try {
      // The active account, the one the gateway pays from; read here, not
      // per render, since MSAL builds a fresh object on every read.
      const account = signedInAccount(instance, accounts);
      if (!account?.localAccountId) {
        setIsLoadingUsers(false);
        return;
      }

      // Get users from cache or fetch them
      let allUsers = cache['allUsers'] as User[];
      if (!allUsers || allUsers.length === 0) {
        const fetchedUsers = await getUsers({});
        if (fetchedUsers && fetchedUsers.length > 0) {
          allUsers = fetchedUsers;
          setCache('allUsers', fetchedUsers);
        } else {
          setIsLoadingUsers(false);
          return;
        }
      }

      // Fetch current user's wallet
      const currentUserData = allUsers.find(
        u => u.aadObjectId === account.localAccountId,
      );

      if (currentUserData) {
        // Always fetch fresh wallet data to get accurate balance
        const wallets = await getUserWallets(currentUserData.id);
        const allowanceWallet = wallets?.find(w =>
          w.name.toLowerCase().includes('allowance'),
        );
        // A balance the gateway could not read is null, not 0. Treating it
        // as 0 here would block zaps while claiming the wallet is empty, so
        // it stays null and the UI says the balance is unavailable.
        const currentBalance =
          allowanceWallet && isFunded(allowanceWallet)
            ? allowanceWallet.balance_msat / 1000
            : null;

        setCurrentUserWallets({
          allowance: allowanceWallet || null,
          balance: currentBalance,
        });
      }

      // Filter out current user. Where each recipient receives (their own
      // Private wallet) is the gateway's business: it answers with a clear
      // error for someone who has not registered a receive address yet.
      const otherUsers = allUsers.filter(
        u => u.aadObjectId !== account.localAccountId,
      );

      setUsers(otherUsers);
    } catch (err) {
      setError('Failed to load users');
    } finally {
      setIsLoadingUsers(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance, accounts]); // cache and setCache are from context and are stable, intentionally excluded

  useEffect(() => {
    void loadUsers();
  }, [loadUsers]);

  const handleUserSelect = (userId: string) => {
    setSelectedUser(userId);
  };

  if (!rewardNameContext) {
    return null;
  }

  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      onClose();
    }
  };

  const handlePresetAmount = (presetAmount: number) => {
    setAmount(presetAmount.toString());
  };

  const handleSendZap = async () => {
    // Validation
    if (!selectedUser) {
      setError('Please select a user');
      return;
    }

    // Sats are indivisible, and the gateway caps a single zap, so a decimal or
    // oversized amount is rejected here rather than becoming a failed payment.
    const zapAmount = parseZapAmount(amount);
    if (zapAmount === null) {
      setError(
        `Please enter a whole number between 1 and ${MAX_ZAP_AMOUNT.toLocaleString()}`,
      );
      return;
    }

    // Balance validation
    if (currentUserWallets.balance === null) {
      setError(BALANCE_UNAVAILABLE_ERROR);
      return;
    }
    if (zapAmount > currentUserWallets.balance) {
      setError(
        `Insufficient balance. You have ${currentUserWallets.balance} ${rewardsName} available.`,
      );
      return;
    }

    if (!currentUserWallets.allowance) {
      setError('Allowance wallet not found');
      return;
    }

    const recipient = users.find(u => u.id === selectedUser);
    if (!recipient) {
      setError('Recipient not found');
      return;
    }

    setIsLoading(true);
    setError(null);

    try {
      // Build the memo with value and anonymous prefix if needed
      let paymentMemo = memo || 'Zap payment';
      if (selectedValue) {
        paymentMemo = `[${selectedValue.charAt(0).toUpperCase() + selectedValue.slice(1)}] ${paymentMemo}`;
      }
      if (sendAnonymously) {
        paymentMemo = `[Anonymous] ${paymentMemo}`;
      }

      // A genuinely different zap gets its own key; an identical retry does
      // not. Reusing a key for changed details would be refused with a 409.
      const fingerprint = JSON.stringify([
        recipient.id,
        zapAmount,
        paymentMemo,
      ]);
      if (zapKeyRef.current?.fingerprint !== fingerprint) {
        zapKeyRef.current = { fingerprint, key: newIdempotencyKey() };
      }
      const result = await sendZap(
        recipient.id,
        zapAmount,
        paymentMemo,
        zapKeyRef.current.key,
      );

      if (result && result.payment_hash) {
        // Settled: the next Send is a different zap and needs its own key.
        zapKeyRef.current = null;
        setPaymentHash(result.payment_hash);
        setSuccess(true);
        // Optimistic update for immediate UI feedback
        // Fresh balance will be fetched from API when popup reopens
        const updatedBalance =
          currentUserWallets.balance === null
            ? null
            : currentUserWallets.balance - zapAmount;
        setCurrentUserWallets(prev => ({ ...prev, balance: updatedBalance }));
      } else {
        throw new Error('Payment failed');
      }
    } catch (err) {
      console.error('Error sending zap:', err);
      setError(err instanceof Error ? err.message : 'Failed to send zap');
    } finally {
      setIsLoading(false);
    }
  };

  const handleClose = () => {
    zapKeyRef.current = null;
    setSuccess(false);
    setError(null);
    onClose();
  };

  const selectedUserData = users.find(u => u.id === selectedUser);
  const isSendDisabled =
    !selectedUser || !amount || parseZapAmount(amount) === null;

  // Get initials for avatar placeholder
  const getInitials = (name?: string) => {
    if (!name) return '?';
    const parts = name.split(' ');
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return name[0]?.toUpperCase() || '?';
  };

  return (
    <div className={styles.overlay} onClick={handleOverlayClick}>
      {!isLoading && !success && !error && (
        <div className={styles.popup}>
          {/* Header Banner with lightning pattern */}
          <div className={styles.headerBanner}>
            <div className={styles.avatarContainer}>
              {selectedUserData ? (
                <div className={styles.avatarPlaceholder}>
                  {getInitials(selectedUserData.displayName)}
                </div>
              ) : (
                <div className={styles.avatarPlaceholder}>
                  <img
                    src={ZapIcon}
                    alt=""
                    aria-hidden="true"
                    className={styles.avatarIcon}
                  />
                </div>
              )}
            </div>
          </div>

          {/* Popup Content */}
          <div className={styles.popupContent}>
            <h2 className={styles.title}>Send some zaps</h2>
            <p className={styles.text}>
              Show gratitude, thanks and recognising awesomeness to others in
              your team
            </p>

            {/* Two Column Layout */}
            <div className={styles.formRow}>
              {/* Left Column - User Selection */}
              <div className={styles.formColumn}>
                <div className={styles.formGroup}>
                  <select
                    data-testid={RECIPIENT_SELECT_TEST_ID}
                    value={selectedUser}
                    onChange={e => handleUserSelect(e.target.value)}
                    className={styles.select}
                    disabled={isLoadingUsers}
                  >
                    <option value="">
                      {isLoadingUsers ? 'Loading users...' : 'Send zaps to'}
                    </option>
                    {!isLoadingUsers &&
                      users
                        .filter(user => {
                          // Check if displayName exists and is not a GUID (32 hex chars)
                          const isGuid = /^[a-f0-9]{32}$/i.test(
                            user.displayName || '',
                          );
                          const hasValidName = user.displayName && !isGuid;
                          const hasEmail =
                            user.email && user.email.includes('@');
                          return hasValidName || hasEmail;
                        })
                        .map(user => {
                          // Check if displayName looks like a GUID
                          const isGuid = /^[a-f0-9]{32}$/i.test(
                            user.displayName || '',
                          );
                          const displayText =
                            !user.displayName || isGuid
                              ? user.email
                              : user.displayName;
                          return (
                            <option key={user.id} value={user.id}>
                              {displayText || 'Unknown'}
                            </option>
                          );
                        })}
                  </select>
                </div>

                {/* User count info */}
                {!isLoadingUsers && users.length > 0 && (
                  <p className={styles.balanceText}>
                    {users.length} team member{users.length !== 1 ? 's' : ''}{' '}
                    available
                  </p>
                )}
              </div>

              {/* Right Column - Amount */}
              <div className={styles.formColumn}>
                <div className={styles.formGroup}>
                  <div className={styles.amountInputRow}>
                    <input
                      type="number"
                      value={amount}
                      onChange={e => setAmount(e.target.value)}
                      placeholder="Specify amount"
                      min="1"
                      className={styles.amountInput}
                    />
                    <span className={styles.currencyLabel}>{rewardsName}</span>
                  </div>
                </div>

                {/* Preset Amount Buttons */}
                <div className={styles.presetAmounts}>
                  {PRESET_AMOUNTS.map(preset => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => handlePresetAmount(preset)}
                      className={
                        amount === preset.toString()
                          ? styles.presetButtonActive
                          : styles.presetButton
                      }
                    >
                      {preset.toLocaleString()}
                    </button>
                  ))}
                </div>

                {/* Value Dropdown */}
                <div className={styles.formGroup}>
                  <select
                    value={selectedValue}
                    onChange={e => setSelectedValue(e.target.value)}
                    className={styles.valueSelect}
                  >
                    <option value="">Value</option>
                    <option value="teamwork">Teamwork</option>
                    <option value="innovation">Innovation</option>
                    <option value="excellence">Excellence</option>
                    <option value="integrity">Integrity</option>
                  </select>
                </div>
              </div>
            </div>

            {/* Description */}
            <div className={styles.formGroup}>
              <textarea
                value={memo}
                onChange={e => setMemo(e.target.value)}
                placeholder="Description"
                className={styles.textarea}
                rows={3}
              />
            </div>

            {/* Balance Info */}
            <p className={styles.balanceText}>
              Available balance:{' '}
              {currentUserWallets.balance === null
                ? 'unavailable'
                : currentUserWallets.balance.toLocaleString()}{' '}
              {rewardsName}
            </p>

            {/* Action Row */}
            <div className={styles.actionRow}>
              <div className={styles.leftActions}>
                <button onClick={handleClose} className={styles.cancelButton}>
                  Cancel
                </button>
              </div>

              <div className={styles.rightActions}>
                <label className={styles.checkboxLabel}>
                  <input
                    type="checkbox"
                    checked={sendAnonymously}
                    onChange={e => setSendAnonymously(e.target.checked)}
                    className={styles.checkbox}
                  />
                  Send anonymously
                </label>

                <button
                  onClick={handleSendZap}
                  className={
                    isSendDisabled
                      ? styles.sendButtonDisabled
                      : styles.sendButton
                  }
                  disabled={isSendDisabled}
                >
                  Send
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {isLoading && (
        <div className={styles.loaderOverlay}>
          <img src={loaderGif} alt="Loading..." className={styles.loaderIcon} />
          <p className={styles.loaderText}>Sending zap...</p>
        </div>
      )}

      {!isLoading && success && (
        <div className={styles.overlay} onClick={handleOverlayClick}>
          <div className={styles.successPopup}>
            <div className={styles.popupHeader}>
              <img
                src={checkmarkIcon}
                alt="Success"
                className={styles.statusIcon}
              />
              <div className={styles.popupText}>Zap sent successfully!</div>
            </div>
            {paymentHash && (
              <div className={styles.transactionId}>
                <span className={styles.transactionLabel}>Transaction ID:</span>
                <span className={styles.transactionHash}>
                  {paymentHash.substring(0, 16)}...
                </span>
              </div>
            )}
            <button className={styles.closeButton} onClick={handleClose}>
              Close
            </button>
          </div>
        </div>
      )}

      {!isLoading && error && (
        <div className={styles.overlay} onClick={handleOverlayClick}>
          <div className={styles.errorPopup}>
            <div className={styles.popupHeader}>
              <img
                src={dismissIcon}
                alt="Error"
                className={styles.statusIcon}
              />
              <div className={styles.popupText}>Failed to send zap</div>
            </div>
            <div className={styles.errorMessage}>{error}</div>
            <button
              className={styles.closeButton}
              onClick={
                isDoNotRetryError(error)
                  ? handleClose
                  : () => {
                      setError(null);
                      // For a stale balance, clearing the message is not
                      // enough — the next Send would fail identically on the
                      // same null. Every other error keeps its composed zap,
                      // because reloading would discard it.
                      if (error === BALANCE_UNAVAILABLE_ERROR) {
                        void loadUsers();
                      }
                    }
              }
            >
              {isDoNotRetryError(error) ? 'Close' : 'Try Again'}
            </button>
          </div>
        </div>
      )}
    </div>
  );
};

export default SendZapsPopup;
