import React, {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useMsal } from '@azure/msal-react';
import styles from './BountiesComponent.module.css';
import settingStyles from './setting.module.css';
import { RewardNameContext } from './RewardNameContext';
import { isZaplieAdmin, signedInAccount } from '../services/adminRole';
import {
  Bounty,
  MAX_BOUNTY_DESCRIPTION_LENGTH,
  MAX_BOUNTY_TITLE_LENGTH,
  awardBounty,
  cancelBounty,
  createBounty,
  listBounties,
} from '../services/bounties';
import { DirectoryPerson, listDirectoryPeople } from '../services/directory';

const DAY_MS = 24 * 60 * 60 * 1000;

const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error && error.message ? error.message : fallback;

const formatDate = (value: string | null): string => {
  if (!value) return '';
  const date = new Date(value.length === 10 ? `${value}T00:00:00Z` : value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString(undefined, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        timeZone: value.length === 10 ? 'UTC' : undefined,
      });
};

// The deadline is a calendar day; the bounty stays open after it until an
// admin awards or cancels it.
const deadlineLabel = (deadline: string | null, nowMs: number): string => {
  if (!deadline) return 'No time restriction';
  const end = Date.parse(`${deadline}T23:59:59Z`);
  if (Number.isNaN(end)) return `Due ${deadline}`;
  const days = Math.ceil((end - nowMs) / DAY_MS);
  if (days < 1) return `Deadline passed (${formatDate(deadline)})`;
  if (days === 1) return 'Last day';
  return `${days} days remaining`;
};

const today = (): string => new Date().toISOString().slice(0, 10);

interface NewBountyFormProps {
  maxPrizeSats: number | null;
  unit: string;
  // Held by the page, which keeps the form open while a bounty is being saved.
  saving: boolean;
  onSavingChange: (saving: boolean) => void;
  onCreated: (bounty: Bounty) => void;
}

const NewBountyForm: React.FC<NewBountyFormProps> = ({
  maxPrizeSats,
  unit,
  saving,
  onSavingChange,
  onCreated,
}) => {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [prize, setPrize] = useState('');
  const [deadline, setDeadline] = useState('');
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const prizeSats = /^\d+$/.test(prize.trim())
      ? Number.parseInt(prize.trim(), 10)
      : NaN;
    if (!title.trim()) {
      setError('Give the bounty a title.');
      return;
    }
    if (!Number.isSafeInteger(prizeSats) || prizeSats <= 0) {
      setError(`The prize must be a whole number of ${unit} above 0.`);
      return;
    }
    if (maxPrizeSats !== null && prizeSats > maxPrizeSats) {
      setError(
        `The prize cannot be more than ${maxPrizeSats.toLocaleString()} ${unit}.`,
      );
      return;
    }
    onSavingChange(true);
    setError(null);
    try {
      const { bounty } = await createBounty(
        {
          title: title.trim(),
          description: description.trim(),
          prizeSats,
          deadline: deadline || null,
        },
        maxPrizeSats,
      );
      setTitle('');
      setDescription('');
      setPrize('');
      setDeadline('');
      onCreated(bounty);
    } catch (createError) {
      setError(errorMessage(createError, 'The bounty could not be created.'));
    } finally {
      onSavingChange(false);
    }
  };

  return (
    <form
      className={settingStyles.card}
      onSubmit={submit}
      aria-label="New bounty"
    >
      <label className={settingStyles.fieldLabel} htmlFor="bounty-title">
        Title
      </label>
      <input
        id="bounty-title"
        className={settingStyles.textBox}
        value={title}
        maxLength={MAX_BOUNTY_TITLE_LENGTH}
        onChange={event => {
          setTitle(event.target.value);
          setError(null);
        }}
        disabled={saving}
      />
      <label className={settingStyles.fieldLabel} htmlFor="bounty-description">
        Description
      </label>
      <textarea
        id="bounty-description"
        className={settingStyles.textArea}
        rows={3}
        value={description}
        maxLength={MAX_BOUNTY_DESCRIPTION_LENGTH}
        onChange={event => {
          setDescription(event.target.value);
          setError(null);
        }}
        disabled={saving}
      />
      <div className={styles.formRow}>
        <div>
          <label className={settingStyles.fieldLabel} htmlFor="bounty-prize">
            Prize ({unit})
          </label>
          <input
            id="bounty-prize"
            className={settingStyles.textBox}
            inputMode="numeric"
            value={prize}
            onChange={event => {
              setPrize(event.target.value);
              setError(null);
            }}
            disabled={saving}
          />
        </div>
        <div>
          <label className={settingStyles.fieldLabel} htmlFor="bounty-deadline">
            Deadline (optional)
          </label>
          <input
            id="bounty-deadline"
            type="date"
            className={settingStyles.textBox}
            min={today()}
            value={deadline}
            onChange={event => {
              setDeadline(event.target.value);
              setError(null);
            }}
            disabled={saving}
          />
        </div>
      </div>
      {maxPrizeSats !== null ? (
        <p className={settingStyles.helperText}>
          Paid from the Treasury when you award it. Up to{' '}
          {maxPrizeSats.toLocaleString()} {unit}.
        </p>
      ) : null}
      {error ? (
        <p className={settingStyles.errorText} role="alert">
          {error}
        </p>
      ) : null}
      <div className={styles.actions}>
        <button
          type="submit"
          className={settingStyles.primaryButton}
          disabled={saving}
        >
          {saving ? 'Creating…' : 'Create bounty'}
        </button>
      </div>
    </form>
  );
};

interface BountyCardProps {
  bounty: Bounty;
  unit: string;
  isAdmin: boolean;
  people: DirectoryPerson[] | null;
  peopleFailed: boolean;
  onChanged: (bounty: Bounty) => void;
  onReload: () => void;
}

// The bounty's state from a failed request's body, when the backend sent one.
const bountyFromError = (error: unknown): Bounty | null => {
  const details = (error as { details?: { bounty?: unknown } } | null)?.details;
  const bounty = details?.bounty as Bounty | undefined;
  return bounty && typeof bounty.id === 'string' ? bounty : null;
};

const BountyCard: React.FC<BountyCardProps> = ({
  bounty,
  unit,
  isAdmin,
  people,
  peopleFailed,
  onChanged,
  onReload,
}) => {
  const [winnerOid, setWinnerOid] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const winner = people?.find(person => person.oid === winnerOid);

  const award = async () => {
    if (!winner) {
      setError('Pick who won.');
      return;
    }
    if (
      !window.confirm(
        `Pay ${bounty.prizeSats.toLocaleString()} ${unit} from the Treasury to ${winner.displayName}? This cannot be undone.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { bounty: updated } = await awardBounty(bounty.id, winner.oid);
      onChanged(updated);
    } catch (awardError) {
      setError(errorMessage(awardError, 'The prize could not be paid.'));
      // The server may have moved on (paying, paid, or reopened after a
      // refusal): show its state, or fetch it. Never pay again from here.
      const latest = bountyFromError(awardError);
      if (latest) {
        onChanged(latest);
      } else {
        onReload();
      }
    } finally {
      setBusy(false);
    }
  };

  // A pending award is resumed by repeating it for the winner on file, sent
  // as check-only: the backend refuses (409, nothing paid) unless the bounty
  // is still awarding for that winner, and otherwise only replays that
  // payment's stored result, so there is nothing to confirm. A bounty locked with no known winner
  // gets no check: it waits for an operator (docs/DEPLOYMENT.adoc).
  const pendingWinnerOid =
    bounty.status === 'awarding' ? bounty.award?.winnerOid || null : null;
  const checkPayment = async () => {
    if (!pendingWinnerOid) return;
    setBusy(true);
    setError(null);
    try {
      const { bounty: updated } = await awardBounty(
        bounty.id,
        pendingWinnerOid,
        { checkOnly: true },
      );
      onChanged(updated);
    } catch (checkError) {
      setError(errorMessage(checkError, 'The payment could not be checked.'));
      const latest = bountyFromError(checkError);
      if (latest) {
        onChanged(latest);
      } else {
        onReload();
      }
    } finally {
      setBusy(false);
    }
  };

  const cancel = async () => {
    if (!window.confirm(`Cancel "${bounty.title}"? Nothing is paid.`)) return;
    setBusy(true);
    setError(null);
    try {
      const { bounty: updated } = await cancelBounty(bounty.id);
      onChanged(updated);
    } catch (cancelError) {
      setError(errorMessage(cancelError, 'The bounty could not be cancelled.'));
      // The cancel may have gone through and only its answer been lost.
      const latest = bountyFromError(cancelError);
      if (latest) {
        onChanged(latest);
      } else {
        onReload();
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <article
      className={styles.card}
      aria-labelledby={`bounty-${bounty.id}`}
      data-testid={`bounty-card-${bounty.id}`}
    >
      <h2 id={`bounty-${bounty.id}`} className={styles.cardTitle}>
        {bounty.title}
      </h2>
      {bounty.description ? (
        <p className={styles.cardDescription}>{bounty.description}</p>
      ) : null}
      <ul className={styles.facts}>
        <li>
          <span aria-hidden="true">◷</span>{' '}
          {deadlineLabel(bounty.deadline, Date.now())}
        </li>
        {bounty.status === 'awarding' ? (
          <li>
            <span
              className={`${settingStyles.pill} ${settingStyles.pillWarning}`}
            >
              Payment pending
            </span>
            {bounty.award ? ` to ${bounty.award.winnerName}` : ''}
          </li>
        ) : null}
      </ul>
      <p className={styles.prize}>
        <strong>{bounty.prizeSats.toLocaleString()}</strong>{' '}
        <span className={styles.unit}>{unit}</span>
      </p>
      {bounty.note && isAdmin ? (
        <p className={settingStyles.helperText}>{bounty.note}</p>
      ) : null}
      {isAdmin && bounty.status === 'open' ? (
        <div className={styles.adminControls}>
          <label
            className={settingStyles.visuallyHidden}
            htmlFor={`winner-${bounty.id}`}
          >
            Winner of {bounty.title}
          </label>
          <select
            id={`winner-${bounty.id}`}
            className={settingStyles.select}
            value={winnerOid}
            onChange={event => setWinnerOid(event.target.value)}
            disabled={busy || people === null}
          >
            <option value="">
              {people !== null
                ? 'Choose the winner'
                : peopleFailed
                  ? 'People could not be loaded'
                  : 'Loading people…'}
            </option>
            {(people || []).map(person => (
              <option
                key={person.oid}
                value={person.oid}
                disabled={!person.receive.lightningAddress}
              >
                {person.displayName}
                {person.receive.lightningAddress
                  ? ''
                  : ' (no receive address yet)'}
              </option>
            ))}
          </select>
          <div className={styles.actions}>
            <button
              type="button"
              className={settingStyles.secondaryButton}
              onClick={() => void cancel()}
              disabled={busy}
            >
              Cancel bounty
            </button>
            <button
              type="button"
              className={settingStyles.primaryButton}
              onClick={() => void award()}
              disabled={busy || !winner}
            >
              {busy ? 'Paying…' : 'Award'}
            </button>
          </div>
        </div>
      ) : null}
      {isAdmin && pendingWinnerOid ? (
        <div className={styles.actions}>
          <button
            type="button"
            className={settingStyles.secondaryButton}
            onClick={() => void checkPayment()}
            disabled={busy}
          >
            {busy ? 'Checking…' : 'Check payment'}
          </button>
        </div>
      ) : null}
      {error ? (
        <p className={settingStyles.errorText} role="alert">
          {error}
        </p>
      ) : null}
    </article>
  );
};

const BountiesComponent: React.FC = () => {
  const { instance, accounts } = useMsal();
  const isAdmin = isZaplieAdmin(signedInAccount(instance, accounts));
  const { rewardNameLabel } = useContext(RewardNameContext);
  const unit = rewardNameLabel;

  const [bounties, setBounties] = useState<Bounty[] | null>(null);
  const [maxPrizeSats, setMaxPrizeSats] = useState<number | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [people, setPeople] = useState<DirectoryPerson[] | null>(null);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [creating, setCreating] = useState(false);
  // Only the newest list request may apply its answer, and changes made on
  // this page while it was in flight (a bounty created, awarded or
  // cancelled) win over it: its answer may predate them.
  const loadSeq = useRef(0);
  const changedDuringLoad = useRef(new Map<string, Bounty>());
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    changedDuringLoad.current = new Map();
    setLoadError(null);
    try {
      const list = await listBounties();
      if (!mounted.current || seq !== loadSeq.current) return;
      const changed = changedDuringLoad.current;
      const merged = list.bounties.map(
        bounty => changed.get(bounty.id) ?? bounty,
      );
      const created = Array.from(changed.values()).filter(
        bounty => !list.bounties.some(listed => listed.id === bounty.id),
      );
      setBounties([...created, ...merged]);
      setMaxPrizeSats(list.maxPrizeSats);
    } catch (error) {
      if (!mounted.current || seq !== loadSeq.current) return;
      setLoadError(errorMessage(error, 'Bounties could not be loaded.'));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // Only an admin picks winners, so only an admin loads the directory. A
  // failure is said, with a retry: it is not an empty directory.
  const loadPeople = useCallback(async () => {
    setPeople(null);
    setPeopleError(null);
    try {
      const view = await listDirectoryPeople();
      if (!mounted.current) return;
      setPeople(
        [...view.people].sort((a, b) =>
          a.displayName.localeCompare(b.displayName),
        ),
      );
    } catch (error) {
      if (!mounted.current) return;
      setPeopleError(
        errorMessage(error, 'The people directory could not be loaded.'),
      );
    }
  }, []);

  useEffect(() => {
    if (isAdmin) void loadPeople();
  }, [isAdmin, loadPeople]);

  const replace = (updated: Bounty) => {
    changedDuringLoad.current.set(updated.id, updated);
    setBounties(current =>
      current
        ? current.some(bounty => bounty.id === updated.id)
          ? current.map(bounty => (bounty.id === updated.id ? updated : bounty))
          : [updated, ...current]
        : [updated],
    );
  };

  const open = (bounties || []).filter(
    bounty => bounty.status === 'open' || bounty.status === 'awarding',
  );
  const history = (bounties || []).filter(
    bounty => bounty.status === 'awarded' || bounty.status === 'cancelled',
  );

  return (
    <div className={styles.page}>
      <section className={styles.panel} aria-labelledby="bounties-heading">
        <div className={styles.header}>
          <h1 id="bounties-heading" className={styles.title}>
            Bounties
          </h1>
          {isAdmin ? (
            <button
              type="button"
              className={settingStyles.secondaryButton}
              onClick={() => setShowForm(value => !value)}
              aria-expanded={showForm}
              disabled={creating}
            >
              {showForm ? 'Close' : 'New bounty'}
            </button>
          ) : null}
        </div>
        {isAdmin && showForm ? (
          <NewBountyForm
            maxPrizeSats={maxPrizeSats}
            unit={unit}
            saving={creating}
            onSavingChange={setCreating}
            onCreated={bounty => {
              replace(bounty);
              setShowForm(false);
            }}
          />
        ) : null}
        {loadError ? (
          <div>
            <p className={settingStyles.errorText} role="alert">
              {loadError}
            </p>
            <button
              type="button"
              className={settingStyles.secondaryButton}
              onClick={() => void load()}
            >
              Try again
            </button>
          </div>
        ) : bounties === null ? (
          <p className={settingStyles.helperText} role="status">
            Loading bounties…
          </p>
        ) : open.length === 0 ? (
          <p className={settingStyles.helperText}>
            No open bounties right now.
          </p>
        ) : (
          <div className={styles.grid}>
            {open.map(bounty => (
              <BountyCard
                key={bounty.id}
                bounty={bounty}
                unit={unit}
                isAdmin={isAdmin}
                people={people}
                peopleFailed={peopleError !== null}
                onChanged={replace}
                onReload={() => void load()}
              />
            ))}
          </div>
        )}
        {isAdmin && peopleError ? (
          <div>
            <p className={settingStyles.errorText} role="alert">
              Winners cannot be picked: {peopleError}
            </p>
            <button
              type="button"
              className={settingStyles.secondaryButton}
              onClick={() => void loadPeople()}
            >
              Reload people
            </button>
          </div>
        ) : null}
      </section>

      <section
        className={styles.panel}
        aria-labelledby="bounty-history-heading"
      >
        <h1 id="bounty-history-heading" className={styles.title}>
          History
        </h1>
        {history.length === 0 ? (
          <p className={settingStyles.helperText}>
            No bounty has been awarded yet.
          </p>
        ) : (
          <div className={settingStyles.tableWrap}>
            <table className={settingStyles.table}>
              <thead>
                <tr>
                  <th scope="col">Bounty</th>
                  <th scope="col">Status</th>
                  <th scope="col">Winner</th>
                  <th scope="col">Date</th>
                  <th scope="col">Amount</th>
                </tr>
              </thead>
              <tbody>
                {history.map(bounty => (
                  <tr key={bounty.id}>
                    <td className={settingStyles.primaryCell}>
                      {bounty.title}
                    </td>
                    <td>
                      <span
                        className={`${settingStyles.pill} ${
                          bounty.status === 'awarded'
                            ? settingStyles.pillOk
                            : settingStyles.pillDanger
                        }`}
                      >
                        {bounty.status === 'awarded' ? 'Awarded' : 'Cancelled'}
                      </span>
                    </td>
                    <td>{bounty.award?.winnerName || '—'}</td>
                    <td>
                      {formatDate(
                        bounty.status === 'awarded'
                          ? bounty.award?.awardedAt || null
                          : bounty.cancelledAt,
                      )}
                    </td>
                    <td>
                      {bounty.status === 'awarded'
                        ? `${bounty.prizeSats.toLocaleString()} ${unit}`
                        : '—'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
};

export default BountiesComponent;
