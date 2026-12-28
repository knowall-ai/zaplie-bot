import React, {
  FunctionComponent,
  useState,
  useEffect,
  useContext,
} from 'react';
import styles from './setting.module.css';
import {
  MAX_REWARD_NAME_LENGTH,
  RewardNameError,
  rewardNameLength,
  updateRewardName,
} from '../apiService';
import { toast } from 'react-toastify';
import 'react-toastify/dist/ReactToastify.css';
import { RewardNameContext } from './RewardNameContext';
import { useMsal } from '@azure/msal-react';
import {
  acquireIdToken,
  isZaplieAdmin,
  signedInAccount,
} from '../services/adminRole';

// The reward-name input's test id, shared with the tests.
export const REWARD_NAME_INPUT_TEST_ID = 'reward-name-input';

const RewardsNameSetting: FunctionComponent = () => {
  const [isEditing, setIsEditing] = useState(false);
  const [currency, setCurrency] = useState('');
  // "Has the admin typed into the field", not "is the field open". A failed
  // save leaves isEditing true with no way to cancel, so keying the sync on
  // isEditing alone would strand the field on a value the context moved past.
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [justSaved, setJustSaved] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveErrorIsInvalidName, setSaveErrorIsInvalidName] = useState(false);
  const {
    rewardName,
    setRewardName,
    isLoading = false,
    error: loadError = null,
    retry,
  } = useContext(RewardNameContext);
  const { instance, accounts } = useMsal();
  const account = signedInAccount(instance, accounts);
  const isAdmin = isZaplieAdmin(account);

  // Only mirror the shared value into the field while it is untouched: a
  // provider retry resolving mid-edit would otherwise wipe the admin's typing.
  useEffect(() => {
    if (rewardName !== null && !touched) {
      setCurrency(rewardName);
    }
  }, [rewardName, touched]);

  const handleEditClick = () => {
    setJustSaved(false);
    setSaveError(null);
    setIsEditing(true);
  };

  const handleSaveClick = async () => {
    const normalizedRewardName = currency.trim();
    if (!normalizedRewardName) {
      setSaveError('Enter a reward name before saving.');
      setSaveErrorIsInvalidName(true);
      return;
    }

    setSaving(true);
    setSaveError(null);
    setJustSaved(false);
    try {
      if (!account) {
        throw new Error('You need to be signed in to change the reward name.');
      }
      const data = await updateRewardName(
        await acquireIdToken(instance, account),
        // The raw value: updateRewardName refuses a control character before
        // trimming, and trim() here would quietly drop one at either end.
        currency,
      );
      setCurrency(data.rewardName);
      setRewardName(data.rewardName);
      setTouched(false);
      setIsEditing(false);
      setJustSaved(true);
      toast.success('Reward name has been updated successfully!');
    } catch (error) {
      // A refused name says what to change; anything else is worth a retry.
      const refused = error instanceof RewardNameError;
      setSaveError(
        refused
          ? error.message
          : "We couldn't save the reward name. Try again.",
      );
      // Only a refused name marks the field invalid, not a failed request.
      setSaveErrorIsInvalidName(refused);
      toast.error('Error updating reward name.');
    } finally {
      setSaving(false);
    }
  };

  // The input has no maxLength: the DOM counts UTF-16 units and would cut an
  // emoji name off early, so the count (in code points, as the backend counts)
  // is what tells the admin they have gone over, and it keeps counting past
  // zero to do that.
  const remaining = MAX_REWARD_NAME_LENGTH - rewardNameLength(currency.trim());

  return (
    <section className={styles.section} aria-labelledby="rewards-heading">
      <div className={styles.sectionHeader}>
        <h2 id="rewards-heading" className={styles.heading}>
          Rewards
        </h2>
        <p className={styles.intro}>
          Choose what reward points are called across Zaplie.
        </p>
      </div>

      <div className={styles.card} aria-busy={isLoading || saving}>
        <label className={styles.fieldLabel} htmlFor="reward-name-input">
          Reward name
        </label>

        {isLoading && rewardName === null ? (
          <>
            <span className={styles.inputSkeleton} aria-hidden="true" />
            <span className={styles.visuallyHidden} role="status">
              Loading reward name…
            </span>
          </>
        ) : rewardName !== null ? (
          <>
            <div className={styles.inputRow}>
              <input
                id="reward-name-input"
                data-testid={REWARD_NAME_INPUT_TEST_ID}
                type="text"
                value={currency}
                onChange={event => {
                  setCurrency(event.target.value);
                  setTouched(true);
                  setSaveError(null);
                  setJustSaved(false);
                }}
                disabled={!isEditing || saving}
                className={`${styles.textBox} ${isEditing ? styles.editing : ''}`}
                title="Reward name"
                placeholder="Enter reward name"
                aria-invalid={
                  saveError && saveErrorIsInvalidName ? 'true' : undefined
                }
                aria-describedby={isEditing ? 'reward-name-count' : undefined}
              />
              {isAdmin &&
                (saving ? (
                  <button
                    type="button"
                    disabled
                    aria-busy="true"
                    className={styles.primaryButton}
                  >
                    Saving…
                  </button>
                ) : !isEditing ? (
                  <button
                    type="button"
                    onClick={handleEditClick}
                    className={styles.secondaryButton}
                  >
                    Edit
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handleSaveClick}
                    className={styles.primaryButton}
                    disabled={saving}
                  >
                    Save
                  </button>
                ))}
            </div>
            {isEditing ? (
              <p id="reward-name-count" className={styles.helperText}>
                {remaining >= 0
                  ? `${remaining} characters left`
                  : `${-remaining} character${remaining === -1 ? '' : 's'} over the limit`}
              </p>
            ) : null}
          </>
        ) : null}

        {loadError ? (
          <>
            <p className={styles.errorText} role="alert">
              We couldn't load the current reward name.
            </p>
            {retry ? (
              <button
                type="button"
                onClick={retry}
                className={styles.secondaryButton}
                disabled={isLoading}
              >
                Try again
              </button>
            ) : null}
          </>
        ) : null}

        {saveError ? (
          <p className={styles.errorText} role="alert">
            {saveError}
          </p>
        ) : null}

        {justSaved && !isEditing && !saving ? (
          <p className={styles.successText} role="status">
            Reward name saved.
          </p>
        ) : null}

        {!isAdmin && !isLoading && rewardName !== null ? (
          <p className={styles.helperText}>
            Only Zaplie admins can change the reward name.
          </p>
        ) : null}
      </div>
    </section>
  );
};

export default RewardsNameSetting;
