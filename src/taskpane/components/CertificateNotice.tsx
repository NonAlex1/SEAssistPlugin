import * as React from 'react';
import { Button, Text, makeStyles, tokens } from '@fluentui/react-components';
import { getCertificateStatus, startCertificateUpdate } from '../services/sfApi';

const useStyles = makeStyles({
  box: {
    margin: tokens.spacingHorizontalM,
    padding: tokens.spacingVerticalS,
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: tokens.spacingVerticalXS,
    background: tokens.colorStatusWarningBackground1,
    borderRadius: tokens.borderRadiusMedium,
  },
});

type Step = 'offer' | 'waiting' | 'done' | 'failed' | 'unreachable';

export const CertificateNotice: React.FC<{ platform: string }> = ({ platform }) => {
  const styles = useStyles();
  const [step, setStep] = React.useState<Step>('offer');

  const update = async () => {
    setStep('waiting');
    try {
      await startCertificateUpdate();
    } catch {
      setStep('failed');
      return;
    }
    let misses = 0;
    const poll = async () => {
      try {
        const status = await getCertificateStatus();
        misses = 0;
        if (status.pending) window.setTimeout(poll, 2000);
        else setStep(status.failed || status.certificate !== 'ok' ? 'failed' : 'done');
      } catch {
        // Outlook may not accept the new certificate until it is reopened.
        if (++misses < 5) window.setTimeout(poll, 2000);
        else setStep('unreachable');
      }
    };
    window.setTimeout(poll, 1000);
  };

  const prompt = platform === 'win32'
    ? 'Windows will show a security warning about "SE Assist Local Proxy". Click Yes.'
    : 'macOS will ask for your password to trust "SE Assist Local Proxy".';

  const message: Record<Step, string> = {
    offer: `SE Assist needs a new security certificate, unique to this computer. ${prompt}`,
    waiting: `Waiting for your confirmation. ${prompt}`,
    done: 'Certificate updated. Nothing else to do.',
    failed: 'The certificate was not updated. SE Assist still works for now. Try again, or contact IT if it keeps failing.',
    unreachable: 'Close and reopen Outlook to finish the update.',
  };

  return (
    <div className={styles.box}>
      <Text size={200}>{message[step]}</Text>
      {(step === 'offer' || step === 'failed') && (
        <Button size="small" appearance="primary" onClick={update}>Update certificate</Button>
      )}
    </div>
  );
};
