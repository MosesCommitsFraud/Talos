import { useQuery, useQueryClient } from '@tanstack/react-query';
import { LogOutIcon } from '@/lib/icons';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { changePassword, setDisplayName, fetchTotpStatus, logout, totpConfirm, totpDisable, totpSetup } from '@/api/client';
import { cn } from '@/lib/utils';
import { useAuth } from '../auth/AuthGate';
import { Button } from '../ui/button';
import { Field, FormGrid, Input } from '../ui/misc';
import { toast } from '../ui/toast';
import { Page, Section } from './parts';

/** Display name, password, two-factor sign-in and logout. */
export function AccountPanel() {
  const { t } = useTranslation();
  const auth = useAuth();
  const qc = useQueryClient();
  const { data: totp, refetch: refetchTotp } = useQuery({ queryKey: ['totp'], queryFn: fetchTotpStatus });
  const [name, setName] = useState(auth?.display_name ?? '');
  const [nameMsg, setNameMsg] = useState('');
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [pwMsg, setPwMsg] = useState('');
  const [setup, setSetup] = useState<{ secret: string; qr_code: string } | null>(null);
  const [code, setCode] = useState('');
  const [backupCodes, setBackupCodes] = useState<string[] | null>(null);
  const [disablePw, setDisablePw] = useState('');
  const [totpMsg, setTotpMsg] = useState('');

  const savePassword = async () => {
    setPwMsg('');
    if (!pw.next || pw.next !== pw.confirm) { setPwMsg(t('settings.account.passwordMismatch')); return; }
    try {
      await changePassword(pw.current, pw.next);
      setPw({ current: '', next: '', confirm: '' });
      setPwMsg(t('settings.account.passwordChanged'));
      toast('settings.account.passwordChanged');
    } catch (e) { setPwMsg((e as Error).message); }
  };

  const saveName = async () => {
    setNameMsg('');
    try {
      await setDisplayName(name.trim());
      await qc.invalidateQueries({ queryKey: ['auth'] });
      setNameMsg(t('settings.account.nameSaved'));
      toast('settings.account.nameSaved');
    } catch (e) { setNameMsg((e as Error).message); }
  };

  return (
    <Page>
      <Section title={t('settings.account.title')} padded>
      <div className="flex items-center gap-3">
        <div className="flex size-10 items-center justify-center rounded-lg bg-layer-3 text-base font-medium text-muted-foreground">
          {(auth?.display_name || auth?.username || 'U').slice(0, 1).toUpperCase()}
        </div>
        <div className="flex-1">
          <div className="text-sm font-medium">{auth?.display_name || (auth?.username ?? t('sidebar.user'))}</div>
          <div className="text-xs text-muted-foreground">
            {auth?.display_name ? `${auth.username} · ` : ''}
            {auth?.is_admin ? t('settings.account.administrator') : t('settings.account.member')}
            {auth?.auth_enabled === false && ` · ${t('settings.account.authDisabled')}`}
          </div>
        </div>
        {auth?.auth_enabled !== false && (
          <Button variant="outline" size="sm" onClick={() => void logout()}>
            <LogOutIcon /> {t('settings.account.logOut')}
          </Button>
        )}
      </div>
      {auth?.auth_enabled !== false && (
        <div className="pt-3">
          <div className="pb-1 text-xs text-muted-foreground">{t('settings.account.displayName')}</div>
          <div className="flex items-center gap-2">
            <Input placeholder={t('settings.account.displayNamePlaceholder')} value={name} onChange={(e) => setName(e.target.value)} className="max-w-64" />
            <Button size="sm" variant="outline" disabled={(name.trim() || '') === (auth?.display_name ?? '')} onClick={() => void saveName()}>
              {t('common.save')}
            </Button>
            {nameMsg && <span className={cn('text-xs', nameMsg === t('settings.account.nameSaved') ? 'text-success' : 'text-destructive-foreground')}>{nameMsg}</span>}
          </div>
        </div>
      )}
      </Section>

      <Section title={t('settings.account.changePassword')} padded>
      <FormGrid>
        <Field label={t('settings.account.currentPassword')} className="@lg/form:col-span-2 @lg/form:max-w-[calc(50%-0.5rem)]">
          <Input type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} />
        </Field>
        <Field label={t('settings.account.newPassword')}>
          <Input type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} />
        </Field>
        <Field label={t('settings.account.confirmPassword')}>
          <Input type="password" autoComplete="new-password" value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} />
        </Field>
      </FormGrid>
      <div className="mt-3 flex items-center gap-3">
        <Button size="sm" disabled={!pw.current || !pw.next} onClick={() => void savePassword()}>{t('settings.account.changeBtn')}</Button>
        {pwMsg && <span className={cn('text-xs', pwMsg === t('settings.account.passwordChanged') ? 'text-success' : 'text-destructive-foreground')}>{pwMsg}</span>}
      </div>
      </Section>

      <Section title={t('settings.account.twoFactor')} padded>
      {totp?.enabled ? (
        <div className="space-y-2">
          <p className="text-xs text-success">{t('settings.account.twoFactorEnabled')}</p>
          <div className="flex items-center gap-2">
            <Input type="password" placeholder={t('settings.account.passwordToDisable')} className="w-56" value={disablePw} onChange={(e) => setDisablePw(e.target.value)} />
            <Button size="sm" variant="destructive" disabled={!disablePw} onClick={() => {
              void totpDisable(disablePw).then(() => { setDisablePw(''); setTotpMsg(''); void refetchTotp(); }).catch((e) => setTotpMsg((e as Error).message));
            }}>{t('settings.account.disable')}</Button>
          </div>
        </div>
      ) : setup ? (
        <div className="space-y-2">
          <img src={setup.qr_code} alt={t('settings.account.qrAlt')} className="size-40 rounded-lg border bg-white p-1.5" />
          <p className="text-xs text-muted-foreground">{t('settings.account.scanHint')} <code className="font-mono">{setup.secret}</code></p>
          <div className="flex items-center gap-2">
            <Input placeholder={t('settings.account.sixDigit')} className="w-32" value={code} onChange={(e) => setCode(e.target.value)} />
            <Button size="sm" disabled={code.length < 6} onClick={() => {
              void totpConfirm(code).then((r) => { setBackupCodes(r.backup_codes); setSetup(null); setCode(''); void refetchTotp(); }).catch((e) => setTotpMsg((e as Error).message));
            }}>{t('common.confirm')}</Button>
          </div>
        </div>
      ) : backupCodes ? (
        <div className="space-y-1.5">
          <p className="text-xs text-success">{t('settings.account.enableSaveCodes')}</p>
          <pre className="rounded-lg bg-card shadow-hairline-muted px-3 py-2 font-mono text-xs">{backupCodes.join('\n')}</pre>
          <Button size="sm" variant="outline" onClick={() => setBackupCodes(null)}>{t('common.done')}</Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" onClick={() => { void totpSetup().then(setSetup).catch((e) => setTotpMsg((e as Error).message)); }}>
          {t('settings.account.enable2fa')}
        </Button>
      )}
      {totpMsg && <p className="pt-1 text-xs text-destructive-foreground">{totpMsg}</p>}
      </Section>
    </Page>
  );
}
