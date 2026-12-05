import { Fragment } from 'react';
import RewardsNameSetting from './components/RewardsNameSetting';
import BotPersonaSetting from './components/BotPersonaSetting';
import ConnectionsSetting from './components/ConnectionsSetting';
import DirectoryAdminSetting from './components/DirectoryAdminSetting';
import AdminsSetting from './components/AdminsSetting';
import { Link } from 'react-router-dom';
import { useMsal } from '@azure/msal-react';
import styles from './components/Settings.module.css';
import {
  accountKey,
  isSetupAdmin,
  signedInAccount,
} from './services/adminRole';
import { KNOWALL_CONSTANTS } from './constants/branding';

const Settings: React.FC = () => {
  const { instance, accounts } = useMsal();
  // The account the API calls are made with (services/adminRole.ts).
  const account = signedInAccount(instance, accounts);
  return (
    <div className={styles.page}>
      <header className={styles.pageHeader}>
        <h1 className={styles.pageTitle}>Settings</h1>
        <p className={styles.pageCredit}>Built by {KNOWALL_CONSTANTS.name}</p>
      </header>
      {isSetupAdmin(account) ? (
        <p>
          <Link to="/setup">Set up your organisation</Link>
        </p>
      ) : null}
      {/* Keyed by account and organisation: another active account starts
          every section and its dialogs again, so one organisation's data is
          never shown, or changed, with another account's token. */}
      <Fragment key={accountKey(account)}>
        <RewardsNameSetting />
        <BotPersonaSetting />
        <ConnectionsSetting />
        <DirectoryAdminSetting />
        <AdminsSetting />
      </Fragment>
    </div>
  );
};

export default Settings;
