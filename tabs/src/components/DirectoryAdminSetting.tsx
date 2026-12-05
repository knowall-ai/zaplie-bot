import React, {
  FunctionComponent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useMsal } from '@azure/msal-react';
import styles from './setting.module.css';
import {
  accountKey,
  isZaplieAdmin,
  signedInAccount,
} from '../services/adminRole';
import AddPeopleDialog, { ACCOUNT_CHANGED } from './AddPeopleDialog';
import Modal from './Modal';
import {
  DirectoryAdminView,
  DirectoryPerson,
  listDirectoryPeople,
  markPeopleListComplete,
  removePerson,
} from '../services/directory';

const NotSetUp = () => <span className={styles.pill}>Not set up</span>;

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

// One person out: Zaplie forgets them, nobody else is touched.
const RemovePersonDialog: FunctionComponent<{
  person: DirectoryPerson;
  accountChanged: () => boolean;
  onClose: () => void;
  onRemoved: () => void;
}> = ({ person, accountChanged, onClose, onRemoved }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    if (accountChanged()) {
      setError(ACCOUNT_CHANGED);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await removePerson(person.oid);
      onRemoved();
    } catch (caught) {
      setError(errorText(caught, 'The person could not be removed.'));
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Remove ${person.displayName} from Zaplie?`}
      onClose={onClose}
      dismissable={!busy}
      footer={
        <>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => void confirm()}
            disabled={busy}
          >
            Remove from Zaplie
          </button>
        </>
      }
    >
      <p className={styles.helperText}>
        Their allowance stops: the next allowance sync deletes their schedule.
        Zaplie forgets their wallet connection and refuses them in Teams and in
        the portal until an admin adds them again. Their Allowance wallet and
        its balance stays in LNbits: delete its NWC connection and move the
        balance there. Nobody else is affected.
      </p>
      {error ? (
        <p className={styles.errorText} role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  );
};

// The admin's statement that the list is everyone: from then on the sync
// reads every schedule for someone not in it as a leaver's.
const MarkCompleteDialog: FunctionComponent<{
  accountChanged: () => boolean;
  onClose: () => void;
  onMarked: () => void;
}> = ({ accountChanged, onClose, onMarked }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    if (accountChanged()) {
      setError(ACCOUNT_CHANGED);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await markPeopleListComplete();
      onMarked();
    } catch (caught) {
      setError(errorText(caught, 'The list could not be marked complete.'));
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Mark the people list complete?"
      onClose={onClose}
      dismissable={!busy}
      footer={
        <>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={onClose}
            disabled={busy}
          >
            Cancel
          </button>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={() => void confirm()}
            disabled={busy}
          >
            Mark complete
          </button>
        </>
      }
    >
      <p className={styles.helperText}>
        Do this once everyone who should get an allowance is in this list. From
        then on, every allowance schedule for someone who is not in this list is
        treated as a leaver&apos;s and deleted at the next allowance sync (the
        sync still stops before deleting a large batch).
      </p>
      {error ? (
        <p className={styles.errorText} role="alert">
          {error}
        </p>
      ) : null}
    </Modal>
  );
};

// Zaplie.Admin only (the backend enforces it regardless). Lists who has an
// Allowance wallet and where they receive, opens Add people, removes one
// person, and marks the list complete.
const DirectoryAdminList: FunctionComponent = () => {
  const { instance, accounts } = useMsal();
  // The account the API calls are made with (services/adminRole.ts).
  const isAdmin = isZaplieAdmin(signedInAccount(instance, accounts));
  const activeKey = () => accountKey(signedInAccount(instance, accounts));
  // The account the list on screen was loaded with. A refresh goes out with
  // the account active when it starts, so the key is recorded with its
  // result, not only at mount.
  const loadedFor = useRef(activeKey());
  // The active account can change in another tab with no render here; every
  // write checks it at the moment of the click, since the request would go
  // out with that account's token.
  const accountChanged = () => activeKey() !== loadedFor.current;
  const [view, setView] = useState<DirectoryAdminView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [removing, setRemoving] = useState<DirectoryPerson | null>(null);
  const [marking, setMarking] = useState(false);
  // Only the latest refresh writes its result: an older one that returns
  // last would put a removed person back on screen.
  const latestLoad = useRef(0);

  const load = useCallback(async (forAccount: string) => {
    const call = ++latestLoad.current;
    setLoadError(null);
    try {
      const next = await listDirectoryPeople();
      if (call === latestLoad.current) {
        loadedFor.current = forAccount;
        setView(next);
      }
    } catch (error) {
      if (call === latestLoad.current) {
        setLoadError(errorText(error, 'The directory is unavailable.'));
      }
    }
  }, []);

  useEffect(() => {
    if (isAdmin) void load(loadedFor.current);
  }, [isAdmin, load]);

  if (!isAdmin) return null;

  const pending = (view?.people || []).filter(
    person => !person.allowanceWalletId,
  );

  return (
    <section className={styles.section} aria-labelledby="directory-heading">
      <div className={styles.sectionHeader}>
        <h2 id="directory-heading" className={styles.heading}>
          People and Allowance wallets
        </h2>
        <p className={styles.intro}>
          Each person zaps from an Allowance wallet that Zaplie reaches only
          through a Nostr Wallet Connect connection with a budget. Zaps go only
          to other people listed here, at the Lightning address they registered.
        </p>
      </div>
      <div className={styles.card}>
        {loadError ? (
          <p className={styles.errorText} role="alert">
            {loadError}
          </p>
        ) : null}
        {view ? (
          <>
            <div className={styles.cardToolbar}>
              <p className={styles.helperText}>
                {view.people.length === 1
                  ? '1 person'
                  : `${view.people.length} people`}
                {pending.length > 0
                  ? ` · ${pending.length} waiting for an Allowance wallet`
                  : ''}
                {view.complete ? ' · The people list is complete' : ''}
              </p>
              {view.complete ? null : (
                <button
                  type="button"
                  className={styles.secondaryButton}
                  onClick={() => setMarking(true)}
                >
                  Mark the people list complete
                </button>
              )}
              <button
                type="button"
                className={styles.primaryButton}
                onClick={() => setDialogOpen(true)}
              >
                Add people
              </button>
            </div>
            <div className={styles.tableWrap}>
              <table
                className={styles.table}
                aria-label="People in the Zaplie directory"
              >
                <thead>
                  <tr>
                    <th scope="col">Person</th>
                    <th scope="col">Allowance wallet</th>
                    <th scope="col">Receives at</th>
                    <th scope="col">
                      <span className={styles.visuallyHidden}>Actions</span>
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {view.people.map(person => (
                    <tr
                      key={person.oid}
                      data-testid={`person-row-${person.oid}`}
                    >
                      <td
                        className={styles.primaryCell}
                        title={person.oid}
                        data-testid="person-name"
                      >
                        {person.displayName}
                        {person.email ? (
                          <span className={styles.secondaryLine}>
                            {person.email}
                          </span>
                        ) : null}
                      </td>
                      <td data-testid="person-allowance">
                        {person.allowanceWalletId ? (
                          person.allowanceLightningAddress || (
                            <span className={styles.pillOk}>Linked</span>
                          )
                        ) : (
                          <NotSetUp />
                        )}
                      </td>
                      <td data-testid="person-receive">
                        {person.receive.lightningAddress || <NotSetUp />}
                      </td>
                      <td>
                        <button
                          type="button"
                          className={styles.secondaryButton}
                          data-testid="remove-person"
                          aria-label={`Remove ${person.displayName}`}
                          onClick={() => setRemoving(person)}
                        >
                          Remove
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        ) : loadError ? null : (
          <span className={styles.inputSkeleton} aria-busy="true" />
        )}
      </div>
      {dialogOpen && view ? (
        <AddPeopleDialog
          pending={pending}
          provisioners={view.provisioners}
          accountChanged={accountChanged}
          onClose={() => {
            setDialogOpen(false);
            void load(activeKey());
          }}
        />
      ) : null}
      {removing ? (
        <RemovePersonDialog
          person={removing}
          accountChanged={accountChanged}
          onClose={() => setRemoving(null)}
          onRemoved={() => {
            setRemoving(null);
            void load(activeKey());
          }}
        />
      ) : null}
      {marking ? (
        <MarkCompleteDialog
          accountChanged={accountChanged}
          onClose={() => setMarking(false)}
          onMarked={() => {
            setMarking(false);
            void load(activeKey());
          }}
        />
      ) : null}
    </section>
  );
};

// Keyed by account and organisation: another account starts the list and
// its dialogs again, so one organisation's people are never changed with
// another's token.
const DirectoryAdminSetting: FunctionComponent = () => {
  const { instance, accounts } = useMsal();
  return (
    <DirectoryAdminList key={accountKey(signedInAccount(instance, accounts))} />
  );
};

export default DirectoryAdminSetting;
