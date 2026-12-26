(() => {
  const parameters = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const matchId = parameters.get('match');
  const accessToken = parameters.get('access');
  const ownerToken = parameters.get('owner');
  const status = document.getElementById('match-access-status');
  const link = document.getElementById('match-access-link');
  const nextPath = '/matches.html#challenges';

  try {
    if (matchId && accessToken) {
      const key = 'timLeaguePrivateMatchLinks';
      const saved = JSON.parse(sessionStorage.getItem(key) || '{}');
      saved[matchId] = { token: accessToken, addedAt: Date.now() };
      const recent = Object.entries(saved).sort((a, b) => (b[1]?.addedAt || 0) - (a[1]?.addedAt || 0)).slice(0, 50);
      sessionStorage.setItem(key, JSON.stringify(Object.fromEntries(recent)));
    }
    if (ownerToken) sessionStorage.setItem('timLeagueOwnerReviewLink', ownerToken);
    window.history.replaceState({}, '', window.location.pathname);
  } catch {
    status.textContent = 'This browser could not save the secure link. Open the link in your regular browser, not a private email preview.';
    status.dataset.error = 'true';
    link.hidden = false;
    return;
  }

  if ((!matchId || !accessToken) && !ownerToken) {
    status.textContent = 'This match link is incomplete or has expired. Ask the sender to open Match Centre and resend the invitation.';
    status.dataset.error = 'true';
    link.hidden = false;
    return;
  }

  fetch('/api/auth/session', { credentials: 'same-origin', cache: 'no-store' })
    .then((response) => response.ok ? response.json() : { authenticated: false })
    .catch(() => ({ authenticated: false }))
    .then((session) => {
      if (session.authenticated) {
        status.textContent = 'Your secure link is ready. Opening Match Centre…';
        window.location.replace(nextPath);
      } else {
        status.textContent = 'Your private link is ready. Sign in to the account invited to this match to continue.';
        link.href = `login.html?next=${encodeURIComponent(nextPath)}`;
        link.hidden = false;
      }
    });
})();
