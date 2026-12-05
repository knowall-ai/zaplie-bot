import React, {
  FunctionComponent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { useMsal } from '@azure/msal-react';
import styles from './components/setting.module.css';
import settingsStyles from './components/Settings.module.css';
import {
  accountKey,
  isSetupAdmin,
  signedInAccount,
} from './services/adminRole';
import { parseBudget } from './components/AddPeopleDialog';
import {
  enterpriseAppUsersLink,
  getOrganizationName,
  getTenantMe,
  saveTenantSetup,
  TenantMe,
} from './services/tenant';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// "Set up your organisation": for the IT admin who granted consent (Global,
// Privileged Role, Cloud Application or Application Administrator, from the
// token's wids) and for Zaplie admins. Everything here applies to the
// signed-in admin's own organisation only; the backend enforces it.
const TenantSetupForm: FunctionComponent = () => {
  const { instance, accounts } = useMsal();
  // The account the API calls are made with (services/adminRole.ts).
  const allowed = isSetupAdmin(signedInAccount(instance, accounts));
  // Read at the moment of the call: the active account can change in another
  // tab with no render here, and every request goes out with its token.
  const activeKey = useRef<() => string>(() => '');
  activeKey.current = () => accountKey(signedInAccount(instance, accounts));
  // The account the settings on screen were loaded with. Each (re)load goes
  // out with the account active when it starts, so the key is recorded with
  // its result, not only at mount: "Try again" can run under another account.
  const loadedFor = useRef(activeKey.current());
  const [tenant, setTenant] = useState<TenantMe | null>(null);
  const [orgName, setOrgName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [groupId, setGroupId] = useState('');
  const [guests, setGuests] = useState('');
  const [budget, setBudget] = useState('25000');
  const [period, setPeriod] = useState('weekly');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const load = useCallback(async () => {
    const forAccount = activeKey.current();
    try {
      const me = await getTenantMe();
      // The account changed while loading: these may be another
      // organisation's settings, and are not shown or saved.
      if (activeKey.current() !== forAccount) {
        setError(
          'The signed-in account changed. Reload the page before saving.',
        );
        return;
      }
      loadedFor.current = forAccount;
      setTenant(me);
      setGroupId(me.settings.adminsGroupId || '');
      setGuests(me.settings.guestAllowlist.join('\n'));
      setBudget(String(me.settings.provisioner.defaultBudgetSats));
      setPeriod(me.settings.provisioner.defaultPeriod);
    } catch (caught) {
      setError(
        caught instanceof Error
          ? caught.message
          : 'Your organisation could not be loaded.',
      );
    }
  }, []);

  useEffect(() => {
    if (!allowed) return;
    void load();
    let live = true;
    void getOrganizationName().then(name => {
      if (live) setOrgName(name);
    });
    return () => {
      live = false;
    };
  }, [allowed, load]);

  if (!allowed) {
    return (
      <div className={settingsStyles.page}>
        <p className={styles.errorText} role="alert">
          Only your organisation&apos;s administrators can set up Zaplie.
        </p>
      </div>
    );
  }

  const budgetValue = parseBudget(budget.trim());
  // "Saved." describes the form on screen: any edit takes it away.
  const edit = (set: (value: string) => void) => (value: string) => {
    setSaved(false);
    set(value);
  };

  const save = async () => {
    // Nothing is saved before the settings have loaded: the empty form
    // would replace the group, the guest allow-list and the defaults.
    if (!tenant || budgetValue === null) return;
    // The active account can change in another tab with no render here; the
    // request below would go out with that account's token.
    if (activeKey.current() !== loadedFor.current) {
      setError('The signed-in account changed. Reload the page before saving.');
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const result = await saveTenantSetup({
        adminsGroupId: groupId.trim() || null,
        guestAllowlist: guests
          .split(/[\n,]/)
          .map(entry => entry.trim())
          .filter(Boolean),
        provisioner: {
          defaultBudgetSats: budgetValue,
          defaultPeriod: period,
        },
      });
      setTenant(previous =>
        previous ? { ...previous, settings: result.settings } : previous,
      );
      setSaved(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Saving failed.');
    } finally {
      setSaving(false);
    }
  };

  const usersLink = enterpriseAppUsersLink(tenant?.clientId || null);
  const trimmedGroup = groupId.trim();
  const groupInvalid = trimmedGroup !== '' && !GUID.test(trimmedGroup);
  const budgetInvalid = budgetValue === null;

  return (
    <div className={settingsStyles.page}>
      <header className={settingsStyles.pageHeader}>
        <h1 className={settingsStyles.pageTitle}>Set up your organisation</h1>
      </header>
      {tenant ? (
        <p className={styles.intro} data-testid="setup-tenant">
          {orgName ? (
            <>
              <strong className={styles.primaryCell}>{orgName}</strong>
              <span className={styles.secondaryLine}>Tenant {tenant.tid}</span>
            </>
          ) : (
            <>Organisation (tenant) {tenant.tid}</>
          )}
        </p>
      ) : null}

      <section className={styles.section} aria-labelledby="setup-admins">
        <div className={styles.sectionHeader}>
          <h2 id="setup-admins" className={styles.heading}>
            1. Zaplie Admins group
          </h2>
          <ol className={styles.intro}>
            <li>
              In Entra, create a security group, for example &quot;Zaplie
              Admins&quot;, and add your admins.
            </li>
            <li>
              In{' '}
              <a
                className={styles.link}
                href={usersLink}
                target="_blank"
                rel="noopener noreferrer"
              >
                Enterprise applications → Zaplie → Users and groups
              </a>
              , assign that group the <strong>Zaplie.Admin</strong> role.
            </li>
            <li>
              Paste the group&apos;s object id below so Settings → Admins can
              show its members.
            </li>
          </ol>
        </div>
        <div className={styles.card}>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="setup-group">
              Group object id
            </label>
            <input
              id="setup-group"
              aria-label="Zaplie Admins group object id"
              aria-invalid={groupInvalid}
              aria-describedby="setup-group-help"
              className={`${styles.textBox} ${styles.editing}`}
              placeholder="00000000-0000-0000-0000-000000000000"
              spellCheck={false}
              autoComplete="off"
              maxLength={36}
              value={groupId}
              disabled={!tenant || saving}
              onChange={event => edit(setGroupId)(event.target.value)}
            />
            {groupInvalid ? (
              <p
                id="setup-group-help"
                className={styles.errorText}
                role="alert"
              >
                That isn&apos;t an object id. Copy it from the group&apos;s
                Overview page in Entra: 36 characters, like
                00000000-0000-0000-0000-000000000000.
              </p>
            ) : (
              <p id="setup-group-help" className={styles.helperText}>
                Your Global Administrators are always Zaplie admins, so nobody
                is locked out.
              </p>
            )}
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="setup-who">
        <div className={styles.sectionHeader}>
          <h2 id="setup-who" className={styles.heading}>
            2. Who can use Zaplie
          </h2>
          <p className={styles.intro}>
            Everyone in your organisation can sign in unless you restrict it: in
            the same Enterprise application, open <em>Properties</em> and set{' '}
            <strong>Assignment required</strong> to Yes, then assign the people
            or groups who should use Zaplie under Users and groups.
          </p>
        </div>
        <div className={styles.card}>
          <div className={styles.field}>
            <label className={styles.fieldLabel} htmlFor="setup-guests">
              Guests and other people allowed in
            </label>
            <textarea
              id="setup-guests"
              aria-describedby="setup-guests-help"
              className={`${styles.textArea} ${styles.editing}`}
              placeholder={
                'alex@partner.example\n@contractor.example\n00000000-0000-0000-0000-000000000000'
              }
              spellCheck={false}
              value={guests}
              disabled={!tenant || saving}
              onChange={event => edit(setGuests)(event.target.value)}
            />
            <p id="setup-guests-help" className={styles.helperText}>
              One per line: a person&apos;s email, @domain for everyone at that
              domain, or an Entra object id. Leave empty to allow only your own
              organisation.
              {/* The backend adds the deployment's list for the home
                  organisation only (tabs/backend/walletRoutes.js). */}
              {tenant?.isHomeTenant
                ? " On the home organisation, people on the deployment's guest list (ZAPLIE_GUEST_ALLOWLIST) are allowed in as well."
                : null}
            </p>
          </div>
        </div>
      </section>

      <section className={styles.section} aria-labelledby="setup-wallets">
        <div className={styles.sectionHeader}>
          <h2 id="setup-wallets" className={styles.heading}>
            3. Wallets
          </h2>
          <p className={styles.intro}>
            Defaults for Settings → People and Allowance wallets → Add people:
            the allowance budget each new wallet&apos;s NWC connection gets, and
            how often it renews.
          </p>
        </div>
        <div className={styles.card}>
          <div className={styles.fieldGrid}>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="setup-budget">
                Default budget (sats per period)
              </label>
              <input
                id="setup-budget"
                type="number"
                min={1}
                inputMode="numeric"
                aria-invalid={budgetInvalid}
                className={`${styles.textBox} ${styles.editing}`}
                value={budget}
                disabled={!tenant || saving}
                onChange={event => edit(setBudget)(event.target.value)}
              />
            </div>
            <div className={styles.field}>
              <label className={styles.fieldLabel} htmlFor="setup-period">
                Default period
              </label>
              <select
                id="setup-period"
                className={styles.select}
                value={period}
                disabled={!tenant || saving}
                onChange={event => edit(setPeriod)(event.target.value)}
              >
                <option value="daily">Daily</option>
                <option value="weekly">Weekly</option>
                <option value="monthly">Monthly</option>
              </select>
            </div>
          </div>
        </div>
      </section>

      <div className={styles.textAreaFooter}>
        <div aria-live="polite">
          {error ? (
            <p className={styles.errorText} role="alert">
              {error}
            </p>
          ) : null}
          {!tenant && error ? (
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={() => {
                setError(null);
                void load();
              }}
            >
              Try again
            </button>
          ) : null}
          {saved ? (
            <p className={styles.successText} role="status">
              Saved.
            </p>
          ) : null}
        </div>
        <button
          type="button"
          className={styles.primaryButton}
          disabled={!tenant || saving || groupInvalid || budgetInvalid}
          onClick={() => void save()}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  );
};

// Keyed by account and organisation: another account starts the form again,
// so one organisation's settings are never saved with another's token.
const TenantSetup: FunctionComponent = () => {
  const { instance, accounts } = useMsal();
  return (
    <TenantSetupForm key={accountKey(signedInAccount(instance, accounts))} />
  );
};

export default TenantSetup;
