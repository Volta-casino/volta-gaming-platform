import { handleAuthCallback } from '@netlify/identity';

const clearAuthFragment = () => history.replaceState(history.state, '', location.pathname + location.search);

export const authErrorText = (error) => {
  const unavailable = [404, 405, 501, 502, 503].includes(error?.status) || error instanceof TypeError || /unexpected token|not found|failed to fetch/i.test(error?.message ?? '');
  return unavailable ? 'Netlify Identity is not available in this preview. Sign in from the deployed Netlify site.' : error?.message || 'Something went wrong. Please try again.';
};

export async function processAuthCallback() {
  const params = new URLSearchParams(location.hash.slice(1));
  if (params.has('confirmation_token')) {
    try {
      if (params.size !== 1 || !params.get('confirmation_token')?.trim()) throw new Error();
      const callback = handleAuthCallback();
      clearAuthFragment();
      return await callback;
    } catch {
      clearAuthFragment();
      throw new Error('This confirmation link could not be used. If you already confirmed your email, log in. Otherwise, use the newest email or sign up again with the same address to request a fresh link.');
    }
  }

  try { return await handleAuthCallback(); }
  catch {
    clearAuthFragment();
    throw new Error('This account link could not be used. Request a fresh link and try again.');
  }
}
