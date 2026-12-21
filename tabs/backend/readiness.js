// filepath: tabs/backend/readiness.js
// Can this backend use its encrypted stores? A wrong or missing
// ZAPLIE_STORE_KEY does not stop the server from starting (keyCipher.js), so
// /healthz stays green while every directory read fails. This opens the people
// directory (every sealed NWC connection in it) and the zap records.
//
// The answer goes to anonymous callers, so it is a yes or a no. The reason goes
// to the log, and never as the raw error: a JSON parse error quotes the file.
const { peopleStore } = require('./peopleStore');
const { zapRecords } = require('./zapRecordStore');

const CHECKS = [
  [
    'people directory',
    () => {
      // Without anyone linked there is nothing to open, so check the key too.
      peopleStore().assertCanSeal();
      peopleStore().list();
    },
  ],
  ['zap records', () => zapRecords().list()],
];

const reasonOf = (error) =>
  error?.name === 'KeyCipherError' ? error.message : 'unreadable or malformed';

const createReadinessCheck = ({ checks = CHECKS, log = (line) => console.error(line) } = {}) => {
  // A health check asks every minute: log a problem when it appears or
  // changes, not every time.
  let logged = '';
  return () => {
    const problems = checks.flatMap(([name, open]) => {
      try {
        open();
        return [];
      } catch (error) {
        return [`${name}: ${reasonOf(error)}`];
      }
    });
    const summary = problems.join('; ');
    if (summary && summary !== logged) log(`Zaplie is not ready. ${summary}`);
    logged = summary;
    return problems.length === 0;
  };
};

module.exports = { createReadinessCheck };
