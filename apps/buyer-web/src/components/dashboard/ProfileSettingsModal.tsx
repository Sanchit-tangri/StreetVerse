import React, { useState } from 'react';
import { X, CheckCircle2, ShieldAlert } from 'lucide-react';
import axios from 'axios';
import {
  AuthenticatedBuyerUser,
  buildBuyerAuthHeaders,
  clearBuyerSession,
  readBuyerAccessToken,
  resolveBuyerApiUrl
} from '../../utils/buyerSession';

interface ProfileSettingsModalProps {
  user: AuthenticatedBuyerUser;
  onClose: () => void;
  onUserUpdated: (updatedUser: AuthenticatedBuyerUser) => void;
  onSessionExpired?: (message: string) => void;
}

export const ProfileSettingsModal: React.FC<ProfileSettingsModalProps> = ({
  user,
  onClose,
  onUserUpdated,
  onSessionExpired
}) => {
  const [fullName, setFullName] = useState(user.fullName || '');
  const [email, setEmail] = useState(user.email || '');

  const [isVerifyingEmail, setIsVerifyingEmail] = useState(false);
  const [otp, setOtp] = useState('');

  const [status, setStatus] = useState<{ type: 'error' | 'success' | 'info'; message: string } | null>(null);
  const [loading, setLoading] = useState(false);

  const API_URL = resolveBuyerApiUrl();

  const getAuthHeaders = () => buildBuyerAuthHeaders(readBuyerAccessToken());

  const handleUnauthorizedResponse = (err: any, fallbackMessage: string): boolean => {
    const httpStatus = err?.response?.status;
    if (httpStatus === 401 || httpStatus === 403) {
      const msg = err?.response?.data?.error || 'Your buyer session has expired. Please sign in again.';
      clearBuyerSession();
      if (onSessionExpired) {
        onSessionExpired(msg);
      } else {
        setStatus({ type: 'error', message: msg });
      }
      return true;
    }
    setStatus({ type: 'error', message: err?.response?.data?.error || fallbackMessage });
    return false;
  };

  const handleRequestEmailChange = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!readBuyerAccessToken()) {
      clearBuyerSession();
      onSessionExpired?.('Your buyer session has expired. Please sign in again.');
      return;
    }
    if (email === user.email && fullName === user.fullName) {
      setStatus({ type: 'info', message: 'No changes made.' });
      return;
    }

    if (email !== user.email) {
      setLoading(true);
      try {
        await axios.post(
          `${API_URL}/api/user/request-email-change`,
          { newEmail: email },
          { withCredentials: true, headers: getAuthHeaders() }
        );

        setIsVerifyingEmail(true);
        setStatus({ type: 'success', message: 'Verification code sent to your new email.' });
      } catch (err: any) {
        handleUnauthorizedResponse(err, 'Failed to send verification code.');
      } finally {
        setLoading(false);
      }
    } else {
      setStatus({
        type: 'info',
        message: 'Name updates are not supported separately yet; enter a new email to update via OTP.'
      });
    }
  };

  const handleVerifyEmail = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!readBuyerAccessToken()) {
      clearBuyerSession();
      onSessionExpired?.('Your buyer session has expired. Please sign in again.');
      return;
    }
    setLoading(true);
    try {
      const res = await axios.post(
        `${API_URL}/api/user/verify-email-change`,
        { newEmail: email, otp },
        { withCredentials: true, headers: getAuthHeaders() }
      );

      setStatus({ type: 'success', message: 'Email updated successfully.' });
      onUserUpdated({ ...user, ...res.data.user });
      setTimeout(() => onClose(), 1200);
    } catch (err: any) {
      handleUnauthorizedResponse(err, 'Invalid verification code.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="profile-settings-title"
      className="fixed inset-0 z-50 bg-black/50 backdrop-blur-[2px] flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md rounded-2xl bg-surface-container-lowest border border-outline-variant p-6 shadow-xl relative flex flex-col gap-5">
        <button
          type="button"
          onClick={onClose}
          aria-label="Close email settings"
          className="absolute top-4 right-4 min-h-[36px] min-w-[36px] rounded-lg hover:bg-surface-container-low flex items-center justify-center text-on-surface-variant"
        >
          <X className="w-5 h-5" aria-hidden="true" />
        </button>

        <h2 id="profile-settings-title" className="font-display text-xl font-bold text-on-surface pr-8">
          Account &amp; email settings
        </h2>

        {status && (
          <div
            role="status"
            className={`rounded-xl px-3.5 py-2.5 text-sm font-medium flex items-start gap-2 border ${
              status.type === 'error'
                ? 'bg-error-container border-error/30 text-on-error-container'
                : status.type === 'success'
                  ? 'bg-secondary-container border-secondary/30 text-on-secondary-container'
                  : 'bg-surface-container-low border-outline-variant text-on-surface-variant'
            }`}
          >
            {status.type === 'error' ? (
              <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            ) : (
              <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
            )}
            <span>{status.message}</span>
          </div>
        )}

        {!isVerifyingEmail ? (
          <form onSubmit={handleRequestEmailChange} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="profile-fullname-input" className="text-sm font-medium text-on-surface">
                Full name
              </label>
              <input
                id="profile-fullname-input"
                type="text"
                readOnly
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface-variant"
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor="profile-email-input" className="text-sm font-medium text-on-surface">
                Email address
              </label>
              <input
                id="profile-email-input"
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full min-h-[44px] px-3.5 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-sm text-on-surface"
              />
            </div>

            <p className="text-xs text-on-surface-variant">
              Changing your email sends a 6-digit verification code to confirm ownership.
            </p>

            <button
              type="submit"
              disabled={loading}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {loading ? 'Sending code...' : 'Save changes'}
            </button>
          </form>
        ) : (
          <form onSubmit={handleVerifyEmail} className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="profile-otp-input" className="text-sm font-medium text-on-surface">
                Verification code
              </label>
              <input
                id="profile-otp-input"
                type="text"
                inputMode="numeric"
                maxLength={6}
                required
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, ''))}
                placeholder="000000"
                className="w-full min-h-[48px] px-4 py-2 rounded-xl bg-surface-container-low border border-outline-variant text-center text-lg font-semibold tracking-[0.35em] text-on-surface tabular-nums"
              />
            </div>
            <button
              type="submit"
              disabled={loading || otp.length < 6}
              className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-primary text-on-primary text-sm font-semibold hover:opacity-95 disabled:opacity-50"
            >
              {loading ? 'Verifying...' : 'Verify and save email'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
};
