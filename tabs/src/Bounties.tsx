import React from 'react';
import BountiesComponent from './components/BountiesComponent';
import './App.css';

const Bounties: React.FC = () => {
  return (
    <div
      style={{
        background: 'var(--surface-page)',
        marginTop: 20,
        marginBottom: 40,
        paddingLeft: 'var(--space-4)',
        paddingRight: 'var(--space-4)',
      }}
    >
      <BountiesComponent />
    </div>
  );
};

export default Bounties;
