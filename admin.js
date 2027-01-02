// Admin Operations Console Client Logic
(function() {
    'use strict';

    let currentAdminKey = '';
    sessionStorage.removeItem('tim_admin_key');
    localStorage.removeItem('tim_admin_key');
    let adminUser = null;
    let cachedUsers = [];
    let cachedMatches = [];
    let cachedContent = {};
    let editingAwards = [];
    const requestedInitialTab = window.location.hash.slice(1);

    const toastContainer = document.getElementById('admin-toast-container');
    const authDialog = document.getElementById('admin-auth-dialog');
    const authMessage = document.getElementById('admin-auth-message');
    const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (character) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    })[character]);

    document.addEventListener('click', (event) => {
        const control = event.target.closest('[data-score-target][data-score-step]');
        if (!control) return;
        const input = document.getElementById(control.dataset.scoreTarget);
        if (!input) return;
        input.value = String(Math.max(Number(input.min || 0), Math.min(Number(input.max || 99), Number(input.value || 0) + Number(control.dataset.scoreStep))));
        input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    // Show toast message
    const showToast = (message, type = 'success') => {
        if (!toastContainer) return;
        const toast = document.createElement('div');
        toast.className = `admin-toast toast-${type}`;
        toast.innerHTML = `<span class="toast-icon">${type === 'success' ? '✓' : '⚠️'}</span> <span></span>`;
        toast.lastElementChild.textContent = message;
        toastContainer.appendChild(toast);
        setTimeout(() => {
            toast.classList.add('fade-out');
            setTimeout(() => toast.remove(), 300);
        }, 3500);
    };

    // Admin API fetch helper
    const adminFetch = async (url, options = {}) => {
        const headers = options.headers ? { ...options.headers } : {};
        if (currentAdminKey) {
            headers['X-Admin-Key'] = currentAdminKey;
        }
        headers['Content-Type'] = headers['Content-Type'] || 'application/json';

        const response = await fetch(url, {
            ...options,
            headers,
            credentials: 'same-origin'
        });

        if (response.status === 403 || response.status === 401) {
            showAuthDialog();
            throw new Error('Admin authentication required.');
        }

        const data = await response.json().catch(() => ({}));
        if (!response.ok) {
            throw new Error(data.message || `Request failed with status ${response.status}`);
        }
        return data;
    };

    const showAuthDialog = () => {
        if (authDialog && !authDialog.open) {
            authDialog.showModal();
        }
    };

    const hideAuthDialog = () => {
        if (authDialog && authDialog.open) {
            authDialog.close();
        }
    };

    // Check existing admin session
    const checkAdminSession = async () => {
        try {
            const result = await adminFetch('/api/admin/session');
            if (result.ok && result.isAdmin) {
                adminUser = result.user;
                document.getElementById('admin-tag').textContent = adminUser.gamerTag || 'Admin';
                document.getElementById('admin-avatar').textContent = (adminUser.gamerTag || 'A').charAt(0).toUpperCase();
                hideAuthDialog();
                loadInitialData();
                activateRequestedTab();
            } else {
                showAuthDialog();
            }
        } catch {
            showAuthDialog();
        }
    };

    // Master Key login
    document.getElementById('admin-key-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const key = document.getElementById('admin-master-key').value.trim();
        authMessage.textContent = 'Verifying key…';
        authMessage.className = 'admin-auth-message';

        try {
            const result = await fetch('/api/admin/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ key })
            });
            const data = await result.json();
            if (!result.ok) throw new Error(data.message || 'Invalid master key.');

            document.getElementById('admin-master-key').value = '';
            adminUser = data.user;
            hideAuthDialog();
            showToast('Authenticated as Administrator!');
            loadInitialData();
            activateRequestedTab();
        } catch (err) {
            authMessage.textContent = err.message.includes('fetch') ? 'Cannot connect to server. Ensure the server is running on port 3000.' : err.message;
            authMessage.className = 'admin-auth-message error';
        }
    });

    // Password login
    document.getElementById('admin-password-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const password = document.getElementById('admin-password').value;
        authMessage.textContent = 'Authenticating…';
        authMessage.className = 'admin-auth-message';

        try {
            const result = await fetch('/api/admin/login', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                credentials: 'same-origin',
                body: JSON.stringify({ password })
            });
            const data = await result.json();
            if (!result.ok) throw new Error(data.message || 'Invalid administrator credentials.');

            document.getElementById('admin-password').value = '';
            adminUser = data.user;
            hideAuthDialog();
            showToast('Signed in successfully.');
            loadInitialData();
            activateRequestedTab();
        } catch (err) {
            authMessage.textContent = err.message.includes('fetch') ? 'Cannot connect to server. Ensure the server is running on port 3000.' : err.message;
            authMessage.className = 'admin-auth-message error';
        }
    });

    // Toggle password visibility buttons
    document.querySelectorAll('.btn-toggle-pw').forEach((btn) => {
        btn.addEventListener('click', () => {
            const targetId = btn.dataset.target;
            const input = document.getElementById(targetId);
            if (!input) return;
            if (input.type === 'password') {
                input.type = 'text';
                btn.textContent = '🙈';
            } else {
                input.type = 'password';
                btn.textContent = '👁️';
            }
        });
    });

    // Auth tabs toggle
    document.querySelectorAll('.admin-auth-tab').forEach((tab) => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.admin-auth-tab').forEach((item) => {
                item.classList.remove('is-active');
                item.setAttribute('aria-pressed', 'false');
            });
            tab.classList.add('is-active');
            tab.setAttribute('aria-pressed', 'true');
            const mode = tab.dataset.authMode;
            document.getElementById('admin-key-form').hidden = mode !== 'key';
            document.getElementById('admin-password-form').hidden = mode !== 'password';
            authMessage.textContent = '';
        });
    });

    // Logout
    document.getElementById('admin-logout-btn')?.addEventListener('click', async () => {
        sessionStorage.removeItem('tim_admin_key');
        localStorage.removeItem('tim_admin_key');
        try {
            await fetch('/api/admin/logout', { method: 'POST', credentials: 'same-origin' });
        } catch {}
        window.location.href = 'admin.html';
    });

    const loadPlayerReports = async () => {
        const tbody = document.getElementById('player-reports-tbody');
        if (!tbody) return;
        tbody.innerHTML = '<tr><td colspan="6" class="table-loading">Loading private player reports…</td></tr>';
        try {
            const data = await adminFetch('/api/admin/player-reports');
            const reports = data.reports || [];
            tbody.innerHTML = reports.length ? reports.map((report) => `
                <tr>
                    <td>${escapeHtml(new Date(report.createdAt).toLocaleString())}</td>
                    <td>${escapeHtml(report.reporter)}</td>
                    <td>${escapeHtml(report.reported)}</td>
                    <td><strong>${escapeHtml(report.reason.replace(/-/g, ' '))}</strong><br>${escapeHtml(report.details || 'No additional details')}</td>
                    <td>${escapeHtml(report.status)}</td>
                    <td class="text-right">${report.status === 'open' ? `
                        <button type="button" class="btn-action edit" data-report-id="${escapeHtml(report.id)}" data-report-status="reviewed">Mark reviewed</button>
                        <button type="button" class="btn-action delete" data-report-id="${escapeHtml(report.id)}" data-report-status="dismissed">Dismiss</button>
                    ` : '—'}</td>
                </tr>
            `).join('') : '<tr><td colspan="6" class="table-empty">No player reports have been submitted.</td></tr>';
        } catch (error) {
            tbody.innerHTML = `<tr><td colspan="6" class="table-error">Could not load reports: ${escapeHtml(error.message)}</td></tr>`;
        }
    };

    const feedbackStatuses = [
        ['received', 'Received'],
        ['reviewing', 'Under review'],
        ['planned', 'Planned'],
        ['implemented', 'Implemented'],
        ['not-planned', 'Not planned']
    ];
    const feedbackCategories = {
        suggestion: 'Feature idea',
        bug: 'Bug report',
        general: 'General feedback'
    };
    const loadProfileFeedback = async () => {
        const tbody = document.getElementById('profile-feedback-tbody');
        if (!tbody) return;
        tbody.innerHTML = '<tr><td colspan="5" class="table-loading">Loading player feedback…</td></tr>';
        try {
            const data = await adminFetch('/api/admin/profile-feedback');
            const feedback = Array.isArray(data.feedback) ? data.feedback : [];
            tbody.innerHTML = feedback.length ? feedback.map((entry) => {
                const status = feedbackStatuses.some(([value]) => value === entry.status) ? entry.status : 'received';
                const category = Object.prototype.hasOwnProperty.call(feedbackCategories, entry.category)
                    ? feedbackCategories[entry.category]
                    : 'General feedback';
                const submitted = new Date(entry.createdAt);
                const submittedLabel = Number.isNaN(submitted.getTime()) ? 'Date unavailable' : submitted.toLocaleString();
                return `
                    <tr>
                        <td>${escapeHtml(submittedLabel)}</td>
                        <td><strong>${escapeHtml(entry.sender?.gamerTag || 'Deleted player')}</strong><br><small>${escapeHtml(entry.sender?.email || '')}</small></td>
                        <td>${escapeHtml(category)}</td>
                        <td class="admin-feedback-copy"><strong>${escapeHtml(entry.title)}</strong><p>${escapeHtml(entry.message)}</p></td>
                        <td>
                            <select data-profile-feedback-id="${escapeHtml(entry.id)}" aria-label="Review status for ${escapeHtml(entry.title)}">
                                ${feedbackStatuses.map(([value, label]) => `<option value="${value}"${value === status ? ' selected' : ''}>${label}</option>`).join('')}
                            </select>
                        </td>
                    </tr>`;
            }).join('') : '<tr><td colspan="5" class="table-empty">No player feedback has been submitted yet.</td></tr>';
        } catch (error) {
            tbody.innerHTML = `<tr><td colspan="5" class="table-error">Could not load player feedback: ${escapeHtml(error.message)}</td></tr>`;
        }
    };

    document.getElementById('refresh-profile-feedback')?.addEventListener('click', loadProfileFeedback);
    document.getElementById('profile-feedback-tbody')?.addEventListener('change', async (event) => {
        const select = event.target.closest('[data-profile-feedback-id]');
        if (!select) return;
        select.disabled = true;
        try {
            const result = await adminFetch(`/api/admin/profile-feedback/${encodeURIComponent(select.dataset.profileFeedbackId)}`, {
                method: 'PUT',
                body: JSON.stringify({ status: select.value })
            });
            showToast(result.message || 'Feedback status updated.');
            await loadProfileFeedback();
        } catch (error) {
            showToast(error.message, 'error');
            await loadProfileFeedback();
        }
    });

    document.getElementById('player-reports-tbody')?.addEventListener('click', async (event) => {
        const button = event.target.closest('[data-report-id]');
        if (!button) return;
        button.disabled = true;
        try {
            const result = await adminFetch(`/api/admin/player-reports/${encodeURIComponent(button.dataset.reportId)}`, {
                method: 'PUT',
                body: JSON.stringify({ status: button.dataset.reportStatus })
            });
            showToast(result.message || 'Player report updated.');
            await loadPlayerReports();
        } catch (error) {
            button.disabled = false;
            showToast(error.message, 'error');
        }
    });

    let cachedSeasons = [];
    const renderSeasonRecords = () => {
        const list = document.getElementById('admin-season-records');
        const count = document.getElementById('admin-season-count');
        if (!list) return;
        if (count) count.textContent = `${cachedSeasons.length} saved`;
        if (!cachedSeasons.length) { list.innerHTML = '<p class="table-empty">No archived seasons yet. Add the first Hall of Fame record above.</p>'; return; }
        list.innerHTML = cachedSeasons.slice().sort((a, b) => Number(b.year) - Number(a.year)).map((season) => `<article class="admin-season-record-card">
            <div class="admin-season-record-main"><span class="admin-season-year">${escapeHtml(season.year || '')}</span><div><h4>${escapeHtml(season.title || 'Past season')}</h4><p>${escapeHtml(season.event || 'League season')} · Champion: <strong>${escapeHtml(season.champion || 'TBC')}</strong></p><small>${escapeHtml(season.summary || 'No season summary added.')}</small></div></div>
            <div class="admin-season-record-meta"><span>Runner-up <strong>${escapeHtml(season.runnerUp || '—')}</strong></span><span>MVP <strong>${escapeHtml(season.mvp || '—')}</strong></span><span class="admin-season-publish-state ${season.published === false ? 'is-draft' : ''}">${season.published === false ? 'Draft' : 'Published'}</span></div>
            <div class="admin-season-record-results">${(season.lastResults || []).slice(0, 5).map((result) => `<span>${escapeHtml(result)}</span>`).join('') || '<small>No final results saved.</small>'}</div>
            <div class="admin-season-record-actions"><button type="button" class="admin-action-btn secondary" data-edit-season="${escapeHtml(season.id)}">Edit</button><button type="button" class="admin-action-btn secondary" data-delete-season="${escapeHtml(season.id)}">Delete</button></div>
        </article>`).join('');
    };
    const loadSeasons = async () => {
        const list = document.getElementById('admin-season-records');
        if (list) list.innerHTML = '<p class="table-loading">Loading season history…</p>';
        try {
            const response = await adminFetch('/api/admin/content');
            cachedSeasons = Array.isArray(response.content?.seasons) ? response.content.seasons : [];
            cachedContent.seasons = cachedSeasons;
            renderSeasonRecords();
        } catch (error) { if (list) list.innerHTML = `<p class="table-error">Could not load seasons: ${escapeHtml(error.message)}</p>`; }
    };
    const seasonForm = document.getElementById('admin-season-form');
    const resetSeasonForm = () => {
        seasonForm?.reset();
        document.getElementById('admin-season-id').value = '';
        document.getElementById('admin-season-year').value = String(new Date().getFullYear());
        document.getElementById('admin-season-published').checked = true;
        document.getElementById('admin-season-form-title').textContent = 'Add a past season';
        document.getElementById('admin-season-save').textContent = 'Publish season record';
        document.getElementById('admin-season-cancel').hidden = true;
        document.getElementById('admin-season-feedback').textContent = '';
    };
    resetSeasonForm();
    document.getElementById('btn-add-season')?.addEventListener('click', () => { resetSeasonForm(); document.getElementById('admin-season-title').focus(); });
    document.getElementById('admin-season-cancel')?.addEventListener('click', resetSeasonForm);
    document.getElementById('admin-season-records')?.addEventListener('click', async (event) => {
        const edit = event.target.closest('[data-edit-season]');
        const remove = event.target.closest('[data-delete-season]');
        if (edit) {
            const season = cachedSeasons.find((item) => item.id === edit.dataset.editSeason); if (!season) return;
            document.getElementById('admin-season-id').value = season.id;
            document.getElementById('admin-season-title').value = season.title || '';
            document.getElementById('admin-season-year').value = season.year || '';
            document.getElementById('admin-season-event').value = season.event || '';
            document.getElementById('admin-season-champion').value = season.champion || '';
            document.getElementById('admin-season-runner-up').value = season.runnerUp || '';
            document.getElementById('admin-season-mvp').value = season.mvp || '';
            document.getElementById('admin-season-summary').value = season.summary || '';
            document.getElementById('admin-season-results').value = (season.lastResults || []).join('\n');
            document.getElementById('admin-season-published').checked = season.published !== false;
            document.getElementById('admin-season-form-title').textContent = `Edit ${season.title}`;
            document.getElementById('admin-season-save').textContent = 'Save season changes';
            document.getElementById('admin-season-cancel').hidden = false;
            document.getElementById('admin-season-form').scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        if (remove && confirm('Delete this season history record?')) {
            cachedSeasons = cachedSeasons.filter((item) => item.id !== remove.dataset.deleteSeason);
            try { await adminFetch('/api/admin/content/seasons', { method: 'PUT', body: JSON.stringify(cachedSeasons) }); showToast('Season record deleted.'); renderSeasonRecords(); }
            catch (error) { showToast(error.message, 'error'); await loadSeasons(); }
        }
    });
    seasonForm?.addEventListener('submit', async (event) => {
        event.preventDefault();
        const feedback = document.getElementById('admin-season-feedback');
        const id = document.getElementById('admin-season-id').value;
        const existing = cachedSeasons.find((item) => item.id === id);
        const results = document.getElementById('admin-season-results').value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).slice(0, 10);
        const season = {
            id: id || `season-${crypto.randomUUID()}`,
            title: document.getElementById('admin-season-title').value.trim(),
            year: Number(document.getElementById('admin-season-year').value),
            event: document.getElementById('admin-season-event').value.trim(),
            champion: document.getElementById('admin-season-champion').value.trim(),
            runnerUp: document.getElementById('admin-season-runner-up').value.trim(),
            mvp: document.getElementById('admin-season-mvp').value.trim(),
            summary: document.getElementById('admin-season-summary').value.trim(),
            lastResults: results,
            published: document.getElementById('admin-season-published').checked,
            archivedAt: existing?.archivedAt || new Date().toISOString()
        };
        const submit = document.getElementById('admin-season-save'); submit.disabled = true; feedback.textContent = 'Saving season record…';
        try {
            const next = id ? cachedSeasons.map((item) => item.id === id ? season : item) : [...cachedSeasons, season];
            await adminFetch('/api/admin/content/seasons', { method: 'PUT', body: JSON.stringify(next) });
            cachedSeasons = next; cachedContent.seasons = next; renderSeasonRecords(); resetSeasonForm(); showToast('Season Hall of Fame published.');
        } catch (error) { feedback.textContent = error.message; }
        finally { submit.disabled = false; }
    });

    // Tab Navigation
    document.querySelectorAll('.admin-tab').forEach((tab) => {
        tab.addEventListener('click', () => {
            document.querySelectorAll('.admin-tab').forEach(t => t.classList.remove('is-active'));
            document.querySelectorAll('.admin-tab-pane').forEach(p => p.classList.remove('is-active'));
            tab.classList.add('is-active');
            document.querySelectorAll('.admin-tab').forEach((item) => item.setAttribute('aria-selected', String(item === tab)));
            const targetPane = document.getElementById(`pane-${tab.dataset.tab}`);
            if (targetPane) targetPane.classList.add('is-active');
            if (targetPane) {
                history.replaceState(null, '', `#${tab.dataset.tab}`);
                targetPane.setAttribute('tabindex', '-1');
                targetPane.focus({ preventScroll: true });
            }

            if (tab.dataset.tab === 'users') loadUsers();
            if (tab.dataset.tab === 'matches') {
                loadMatches();
                loadPlayerReports();
            }
            if (tab.dataset.tab === 'feedback') loadProfileFeedback();
            if (tab.dataset.tab === 'broadcast') loadBroadcastContent();
            if (tab.dataset.tab === 'tournaments') loadTournaments();
            if (tab.dataset.tab === 'clubs') {
                loadClubs();
                loadAdminClans();
            }
            if (tab.dataset.tab === 'seasons') loadSeasons();
            if (tab.dataset.tab === 'bracket') loadBracket();
        });
    });

    const openAdminTab = (name) => document.querySelector(`.admin-tab[data-tab="${name}"]`)?.click();
    document.getElementById('btn-goto-tournaments')?.addEventListener('click', () => openAdminTab('tournaments'));
    document.getElementById('btn-quick-clubs')?.addEventListener('click', () => openAdminTab('clubs'));
    document.getElementById('btn-goto-bracket')?.addEventListener('click', () => openAdminTab('bracket'));

    // Let operators jump between work areas without leaving the keyboard.
    document.addEventListener('keydown', (event) => {
        if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        const target = event.target;
        if (target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
        const tab = document.querySelector(`.admin-tab[data-tab="${['overview', 'users', 'matches', 'feedback', 'tournaments', 'bracket', 'clubs', 'seasons', 'broadcast'][Number(event.key) - 1] || ''}"]`);
        if (tab) {
            event.preventDefault();
            tab.click();
        }
    });

    // Shortcuts from overview cards
    document.getElementById('btn-goto-broadcast')?.addEventListener('click', () => {
        document.querySelector('.admin-tab[data-tab="broadcast"]')?.click();
    });
    document.getElementById('btn-goto-users')?.addEventListener('click', () => {
        document.querySelector('.admin-tab[data-tab="users"]')?.click();
    });
    document.getElementById('btn-goto-matches')?.addEventListener('click', () => {
        document.querySelector('.admin-tab[data-tab="matches"]')?.click();
    });

    // Load Overview Data
    const loadOverview = async () => {
        try {
            const data = await adminFetch('/api/admin/overview');
            const stats = data.stats;
            document.getElementById('stat-total-users').textContent = stats.totalUsers;
            document.getElementById('stat-verified-users').textContent = `${stats.verifiedUsers} verified accounts`;
            document.getElementById('stat-total-matches').textContent = stats.totalMatches;
            document.getElementById('stat-approved-matches').textContent = `${stats.approvedMatches} approved fixtures`;
            document.getElementById('stat-pending-reviews').textContent = stats.pendingReviews;

            if (stats.topPlayer) {
                document.getElementById('stat-top-player').textContent = stats.topPlayer.gamerTag;
                document.getElementById('stat-top-player-elo').textContent = `${stats.topPlayer.rating} XP · ${stats.topPlayer.wins} wins`;
            } else {
                document.getElementById('stat-top-player').textContent = '—';
                document.getElementById('stat-top-player-elo').textContent = 'No player data';
            }
        } catch (err) {
            console.error('Failed to load overview:', err);
        }
    };

    // Load Users
    const loadUsers = async () => {
        const tbody = document.getElementById('users-tbody');
        tbody.innerHTML = '<tr><td colspan="7" class="table-loading">Loading players from database…</td></tr>';
        try {
            const data = await adminFetch('/api/admin/users');
            cachedUsers = data.users || [];
            renderUsersTable();
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="7" class="table-error">Error loading players: ${err.message}</td></tr>`;
        }
    };

    const renderUsersTable = () => {
        const tbody = document.getElementById('users-tbody');
        const search = (document.getElementById('user-search-input')?.value || '').toLowerCase().trim();
        const roleFilter = document.getElementById('user-filter-role')?.value || 'all';
        const verifiedFilter = document.getElementById('user-filter-verified')?.value || 'all';

        const filtered = cachedUsers.filter((u) => {
            const matchSearch = (u.gamerTag || '').toLowerCase().includes(search) ||
                                (u.name || '').toLowerCase().includes(search);
            const matchRole = roleFilter === 'all' || u.role === roleFilter;
            const matchVerified = verifiedFilter === 'all' ||
                                  (verifiedFilter === 'verified' && u.verified) ||
                                  (verifiedFilter === 'unverified' && !u.verified);
            return matchSearch && matchRole && matchVerified;
        });

        if (filtered.length === 0) {
            tbody.innerHTML = '<tr><td colspan="7" class="table-empty">No players matched your filters.</td></tr>';
            return;
        }

        tbody.innerHTML = filtered.map((u) => `
            <tr>
                <td>
                    <div class="table-player-cell">
                        <span class="user-avatar-badge">${(u.gamerTag || 'P').charAt(0).toUpperCase()}</span>
                        <div>
                            <strong>${escapeHtml(u.gamerTag)}</strong>
                                <small>${escapeHtml(u.name)}</small>
                        </div>
                    </div>
                </td>
                <td><span class="text-email">Private</span></td>
                <td><strong class="user-elo-val">${u.rating.toLocaleString()}</strong></td>
                <td><span class="user-record-pill">${u.wins}W - ${u.draws}D - ${u.losses}L</span></td>
                <td>
                    <span class="status-badge ${u.verified ? 'badge-verified' : 'badge-unverified'}">
                        ${u.verified ? '✓ Verified' : 'Unverified'}
                    </span>
                </td>
                <td>
                    <span class="status-badge ${u.role === 'admin' ? 'badge-admin' : 'badge-user'}">
                        ${u.role === 'admin' ? '⚡ Admin' : 'Player'}
                    </span>
                </td>
                <td class="text-right">
                    <div class="row-actions">
                        <button type="button" class="btn-action edit" data-user-id="${encodeURIComponent(u.id)}" title="Edit Player">✏️ Edit</button>
                        <button type="button" class="btn-action password" data-user-id="${encodeURIComponent(u.id)}" data-player-tag="${escapeHtml(u.gamerTag)}" title="Set Password">🔑 Pass</button>
                        <button type="button" class="btn-action delete" data-user-id="${encodeURIComponent(u.id)}" data-player-tag="${escapeHtml(u.gamerTag)}" title="Delete Account">🗑️</button>
                    </div>
                </td>
            </tr>
        `).join('');
    };

    document.getElementById('user-search-input')?.addEventListener('input', renderUsersTable);
    document.getElementById('user-filter-role')?.addEventListener('change', renderUsersTable);
    document.getElementById('user-filter-verified')?.addEventListener('change', renderUsersTable);

    // Edit User Modal
    const modalEditUser = document.getElementById('modal-edit-user');
    const awardTypes = ['badge', 'cup', 'medal', 'champion', 'runner-up', 'golden-boot', 'playmaker', 'clean-sheet', 'mvp', 'hat-trick', 'unbeaten', 'centurion', 'iron-wall', 'comeback'];
    const awardThemes = ['gold', 'ice', 'violet', 'crimson', 'emerald', 'royal', 'neon', 'carbon'];
    const awardEffects = ['shine', 'pulse', 'sparkle', 'reveal'];
    const awardIcons = { badge: '✦', cup: '🏆', medal: '🏅', champion: '👑', 'runner-up': '🥈', 'golden-boot': '⚽', playmaker: '🎯', 'clean-sheet': '🧤', mvp: '⭐', 'hat-trick': '⚡', unbeaten: '🛡', centurion: '💯', 'iron-wall': '🧱', comeback: '↗' };
    Object.assign(awardIcons, { 'hat-trick': '⚡', unbeaten: '🛡', centurion: '💯', 'iron-wall': '🧱', comeback: '↗' });
    const renderAwardPreview = () => {
        const preview = document.getElementById('admin-award-preview');
        if (!preview) return;
        const type = document.getElementById('award-type-input').value;
        const theme = document.getElementById('award-theme-input').value;
        const effect = document.getElementById('award-effect-input').value;
        const title = document.getElementById('award-title-input').value.trim() || 'Season MVP';
        const pill = document.createElement('span');
        pill.className = `player-prize-pill prize-${type} prize-theme-${theme} prize-effect-${effect}`;
        const icon = document.createElement('span');
        icon.setAttribute('aria-hidden', 'true');
        icon.textContent = awardIcons[type] || '🏅';
        pill.append(icon, document.createTextNode(title));
        preview.replaceChildren(pill);
    };
    const renderEditUserAwards = () => {
        const list = document.getElementById('edit-user-awards-list');
        const count = document.getElementById('edit-user-award-count');
        const add = document.getElementById('edit-user-add-award');
        if (!list) return;
        if (count) count.textContent = `${editingAwards.length} / 20`;
        if (add) add.disabled = editingAwards.length >= 20;
        if (!editingAwards.length) { list.innerHTML = '<p>No prizes awarded yet.</p>'; return; }
        list.innerHTML = editingAwards.map((award) => {
            const type = awardTypes.includes(award.type) ? award.type : 'medal';
            const theme = awardThemes.includes(award.theme) ? award.theme : 'gold';
            const effect = awardEffects.includes(award.effect) ? award.effect : 'shine';
            return `<div class="admin-award-existing-item"><span class="player-prize-pill prize-${type} prize-theme-${theme} prize-effect-${effect}"><span aria-hidden="true">${awardIcons[type]}</span>${escapeHtml(award.title)}</span><button type="button" data-remove-award="${escapeHtml(award.id)}" aria-label="Remove ${escapeHtml(award.title)}">Remove</button></div>`;
        }).join('');
    };
    document.getElementById('users-tbody')?.addEventListener('click', (e) => {
        const btnEdit = e.target.closest('.btn-action.edit');
        const btnPass = e.target.closest('.btn-action.password');
        const btnDel = e.target.closest('.btn-action.delete');

        if (btnEdit) {
            const userId = decodeURIComponent(btnEdit.dataset.userId);
            const user = cachedUsers.find(u => u.id === userId);
            if (!user) return;

            document.getElementById('edit-user-original-id').value = user.id;
            document.getElementById('edit-user-tag').value = user.gamerTag;
            document.getElementById('edit-user-name').value = user.name;
            document.getElementById('edit-user-email').value = '';
            document.getElementById('edit-user-rating').value = user.rating;
            document.getElementById('edit-user-record').textContent = `${user.wins}W – ${user.draws}D – ${user.losses}L`;
            document.getElementById('edit-user-role').value = user.role || 'user';
            document.getElementById('edit-user-verified').value = String(user.verified);
            document.getElementById('edit-user-platform').value = user.platform || '';
            document.getElementById('edit-user-country').value = user.country || '';
            document.getElementById('edit-user-time-zone').value = user.timeZone || 'UTC';
            document.getElementById('edit-user-club-name').value = user.clubName || '';
            document.getElementById('edit-user-feedback').textContent = '';
            document.getElementById('edit-user-award-feedback').textContent = '';
            editingAwards = Array.isArray(user.awards) ? user.awards.map((award) => ({ ...award })) : [];
            renderEditUserAwards();
            renderAwardPreview();

            modalEditUser.showModal();
        }

        if (btnPass) {
            const userId = decodeURIComponent(btnPass.dataset.userId);
            const tag = btnPass.dataset.playerTag;
            const newPass = prompt(`Enter new password for player (${tag}):\n(Minimum 6 characters)`);
            if (newPass && newPass.length >= 6) {
                adminFetch(`/api/admin/users/${encodeURIComponent(userId)}/reset-password`, {
                    method: 'POST',
                    body: JSON.stringify({ newPassword: newPass })
                }).then(() => {
                    showToast(`Password updated for ${tag}`);
                }).catch(err => {
                    alert(`Error: ${err.message}`);
                });
            } else if (newPass !== null) {
                alert('Password must be at least 6 characters.');
            }
        }

        if (btnDel) {
            const userId = decodeURIComponent(btnDel.dataset.userId);
            const tag = btnDel.dataset.playerTag;
            if (confirm(`Are you sure you want to permanently delete player ${tag}?\nThis action cannot be undone.`)) {
                adminFetch(`/api/admin/users/${encodeURIComponent(userId)}`, {
                    method: 'DELETE'
                }).then(() => {
                    showToast(`Player ${tag} deleted.`);
                    loadUsers();
                    loadOverview();
                }).catch(err => {
                    alert(`Error: ${err.message}`);
                });
            }
        }
    });

    document.getElementById('edit-user-add-award')?.addEventListener('click', () => {
        const titleInput = document.getElementById('award-title-input');
        const title = titleInput.value.trim();
        const feedback = document.getElementById('edit-user-award-feedback');
        if (!title) { feedback.textContent = 'Add a prize name first.'; titleInput.focus(); return; }
        if (editingAwards.length >= 20) { feedback.textContent = 'This player already has the maximum of 20 prizes.'; return; }
        editingAwards.push({
            id: crypto.randomUUID(), title,
            type: document.getElementById('award-type-input').value,
            theme: document.getElementById('award-theme-input').value,
            effect: document.getElementById('award-effect-input').value
        });
        titleInput.value = '';
        feedback.textContent = `${title} added. Save player changes to publish the prize.`;
        renderEditUserAwards();
        renderAwardPreview();
        titleInput.focus();
    });
    ['award-title-input', 'award-type-input', 'award-theme-input', 'award-effect-input'].forEach((id) => {
        const control = document.getElementById(id);
        control?.addEventListener(control.tagName === 'INPUT' ? 'input' : 'change', renderAwardPreview);
    });
    document.getElementById('edit-user-awards-list')?.addEventListener('click', (event) => {
        const remove = event.target.closest('[data-remove-award]');
        if (!remove) return;
        editingAwards = editingAwards.filter((award) => award.id !== remove.dataset.removeAward);
        document.getElementById('edit-user-award-feedback').textContent = 'Prize removed. Save player changes to publish the update.';
        renderEditUserAwards();
    });

    // Form: Edit User Submit
    document.getElementById('form-edit-user')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const submitButton = e.submitter || e.currentTarget.querySelector('[type="submit"]');
        if (submitButton?.disabled) return;
        if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Saving…'; }
        const originalUserId = document.getElementById('edit-user-original-id').value;
        const feedback = document.getElementById('edit-user-feedback');
        feedback.textContent = 'Saving changes live…';
        feedback.className = 'modal-feedback';

        const updatedData = {
            gamerTag: document.getElementById('edit-user-tag').value.trim(),
            name: document.getElementById('edit-user-name').value.trim(),
            email: document.getElementById('edit-user-email').value.trim() || undefined,
            rating: Number(document.getElementById('edit-user-rating').value),
            role: document.getElementById('edit-user-role').value,
            verified: document.getElementById('edit-user-verified').value === 'true',
            platform: document.getElementById('edit-user-platform').value,
            country: document.getElementById('edit-user-country').value.trim(),
            timeZone: document.getElementById('edit-user-time-zone').value.trim() || 'UTC',
            clubName: document.getElementById('edit-user-club-name').value.trim(),
            awards: editingAwards.map(({ id, awardedAt, type, title, theme, effect }) => ({ id, awardedAt, type, title, theme, effect }))
        };

        try {
            const res = await adminFetch(`/api/admin/users/${encodeURIComponent(originalUserId)}`, {
                method: 'PUT',
                body: JSON.stringify(updatedData)
            });
            showToast(res.message || 'Player updated live.');
            modalEditUser.close();
            loadUsers();
            loadOverview();
        } catch (err) {
            feedback.textContent = err.message;
            feedback.className = 'modal-feedback error';
        } finally {
            if (submitButton) { submitButton.disabled = false; submitButton.textContent = 'Save Changes Live'; }
        }
    });

    // Create User Modal
    const modalCreateUser = document.getElementById('modal-create-user');
    document.getElementById('btn-open-create-user')?.addEventListener('click', () => {
        document.getElementById('form-create-user').reset();
        document.getElementById('create-user-feedback').textContent = '';
        modalCreateUser.showModal();
    });
    document.getElementById('btn-quick-new-user')?.addEventListener('click', () => {
        document.getElementById('form-create-user').reset();
        modalCreateUser.showModal();
    });

    document.getElementById('form-create-user')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const submitButton = e.submitter || e.currentTarget.querySelector('[type="submit"]');
        if (submitButton?.disabled) return;
        if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Creating…'; }
        const feedback = document.getElementById('create-user-feedback');
        feedback.textContent = 'Creating account…';
        feedback.className = 'modal-feedback';

        const newUser = {
            gamerTag: document.getElementById('create-user-tag').value.trim(),
            name: document.getElementById('create-user-name').value.trim(),
            email: document.getElementById('create-user-email').value.trim(),
            password: document.getElementById('create-user-password').value,
            rating: Number(document.getElementById('create-user-rating').value),
            role: document.getElementById('create-user-role').value,
            verified: document.getElementById('create-user-verified').value === 'true'
        };

        try {
            const res = await adminFetch('/api/admin/users', {
                method: 'POST',
                body: JSON.stringify(newUser)
            });
            showToast(res.message || 'Player created.');
            modalCreateUser.close();
            loadUsers();
            loadOverview();
        } catch (err) {
            feedback.textContent = err.message;
            feedback.className = 'modal-feedback error';
        } finally {
            if (submitButton) { submitButton.disabled = false; submitButton.textContent = 'Create Account Live'; }
        }
    });

    // Close Modals
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
        btn.addEventListener('click', () => {
            btn.closest('dialog')?.close();
        });
    });

    // Load Matches
    let currentMatchStatusFilter = 'all';
    let currentEvidenceFilter = 'pending';
    let matchesLoadSequence = 0;
    const evidenceQuery = () => document.getElementById('evidence-search')?.value.trim().toLocaleLowerCase() || '';
    const renderEvidenceLibrary = (matches) => {
        const grid = document.getElementById('admin-evidence-grid');
        const count = document.getElementById('evidence-submission-count');
        if (!grid || !count) return;
        const submissions = matches.flatMap((match) => (match.reports || [])
            .filter((report) => report.hasEvidence && report.playerId)
            .map((report) => ({ match, report })));
        const pendingCount = submissions.filter(({ match }) => ['pending-owner', 'disputed', 'rejected'].includes(match.status)).length;
        count.textContent = `${pendingCount} needs review · ${submissions.length} total screenshot${submissions.length === 1 ? '' : 's'}`;
        const query = evidenceQuery();
        const filtered = submissions.filter(({ match, report }) => {
            const reviewable = ['pending-owner', 'disputed', 'rejected'].includes(match.status);
            const searchable = `${match.id} ${report.playerTag} ${match.challenger.gamerTag} ${match.opponent.gamerTag} ${report.challengerScore}-${report.opponentScore}`.toLocaleLowerCase();
            return (currentEvidenceFilter === 'all' || reviewable) && (!query || searchable.includes(query));
        });
        if (!filtered.length) {
            grid.innerHTML = `<div class="admin-evidence-empty"><span aria-hidden="true">⌕</span><strong>${submissions.length ? 'No screenshots match these filters' : 'No player screenshots yet'}</strong><p>${submissions.length ? 'Try another name or switch to all submissions.' : 'Player score screenshots will appear here once submitted.'}</p></div>`;
            return;
        }
        grid.innerHTML = filtered.map(({ match, report }) => {
            const statusLabel = match.status.replaceAll('-', ' ');
            const score = `${report.challengerScore} – ${report.opponentScore}`;
            const date = match.scheduledAt ? new Date(match.scheduledAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'Kick-off time unavailable';
            const evidenceUrl = `/api/admin/matches/${encodeURIComponent(match.id)}/evidence/${encodeURIComponent(report.playerId)}`;
            return `<article class="admin-evidence-card" data-evidence-card data-search-text="${escapeHtml(`${match.id} ${report.playerTag} ${score}`.toLocaleLowerCase())}">
                <div class="admin-evidence-card-top"><span class="admin-evidence-status status-${escapeHtml(match.status)}">${escapeHtml(statusLabel)}</span><span class="admin-evidence-competition">${escapeHtml((match.competition || 'open').toUpperCase())} · ${match.ranked ? 'Ranked' : 'Friendly'}</span></div>
                <div class="admin-evidence-match"><span>${escapeHtml(match.challenger.gamerTag)}</span><b>vs</b><span>${escapeHtml(match.opponent.gamerTag)}</span></div>
                <div class="admin-evidence-meta"><span>Match #${escapeHtml(match.id.slice(0, 10))}</span><time>${escapeHtml(date)}</time></div>
                <div class="admin-player-submission"><div class="admin-player-submission-heading"><div><small>PLAYER SUBMISSION</small><strong>${escapeHtml(report.playerTag || 'Player')}</strong></div><span class="admin-submitted-score">${escapeHtml(score)}</span></div>
                    <div class="admin-evidence-image-slot" data-evidence-slot><button type="button" class="admin-evidence-view" data-evidence-view data-evidence-url="${evidenceUrl}" aria-label="View ${escapeHtml(report.playerTag || 'player')} screenshot for match ${escapeHtml(match.id.slice(0, 10))}"><span class="admin-evidence-image-icon" aria-hidden="true">▧</span><span><strong>View submitted screenshot</strong><small>Private evidence · opens in this review card</small></span><span class="admin-evidence-view-arrow" aria-hidden="true">↗</span></button></div>
                </div>
            </article>`;
        }).join('');
    };

    const loadMatches = async () => {
        const tbody = document.getElementById('matches-tbody');
        const requestSequence = ++matchesLoadSequence;
        tbody.innerHTML = '<tr><td colspan="6" class="table-loading">Loading matches from database…</td></tr>';
        try {
            const data = await adminFetch('/api/admin/all-matches');
            if (requestSequence !== matchesLoadSequence) return;
            cachedMatches = data.matches || [];
            renderMatchesTable();
            renderEvidenceLibrary(cachedMatches);
        } catch (err) {
            if (requestSequence !== matchesLoadSequence) return;
            tbody.innerHTML = `<tr><td colspan="6" class="table-error">Error loading matches: ${err.message}</td></tr>`;
            const evidenceGrid = document.getElementById('admin-evidence-grid');
            if (evidenceGrid) evidenceGrid.innerHTML = `<div class="admin-evidence-empty"><strong>Could not load screenshot submissions</strong><p>${escapeHtml(err.message)}</p><button type="button" class="admin-action-btn secondary" id="retry-evidence-load">Retry loading matches</button></div>`;
        }
    };

    document.getElementById('evidence-search')?.addEventListener('input', () => renderEvidenceLibrary(cachedMatches));
    document.getElementById('evidence-review-filters')?.addEventListener('click', (event) => {
        const filter = event.target.closest('[data-evidence-filter]');
        if (!filter) return;
        currentEvidenceFilter = filter.dataset.evidenceFilter;
        document.querySelectorAll('#evidence-review-filters [data-evidence-filter]').forEach((button) => { button.classList.toggle('is-active', button === filter); button.setAttribute('aria-pressed', String(button === filter)); });
        renderEvidenceLibrary(cachedMatches);
    });
    document.getElementById('admin-evidence-grid')?.addEventListener('click', async (event) => {
        const retry = event.target.closest('#retry-evidence-load');
        if (retry) { retry.disabled = true; retry.textContent = 'Retrying…'; await loadMatches(); return; }
        const button = event.target.closest('[data-evidence-view]');
        if (!button) return;
        const slot = button.closest('[data-evidence-slot]');
        const currentImage = slot.querySelector('img');
        if (currentImage) { currentImage.remove(); button.hidden = false; button.querySelector('strong').textContent = 'View submitted screenshot'; return; }
        button.disabled = true; button.querySelector('strong').textContent = 'Loading private screenshot…';
        try {
            const response = await fetch(button.dataset.evidenceUrl, { credentials: 'same-origin', headers: { 'X-Admin-Key': currentAdminKey }, cache: 'no-store' });
            if (!response.ok) throw new Error(response.status === 404 ? 'This screenshot is no longer available.' : 'Could not load this screenshot. Check your admin access and retry.');
            const blob = await response.blob();
            if (!blob.type.startsWith('image/')) throw new Error('The evidence file is not a supported image.');
            const image = document.createElement('img'); image.className = 'admin-evidence-image'; image.alt = `Score screenshot submitted by ${button.getAttribute('aria-label').replace(/^View | screenshot.*$/g, '')}`;
            const imageUrl = URL.createObjectURL(blob); image.src = imageUrl;
            const hide = document.createElement('button'); hide.type = 'button'; hide.className = 'admin-evidence-hide'; hide.textContent = 'Hide screenshot'; hide.addEventListener('click', () => { URL.revokeObjectURL(imageUrl); image.remove(); hide.remove(); button.hidden = false; button.disabled = false; button.querySelector('strong').textContent = 'View submitted screenshot'; });
            slot.append(image, hide); button.hidden = true; button.disabled = false;
        } catch (error) { showToast(error.message, 'error'); button.disabled = false; button.querySelector('strong').textContent = 'Retry screenshot'; }
    });

    const renderMatchesTable = () => {
        const tbody = document.getElementById('matches-tbody');
        const filtered = cachedMatches.filter((m) => {
            if (currentMatchStatusFilter === 'all') return true;
            return m.status === currentMatchStatusFilter;
        });

        if (filtered.length === 0) {
            tbody.innerHTML = '<tr><td colspan="6" class="table-empty">No matches found with this status filter.</td></tr>';
            return;
        }

        tbody.innerHTML = filtered.map((m) => {
            const scoreText = m.scores
                ? `<strong>${m.scores.challenger} — ${m.scores.opponent}</strong>`
                : '<span class="text-muted">Not reported</span>';
            const compLabel = (m.competition || 'Cup').toUpperCase();
            const dateStr = m.scheduledAt ? new Date(m.scheduledAt).toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' }) : 'TBD';

            return `
                <tr>
                    <td>
                        <span class="comp-badge comp-${m.competition}">${compLabel}</span>
                        <small class="match-id-sub">#${m.id.slice(0, 10)}</small>
                    </td>
                    <td>
                        <div class="match-players-cell">
                            <strong>${escapeHtml(m.challenger.gamerTag)}</strong>
                            <span class="text-vs">vs</span>
                            <strong>${escapeHtml(m.opponent.gamerTag)}</strong>
                        </div>
                    </td>
                    <td><small>${dateStr}</small></td>
                    <td>${scoreText}</td>
                    <td><span class="match-status-pill status-${escapeHtml(m.status)}">${escapeHtml(String(m.status || 'unknown').replaceAll('-', ' '))}</span></td>
                    <td class="text-right">
                        <div class="row-actions">
                            <button type="button" class="btn-action edit" data-match-id="${m.id}" title="Edit / Settle Match">⚖️ Settle</button>
                            <button type="button" class="btn-action delete" data-match-id="${m.id}" title="Delete Match">🗑️</button>
                        </div>
                    </td>
                </tr>
            `;
        }).join('');
    };

    document.querySelectorAll('#match-status-tabs .filter-tab').forEach((tab) => {
        tab.setAttribute('aria-pressed', String(tab.classList.contains('is-active')));
        tab.addEventListener('click', () => {
            document.querySelectorAll('#match-status-tabs .filter-tab').forEach((t) => {
                t.classList.remove('is-active');
                t.setAttribute('aria-pressed', 'false');
            });
            tab.classList.add('is-active');
            tab.setAttribute('aria-pressed', 'true');
            currentMatchStatusFilter = tab.dataset.status;
            renderMatchesTable();
        });
    });

    // Edit Match Modal
    const modalEditMatch = document.getElementById('modal-edit-match');
    document.getElementById('matches-tbody')?.addEventListener('click', (e) => {
        const btnEdit = e.target.closest('.btn-action.edit');
        const btnDel = e.target.closest('.btn-action.delete');

        if (btnEdit) {
            const matchId = btnEdit.dataset.matchId;
            const match = cachedMatches.find(m => m.id === matchId);
            if (!match) return;

            document.getElementById('edit-match-id').value = match.id;
            document.getElementById('match-modal-participants').innerHTML = `
                <div class="modal-h2h-row">
                    <span>${escapeHtml(match.challenger.gamerTag)} (${match.challenger.rating} XP)</span>
                    <strong>VS</strong>
                    <span>${escapeHtml(match.opponent.gamerTag)} (${match.opponent.rating} XP)</span>
                </div>
            `;
            document.getElementById('edit-match-challenger-score').value = match.scores ? match.scores.challenger : 0;
            document.getElementById('edit-match-opponent-score').value = match.scores ? match.scores.opponent : 0;
            document.getElementById('edit-match-status').value = match.status;
            document.getElementById('edit-match-ranked').value = String(match.ranked !== false);
            document.getElementById('edit-match-note').value = match.reviewNote || '';
            document.getElementById('edit-match-feedback').textContent = '';

            modalEditMatch.showModal();
        }

        if (btnDel) {
            const matchId = btnDel.dataset.matchId;
            if (confirm(`Delete match fixture #${matchId}?`)) {
                adminFetch(`/api/admin/matches/${encodeURIComponent(matchId)}`, {
                    method: 'DELETE'
                }).then(() => {
                    showToast('Match deleted.');
                    loadMatches();
                    loadOverview();
                }).catch(err => {
                    alert(`Error: ${err.message}`);
                });
            }
        }
    });

    // Form: Edit Match Submit
    document.getElementById('form-edit-match')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const matchId = document.getElementById('edit-match-id').value;
        const feedback = document.getElementById('edit-match-feedback');
        const submitButton = e.submitter || e.currentTarget.querySelector('[type="submit"]');
        if (submitButton?.disabled) return;
        if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Saving…'; }
        feedback.textContent = 'Saving match decision…';
        feedback.className = 'modal-feedback';

        const challengerScore = Number(document.getElementById('edit-match-challenger-score').value);
        const opponentScore = Number(document.getElementById('edit-match-opponent-score').value);
        const status = document.getElementById('edit-match-status').value;
        const ranked = document.getElementById('edit-match-ranked').value === 'true';
        const note = document.getElementById('edit-match-note').value;

        try {
            let res;
            if (status === 'approved') {
                res = await adminFetch(`/api/admin/matches/${encodeURIComponent(matchId)}/force-approve`, {
                    method: 'POST',
                    body: JSON.stringify({ challengerScore, opponentScore, ranked, note })
                });
            } else {
                res = await adminFetch(`/api/admin/matches/${encodeURIComponent(matchId)}`, {
                    method: 'PUT',
                    body: JSON.stringify({ status, challengerScore, opponentScore, ranked, reviewNote: note })
                });
            }
            const updatedMatch = cachedMatches.find((match) => match.id === matchId);
            if (updatedMatch) {
                updatedMatch.status = status;
                updatedMatch.scores = { challenger: challengerScore, opponent: opponentScore };
                if (res.ratingChanges) updatedMatch.ratingChanges = res.ratingChanges;
            }
            renderMatchesTable();
            showToast(res.message || 'Match outcome recorded.');
            modalEditMatch.close();
            await Promise.all([loadMatches(), loadOverview()]);
        } catch (err) {
            feedback.textContent = err.message;
            feedback.className = 'modal-feedback error';
        } finally {
            if (submitButton) { submitButton.disabled = false; submitButton.textContent = 'Apply Changes & Settle'; }
        }
    });

    // Create Match Modal
    const modalCreateMatch = document.getElementById('modal-create-match');
    const openCreateMatchModal = () => {
        // Populate challenger and opponent selects with all available players
        const selectC = document.getElementById('create-match-challenger');
        const selectO = document.getElementById('create-match-opponent');
        selectC.innerHTML = '';
        selectO.innerHTML = '';

        cachedUsers.forEach((u) => {
            selectC.add(new Option(`${u.gamerTag} (${u.rating} XP)`, u.id));
            selectO.add(new Option(`${u.gamerTag} (${u.rating} XP)`, u.id));
        });
        if (cachedUsers.length > 1) {
            selectO.selectedIndex = 1;
        }

        // Default tomorrow
        const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
        document.getElementById('create-match-date').value = tomorrow.toISOString().slice(0, 16);
        document.getElementById('create-match-feedback').textContent = '';
        modalCreateMatch.showModal();
    };

    document.getElementById('btn-open-create-match')?.addEventListener('click', openCreateMatchModal);
    document.getElementById('btn-quick-new-match')?.addEventListener('click', openCreateMatchModal);

    document.getElementById('form-create-match')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const submitButton = e.submitter || e.currentTarget.querySelector('[type="submit"]');
        if (submitButton?.disabled) return;
        if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Scheduling…'; }
        const feedback = document.getElementById('create-match-feedback');
        feedback.textContent = 'Scheduling fixture…';

        const payload = {
            challengerId: document.getElementById('create-match-challenger').value,
            opponentId: document.getElementById('create-match-opponent').value,
            competition: document.getElementById('create-match-comp').value,
            scheduledAt: new Date(document.getElementById('create-match-date').value).toISOString(),
            ranked: document.getElementById('create-match-ranked').value === 'true'
        };

        try {
            const res = await adminFetch('/api/admin/matches', {
                method: 'POST',
                body: JSON.stringify(payload)
            });
            showToast(res.message || 'Match fixture scheduled live.');
            modalCreateMatch.close();
            loadMatches();
            loadOverview();
        } catch (err) {
            feedback.textContent = err.message;
            feedback.className = 'modal-feedback error';
        } finally {
            if (submitButton) { submitButton.disabled = false; submitButton.textContent = 'Schedule Match Live'; }
        }
    });

    // Recalculate Rankings
    document.getElementById('btn-recalculate-rankings')?.addEventListener('click', async () => {
        if (!confirm('Recalculate all player records and rankings?')) return;
        try {
            const res = await adminFetch('/api/admin/rankings/recalculate', { method: 'POST' });
            showToast(res.message || 'Rankings refreshed.');
            loadOverview();
        } catch (err) {
            alert(`Error: ${err.message}`);
        }
    });

    // Load Live Broadcast Banner
    const loadBroadcastContent = async () => {
        try {
            const data = await adminFetch('/api/admin/content');
            const ann = data.content?.announcement || {};
            document.getElementById('broadcast-active').checked = Boolean(ann.active);
            document.getElementById('broadcast-text').value = ann.text || '';
            document.getElementById('broadcast-link-text').value = ann.linkText || '';
            document.getElementById('broadcast-link-url').value = ann.linkUrl || '';

            const themeRadio = document.querySelector(`input[name="broadcast-theme"][value="${ann.type || 'gold'}"]`);
            if (themeRadio) themeRadio.checked = true;

            updateBroadcastPreview();
        } catch (err) {
            console.error('Failed to load broadcast content:', err);
        }
    };

    const updateBroadcastPreview = () => {
        const text = document.getElementById('broadcast-text').value || 'Live Announcement Preview';
        const linkText = document.getElementById('broadcast-link-text').value;
        const linkUrl = document.getElementById('broadcast-link-url').value;
        const active = document.getElementById('broadcast-active').checked;
        const theme = document.querySelector('input[name="broadcast-theme"]:checked')?.value || 'gold';

        const previewBar = document.getElementById('preview-bar');
        const previewText = document.getElementById('preview-text');
        const previewLink = document.getElementById('preview-link');

        if (!active) {
            previewBar.style.opacity = '0.35';
        } else {
            previewBar.style.opacity = '1';
        }

        previewBar.className = `site-announcement-bar announcement-${theme}`;
        previewText.textContent = text;
        if (linkText && linkUrl) {
            previewLink.hidden = false;
            previewLink.textContent = linkText;
            previewLink.href = linkUrl;
        } else {
            previewLink.hidden = true;
        }
    };

    document.getElementById('broadcast-active')?.addEventListener('change', updateBroadcastPreview);
    document.getElementById('broadcast-text')?.addEventListener('input', updateBroadcastPreview);
    document.getElementById('broadcast-link-text')?.addEventListener('input', updateBroadcastPreview);
    document.getElementById('broadcast-link-url')?.addEventListener('input', updateBroadcastPreview);
    document.querySelectorAll('input[name="broadcast-theme"]').forEach(r => r.addEventListener('change', updateBroadcastPreview));

    document.getElementById('broadcast-form')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const submitButton = e.submitter || e.currentTarget.querySelector('[type="submit"]');
        if (submitButton?.disabled) return;
        if (submitButton) { submitButton.disabled = true; submitButton.textContent = 'Publishing…'; }
        const feedback = document.getElementById('broadcast-feedback');
        feedback.className = 'form-feedback';
        feedback.textContent = 'Publishing sitewide banner live…';

        const payload = {
            active: document.getElementById('broadcast-active').checked,
            text: document.getElementById('broadcast-text').value.trim(),
            linkText: document.getElementById('broadcast-link-text').value.trim(),
            linkUrl: document.getElementById('broadcast-link-url').value.trim(),
            type: document.querySelector('input[name="broadcast-theme"]:checked')?.value || 'gold'
        };

        try {
            const res = await adminFetch('/api/admin/content/announcement', {
                method: 'PUT',
                body: JSON.stringify(payload)
            });
            feedback.textContent = '✓ Announcement published live across all pages!';
            showToast('Broadcast banner is now live sitewide!');
            loadAdminActivity();
        } catch (err) {
            feedback.textContent = `Error: ${err.message}`;
            feedback.className = 'form-feedback error';
        } finally {
            if (submitButton) { submitButton.disabled = false; submitButton.textContent = 'Publish Announcement Live →'; }
        }
    });

    // Tournaments Management
    const modalTournament = document.getElementById('modal-tournament');
    const syncFeaturedCupTitle = () => {
        const titleInput = document.getElementById('t-title');
        const featuredCupInput = document.getElementById('t-featured-cup');
        if (!titleInput || !featuredCupInput) return;
        titleInput.readOnly = featuredCupInput.checked;
        if (featuredCupInput.checked) titleInput.value = 'Tim League Cup 2026';
    };
    document.getElementById('t-featured-cup')?.addEventListener('change', syncFeaturedCupTitle);
    const syncTournamentPreview = () => {
        const value = (id, fallback) => document.getElementById(id)?.value.trim() || fallback;
        document.getElementById('t-preview-title').textContent = value('t-title', 'Your event title');
        document.getElementById('t-preview-status').textContent = value('t-status', 'Coming Soon');
        document.getElementById('t-preview-format').textContent = value('t-format', 'Format will appear here');
        const format = document.getElementById('t-format')?.value.trim();
        document.querySelectorAll('[data-format-template]').forEach((button) => {
            const template = tournamentFormatTemplates[button.dataset.formatTemplate];
            const selected = Boolean(template && format === template.format);
            button.setAttribute('aria-pressed', String(selected));
        });
        const localStart = document.getElementById('t-starts-at')?.value;
        const schedule = localStart ? new Date(localStart).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : value('t-dates', 'Schedule to be announced');
        document.getElementById('t-preview-meta').textContent = `${schedule} · ${value('t-slots', 'Unlimited places')}`;
    };
    document.getElementById('form-tournament')?.addEventListener('input', syncTournamentPreview);
    document.getElementById('form-tournament')?.addEventListener('change', syncTournamentPreview);
    const openTournamentEditor = (tournament) => {
        if (!tournament || !modalTournament) return;
        document.getElementById('modal-tournament-title').textContent = 'Edit Tournament';
        document.getElementById('tournament-edit-id').value = tournament.id;
        document.getElementById('tournament-event-starters').hidden = true;
        document.getElementById('t-title').value = tournament.title || '';
        document.getElementById('t-badge').value = tournament.badge || '';
        document.getElementById('t-kicker').value = tournament.kicker || '';
        document.getElementById('t-status').value = tournament.status || 'Coming Soon';
        document.getElementById('t-format').value = tournament.format || '';
        document.getElementById('t-slots').value = tournament.slots || '';
        document.getElementById('t-event-type').value = tournament.eventType || '';
        document.getElementById('t-platform').value = tournament.platform || '';
        document.getElementById('t-dates').value = tournament.dates || '';
        document.getElementById('t-starts-at').value = tournament.startsAt ? new Date(new Date(tournament.startsAt).getTime() - new Date(tournament.startsAt).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
        document.getElementById('t-prize').value = tournament.prizePool || '';
        document.getElementById('t-prize-details').value = tournament.prizeDetails || '';
        document.getElementById('t-min-elo').value = tournament.minXP ?? tournament.minElo ?? '';
        document.getElementById('t-max-elo').value = tournament.maxXP ?? tournament.maxElo ?? '';
        document.getElementById('t-entry-link').value = tournament.entryLink || '';
        document.getElementById('t-desc').value = tournament.desc || '';
        document.getElementById('t-rules').value = tournament.rules || '';
        document.getElementById('t-reg-open').checked = Boolean(tournament.registrationOpen);
        document.getElementById('t-checkin-open').checked = Boolean(tournament.checkInOpen);
        document.getElementById('t-published').checked = tournament.published !== false;
        document.getElementById('t-featured-cup').checked = Boolean(tournament.featuredCup);
        syncFeaturedCupTitle();
        document.getElementById('tournament-feedback').textContent = '';
        syncTournamentPreview();
        modalTournament.showModal();
    };

    const tournamentFormatTemplates = {
        knockout: {
            format: 'Single elimination · best-of-1',
            eventType: 'Knockout Cup',
            slots: '32 players',
            rules: 'Seed players by verified XP when registration closes. Each round is a single-elimination fixture and the winner advances. Agree on match settings, submit the score and screenshot, and follow the published no-show rules.'
        },
        groups: {
            format: 'Group stage + knockout playoffs',
            eventType: 'Groups + Knockout',
            slots: '16 players',
            rules: 'Split entrants into balanced groups. Each player meets every group opponent once; award 3 points for a win and 1 for a draw. The top two in each group advance to a single-elimination playoff. Break ties by goal difference, goals scored, then head-to-head.'
        },
        league: {
            format: 'Round-robin · one fixture per opponent',
            eventType: 'League Season',
            slots: '8 players',
            rules: 'Every player plays each other once. Award 3 points for a win and 1 for a draw. Rank by points, then goal difference, goals scored, and head-to-head. Publish fixture deadlines and rescheduling rules before registration.'
        },
        swiss: {
            format: 'Swiss rounds · pair by current record',
            eventType: 'Swiss Challenge',
            slots: '16 players',
            rules: 'Run a fixed number of rounds. After round one, pair players with similar records and avoid repeat matchups where possible. Award 3 points for a win and 1 for a draw; use strength of schedule, then goal difference as tie-breakers. No player is eliminated before the final round.'
        },
        ladder: {
            format: 'Open challenge ladder',
            eventType: 'Rivalry Ladder',
            slots: 'Open entry',
            rules: 'Players issue and accept challenges within the published rating window. Set a clear challenge limit and response deadline. Award ladder points for verified results; publish scoring, rematch, and inactivity rules before registration.'
        }
    };

    const tournamentEventStarters = {
        'midweek-blitz': {
            title: 'Midweek Blitz Cup',
            badge: 'BLITZ',
            kicker: 'One night. One champion.',
            eventType: 'Knockout Cup',
            format: '8-player single elimination · one evening',
            slots: '8 players',
            platform: 'Any platform',
            desc: 'A quick knockout event for players who want a short, high-energy competition. Register early and play your way to the final.',
            rules: 'Confirm the opponent and match window before each fixture. Winners advance, and each match must be reported with the required result evidence. Publish the exact start time, match length, and no-show deadline before opening registration.'
        },
        'rising-stars': {
            title: 'Rising Stars Cup',
            badge: 'RISE',
            kicker: 'A stage for the next challengers.',
            eventType: 'Rising Players Cup',
            format: '16-player XP-capped knockout',
            slots: '16 players',
            platform: 'Any platform',
            desc: 'A development-focused cup that gives newer and improving players a clear route into the knockout rounds.',
            rules: 'Set the XP eligibility range and seeding cutoff before registration opens. Use a single-elimination bracket; winners advance. Publish how disputed scores, no-shows, and result evidence are handled.'
        },
        'cross-platform': {
            title: 'Cross-Platform Showcase',
            badge: 'XPLAT',
            kicker: 'Different platforms. One stage.',
            eventType: 'Cross-Platform Showcase',
            format: 'Groups + knockout playoffs',
            slots: '16 players',
            platform: 'Any platform',
            desc: 'A multi-platform community event with group fixtures followed by a short playoff stage for the top finishers.',
            rules: 'Confirm platform compatibility and connection expectations before accepting entries. Organize balanced groups, publish the points and tie-break rules, and state how many players qualify for playoffs.'
        },
        'golden-boot': {
            title: 'Golden Boot Challenge',
            badge: 'GOALS',
            kicker: 'Score, verify, climb.',
            eventType: 'Golden Boot Challenge',
            format: 'Open-entry verified goals leaderboard',
            slots: 'Open entry',
            platform: 'Any platform',
            desc: 'A community scoring challenge where eligible, approved match results contribute to the event leaderboard.',
            rules: 'Define the event window and which approved matches count before registration opens. Use verified match scores only; publish the goal-scoring tie-breakers, match limit, and evidence requirements.'
        }
    };

    document.getElementById('tournament-event-starters')?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-event-starter]');
        const starter = button && tournamentEventStarters[button.dataset.eventStarter];
        if (!starter) return;
        const setValue = (id, value) => { document.getElementById(id).value = value; };
        setValue('t-title', starter.title);
        setValue('t-badge', starter.badge);
        setValue('t-kicker', starter.kicker);
        setValue('t-format', starter.format);
        setValue('t-slots', starter.slots);
        setValue('t-event-type', starter.eventType);
        setValue('t-platform', starter.platform);
        setValue('t-dates', '');
        setValue('t-starts-at', '');
        setValue('t-prize', '');
        setValue('t-prize-details', '');
        setValue('t-entry-link', '');
        setValue('t-desc', starter.desc);
        setValue('t-rules', starter.rules);
        setValue('t-min-elo', '');
        setValue('t-max-elo', '');
        setValue('t-status', 'Coming Soon');
        document.getElementById('t-reg-open').checked = false;
        document.getElementById('t-checkin-open').checked = false;
        document.getElementById('t-published').checked = false;
        document.getElementById('t-featured-cup').checked = false;
        syncFeaturedCupTitle();
        document.getElementById('tournament-feedback').textContent = 'Draft loaded. Add dates and prize details, then publish when ready.';
        syncTournamentPreview();
    });

    document.getElementById('tournament-format-presets')?.addEventListener('click', (event) => {
        const button = event.target.closest('[data-format-template]');
        const template = button && tournamentFormatTemplates[button.dataset.formatTemplate];
        if (!template) return;
        document.getElementById('t-format').value = template.format;
        document.getElementById('t-event-type').value = template.eventType;
        if (!document.getElementById('t-slots').value.trim()) {
            document.getElementById('t-slots').value = template.slots;
        }
        const rules = document.getElementById('t-rules');
        if (!rules.value.trim()) rules.value = template.rules;
        syncTournamentPreview();
    });

    const renderAdminCupConnection = () => {
        const cup = (cachedContent.tournaments || []).find((event) => event.featuredCup === true);
        const title = cup?.title || 'No League Cup event selected';
        const description = cup
            ? `${cup.published === false ? 'Draft · not visible to players' : 'Published'} · ${cup.status || 'Coming Soon'} · ${cup.format || 'Format to be announced'} · ${cup.dates || 'Schedule to be announced'}`
            : 'Edit a tournament and mark it as the featured League Cup to connect its registration details and bracket.';
        const connectionTitle = document.getElementById('admin-cup-connection-title');
        const connectionDescription = document.getElementById('admin-cup-connection-description');
        const bracketTitle = document.getElementById('admin-bracket-cup-title');
        const bracketDescription = document.getElementById('admin-bracket-cup-description');
        if (connectionTitle) connectionTitle.textContent = title;
        if (connectionDescription) connectionDescription.textContent = description;
        if (bracketTitle) bracketTitle.textContent = title;
        if (bracketDescription) {
            bracketDescription.textContent = !cup
                ? description
                : cup.published === false
                ? 'This event is still a draft. Publish it from Tournaments & Events before players can see its registration details.'
                : 'This event’s registration details and official bracket appear on the public Tournament Hub.';
        }
        const seedButton = document.getElementById('btn-reset-bracket-default');
        if (seedButton) seedButton.disabled = !cup;
    };

    document.getElementById('btn-tournaments-open-cup-bracket')?.addEventListener('click', () => openAdminTab('bracket'));
    document.getElementById('btn-bracket-manage-cup')?.addEventListener('click', () => {
        const cup = (cachedContent.tournaments || []).find((event) => event.featuredCup === true);
        openAdminTab('tournaments');
        if (cup) openTournamentEditor(cup);
    });

    const memberCompetitionsList = document.getElementById('admin-member-competitions-list');
    const renderMemberCompetitions = (events) => {
        if (!memberCompetitionsList) return;
        if (!events.length) {
            memberCompetitionsList.innerHTML = '<p class="table-loading">No member competitions have been submitted.</p>';
            return;
        }
        memberCompetitionsList.innerHTML = events.map((event) => {
            const settings = event.settings || {};
            const dateValue = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value : '';
            return `<form class="admin-member-competition-card" data-member-competition-id="${escapeHtml(event.id)}">
                <div class="admin-member-competition-top"><div><span class="admin-card-kicker">${escapeHtml(event.eventKind || 'tournament')} · ${Number(event.entrantCount || 0)} entrants</span><h4>${escapeHtml(event.title)}</h4><p>Organized by ${escapeHtml(event.organizer)} · ${escapeHtml(event.createdAt)}</p></div><span class="admin-member-review-status status-${escapeHtml(event.reviewStatus)}">${escapeHtml(event.reviewStatus)}</span></div>
                <div class="admin-member-edit-grid">
                    <label>Competition name<input name="title" maxlength="70" value="${escapeHtml(event.title)}" required></label>
                    <label>Type<select name="eventKind">${[['league','League'],['tournament','Tournament'],['cup','Cup'],['ladder','Ladder'],['community','Community event'],['custom','Custom']].map(([value,label]) => `<option value="${value}" ${event.eventKind === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
                    <label>Format<input name="format" maxlength="80" value="${escapeHtml(event.format)}" required></label>
                    <label>Platform<input name="platform" maxlength="80" value="${escapeHtml(event.platform)}"></label>
                    <label>Player limit<input name="playerLimit" type="number" min="2" max="128" value="${Number(event.playerLimit) || 2}" required></label>
                    <label>Start date<input name="startsAt" type="date" value="${dateValue(event.startsAt)}"></label>
                    <label>Registration deadline<input name="registrationDeadline" type="date" value="${dateValue(event.registrationDeadline)}"></label>
                    <label>Prize / reward<input name="prize" maxlength="120" value="${escapeHtml(event.prize)}"></label>
                    <label>Legs per tie<input name="legs" type="number" min="1" max="2" value="${Number(settings.legs) || 1}"></label>
                    <label>Group count<input name="groupCount" type="number" min="2" max="16" value="${Number(settings.groupCount) || 4}"></label>
                    <label>Qualifiers per group<input name="qualifiers" type="number" min="1" max="8" value="${Number(settings.qualifiers) || 2}"></label>
                    <label>Match length (minutes)<input name="matchLength" type="number" min="6" max="30" value="${Number(settings.matchLength) || 10}"></label>
                    <label>Win points<input name="pointsWin" type="number" min="0" max="10" value="${Number(settings.pointsWin ?? 3)}"></label>
                    <label>Draw points<input name="pointsDraw" type="number" min="0" max="10" value="${Number(settings.pointsDraw ?? 1)}"></label>
                    <label>Loss points<input name="pointsLoss" type="number" min="0" max="10" value="${Number(settings.pointsLoss ?? 0)}"></label>
                    <label class="admin-member-wide">Tie-break order<input name="tieBreakers" maxlength="200" value="${escapeHtml(settings.tieBreakers || 'Points, goal difference, goals scored, head-to-head')}"></label>
                    <label class="admin-member-wide">Competition details<textarea name="details" maxlength="500" rows="2">${escapeHtml(event.details)}</textarea></label>
                    <label class="admin-member-wide">Rules<textarea name="rules" maxlength="3000" rows="3">${escapeHtml(event.rules)}</textarea></label>
                    <label class="admin-member-wide">Message to organizer<textarea name="adminNote" maxlength="500" rows="2">${escapeHtml(event.adminNote)}</textarea></label>
                    <label>Approval<select name="reviewStatus">${['pending','approved','paused','rejected'].map((status) => `<option value="${status}" ${event.reviewStatus === status ? 'selected' : ''}>${status}</option>`).join('')}</select></label>
                </div>
                <div class="admin-member-competition-actions">${event.reviewStatus === 'pending' ? '<button class="admin-action-btn primary" type="submit" name="quickStatus" value="approved">Approve &amp; publish</button>' : ''}<button class="admin-action-btn secondary" type="submit" name="quickStatus" value="paused">Pause event</button><button class="admin-action-btn secondary" type="submit">Save edits</button></div>
            </form>`;
        }).join('');
    };
    const loadMemberCompetitions = async () => {
        if (!memberCompetitionsList) return;
        memberCompetitionsList.innerHTML = '<p class="table-loading">Loading member submissions…</p>';
        try {
            const data = await adminFetch('/api/admin/member-tournaments');
            renderMemberCompetitions(data.tournaments || []);
        } catch (error) {
            memberCompetitionsList.innerHTML = `<p class="table-error">Member submissions could not load: ${escapeHtml(error.message)}</p>`;
        }
    };
    memberCompetitionsList?.addEventListener('submit', async (event) => {
        const form = event.target.closest('[data-member-competition-id]');
        if (!form) return;
        event.preventDefault();
        const submitter = event.submitter;
        const payload = Object.fromEntries(new FormData(form));
        if (submitter?.name === 'quickStatus') payload.reviewStatus = submitter.value;
        delete payload.quickStatus;
        payload.playerLimit = Number(payload.playerLimit);
        payload.settings = { legs: Number(payload.legs), groupCount: Number(payload.groupCount), qualifiers: Number(payload.qualifiers), matchLength: Number(payload.matchLength), pointsWin: Number(payload.pointsWin), pointsDraw: Number(payload.pointsDraw), pointsLoss: Number(payload.pointsLoss), tieBreakers: payload.tieBreakers };
        const button = submitter || form.querySelector('[type="submit"]');
        button.disabled = true;
        try {
            const result = await adminFetch(`/api/admin/member-tournaments/${encodeURIComponent(form.dataset.memberCompetitionId)}`, { method: 'PATCH', body: JSON.stringify(payload) });
            showToast(result.message || 'Member competition updated.');
            await loadMemberCompetitions();
        } catch (error) {
            showToast(error.message || 'Member competition could not be updated.', 'error');
            button.disabled = false;
        }
    });
    document.getElementById('admin-member-competitions-refresh')?.addEventListener('click', loadMemberCompetitions);

    const loadTournaments = async () => {
        const grid = document.getElementById('tournaments-cards-grid');
        if (!grid) return;
        grid.innerHTML = '<p class="table-loading">Loading tournament entries…</p>';
        try {
            const [tData, iData] = await Promise.all([
                adminFetch('/api/admin/content'),
                adminFetch('/api/admin/tournaments/interests').catch(() => ({ interestCounts: {} }))
            ]);
            await loadMemberCompetitions();

            const tournaments = tData.content?.tournaments || [];
            cachedContent.tournaments = tournaments;
            renderAdminCupConnection();
            const interests = iData.interestCounts || {};

            if (!tournaments.length) {
                grid.innerHTML = '<p class="table-loading" style="grid-column: 1/-1;">No tournaments added yet. Click "+ Add Tournament" to create one.</p>';
                return;
            }

            grid.innerHTML = tournaments.map((t) => {
                const interestCount = interests[t.id] || 0;
                const statusCls = t.status === 'Registration Open' ? 'open' : t.status === 'In Progress' ? 'live' : 'upcoming';
                const isPublished = t.published !== false;
                return `
                <div class="admin-event-card" data-tid="${escapeHtml(t.id)}">
                    <div class="event-card-header">
                        <span class="event-badge">${escapeHtml(t.badge || 'EVENT')}</span>
                        <span class="event-publication-tag ${isPublished ? 'is-published' : 'is-draft'}" style="padding:4px 8px; border-radius:999px; background:${isPublished ? 'rgba(86, 214, 154, 0.1)' : 'rgba(148, 163, 184, 0.1)'}; color:${isPublished ? '#86efac' : '#cbd5e1'}; font-size:0.65rem; font-weight:800;">${isPublished ? 'Published' : 'Draft'}</span>
                        <span class="event-status-tag status-${statusCls}">${escapeHtml(t.status || 'Coming Soon')}</span>
                    </div>
                    <h3>${escapeHtml(t.title)}</h3>
                    <p class="event-desc">${t.kicker ? `<em>${escapeHtml(t.kicker)}</em><br>` : ''}${escapeHtml(t.desc || 'No description provided.')}</p>
                    <div class="event-details-grid">
                        <div><span>Format:</span> <strong>${escapeHtml(t.format || 'Not set')}</strong></div>
                        <div><span>Slots:</span> <strong>${escapeHtml(t.slots || 'Unlimited')}</strong></div>
                        <div><span>Dates:</span> <strong>${escapeHtml(t.dates || 'Not set')}</strong></div>
                        ${t.eventType ? `<div><span>Event type:</span> <strong>${escapeHtml(t.eventType)}</strong></div>` : ''}
                        ${t.platform ? `<div><span>Platform:</span> <strong>${escapeHtml(t.platform)}</strong></div>` : ''}
                        <div><span>Registered:</span> <strong style="color: #f4b72f;">★ ${interestCount} players</strong></div>
                        ${t.featuredCup ? '<div><span>Public page:</span> <strong>League Cup</strong></div>' : ''}
                        ${t.prizePool ? `<div><span>Prize:</span> <strong>${escapeHtml(t.prizePool)}</strong></div>` : ''}
                        ${(t.minXP ?? t.minElo) != null || (t.maxXP ?? t.maxElo) != null ? `<div><span>XP Req:</span> <strong>${(t.minXP ?? t.minElo) != null ? escapeHtml(t.minXP ?? t.minElo) + '+' : 'Any'} ${(t.maxXP ?? t.maxElo) != null ? 'to ' + escapeHtml(t.maxXP ?? t.maxElo) : ''}</strong></div>` : ''}
                    </div>
                    <div class="event-actions">
                        <button type="button" class="btn-action edit" data-edit-tourn="${escapeHtml(t.id)}">Edit</button>
                        <button type="button" class="btn-action" data-duplicate-tourn="${escapeHtml(t.id)}">Duplicate</button>
                        <button type="button" class="btn-action" data-roster-tourn="${escapeHtml(t.id)}" style="background: rgba(244, 183, 47, 0.12); color: #f4b72f; border-color: rgba(244, 183, 47, 0.3);">Roster (${interestCount})</button>
                        ${t.featuredCup ? '<button type="button" class="btn-action edit" data-open-cup-bracket>Manage Cup bracket</button>' : ''}
                        <button type="button" class="btn-action toggle-reg" data-toggle-reg="${escapeHtml(t.id)}" data-current="${Boolean(t.registrationOpen)}" ${!isPublished ? 'disabled title="Publish this event before opening registration."' : ''}>${t.registrationOpen ? 'Close registration' : isPublished ? 'Open registration' : 'Publish to open registration'}</button>
                        <button type="button" class="btn-action delete" data-delete-tourn="${escapeHtml(t.id)}">Remove</button>
                    </div>
                </div>
            `;
            }).join('');
        } catch (err) {
            grid.innerHTML = `<p class="table-error">Error loading tournaments: ${err.message}</p>`;
        }
    };

    // Open Tournament Roster / Participants Modal
    const modalTournamentRoster = document.getElementById('modal-tournament-roster');
    let currentRosterTournId = null;

    const openTournamentRoster = async (tid) => {
        currentRosterTournId = tid;
        const t = (cachedContent.tournaments || []).find(item => item.id === tid);
        if (!t || !modalTournamentRoster) return;

        document.getElementById('roster-tournament-title').textContent = `${t.title} — Competitors`;
        document.getElementById('roster-tournament-subtitle').textContent = `Format: ${t.format} · Schedule: ${t.dates || 'TBC'}`;
        const tbody = document.getElementById('roster-tbody');
        tbody.innerHTML = '<tr><td colspan="7" class="table-loading">Loading registered players…</td></tr>';
        modalTournamentRoster.showModal();

        try {
            const data = await adminFetch(`/api/admin/tournaments/${encodeURIComponent(tid)}/participants`);
            const participants = data.participants || [];

            if (!participants.length) {
                tbody.innerHTML = '<tr><td colspan="7" style="text-align:center; padding: 25px; color: #94a3b8;">No registered players yet for this event.</td></tr>';
                return;
            }

            tbody.innerHTML = participants.map((p, idx) => `
                <tr>
                    <td><strong style="color: ${idx < 3 ? '#f4b72f' : '#94a3b8'};">#${idx + 1}</strong></td>
                    <td><strong>${escapeHtml(p.gamerTag)}</strong> <small style="color: #64748b;">(${escapeHtml(p.name)})</small></td>
                    <td><small style="color: #cbd5e1;">Private</small></td>
                    <td><strong class="user-elo-val">${p.rating.toLocaleString()}</strong></td>
                    <td><small>${p.wins}W–${p.draws}D–${p.losses}L</small></td>
                    <td><small>${p.checkedInAt ? `Checked in ${escapeHtml(new Date(p.checkedInAt).toLocaleString())}` : 'Not checked in'}</small></td>
                    <td class="text-right">
                        <button type="button" class="btn-action delete" data-remove-player="${encodeURIComponent(p.id)}" data-player-tag="${escapeHtml(p.gamerTag)}" style="padding: 4px 8px; font-size: 0.72rem;">Remove</button>
                    </td>
                </tr>
            `).join('');
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="7" class="table-error">Error loading roster: ${err.message}</td></tr>`;
        }
    };

    // Handle Kick Player from Roster
    document.getElementById('roster-tbody')?.addEventListener('click', async (e) => {
        const btn = e.target.closest('[data-remove-player]');
        if (!btn || !currentRosterTournId) return;

        const userId = decodeURIComponent(btn.dataset.removePlayer);
        const tag = btn.dataset.playerTag;

        if (confirm(`Remove player "${tag}" from this tournament?`)) {
            try {
                const res = await adminFetch(`/api/admin/tournaments/${encodeURIComponent(currentRosterTournId)}/participants/${encodeURIComponent(userId)}`, {
                    method: 'DELETE'
                });
                showToast(res.message || 'Player removed from roster.');
                openTournamentRoster(currentRosterTournId);
                loadTournaments();
                loadAdminActivity();
            } catch (err) {
                alert(`Error: ${err.message}`);
            }
        }
    });

    // Open Add Tournament Modal
    document.getElementById('btn-add-tournament')?.addEventListener('click', () => {
        if (!modalTournament) return;
        document.getElementById('modal-tournament-title').textContent = 'Add Tournament';
        document.getElementById('tournament-edit-id').value = '';
        document.getElementById('tournament-event-starters').hidden = false;
        document.getElementById('form-tournament').reset();
        syncFeaturedCupTitle();
        document.getElementById('tournament-feedback').textContent = '';
        syncTournamentPreview();
        modalTournament.showModal();
    });

    // Handle Edit / Toggle / Delete from Grid
    document.getElementById('tournaments-cards-grid')?.addEventListener('click', async (e) => {
        const btnEdit = e.target.closest('[data-edit-tourn]');
        const btnDuplicate = e.target.closest('[data-duplicate-tourn]');
        const btnDel = e.target.closest('[data-delete-tourn]');
        const btnToggle = e.target.closest('[data-toggle-reg]');
        const btnRoster = e.target.closest('[data-roster-tourn]');
        const btnOpenCupBracket = e.target.closest('[data-open-cup-bracket]');

        if (btnOpenCupBracket) {
            openAdminTab('bracket');
            return;
        }
        if (btnDuplicate) {
            const t = (cachedContent.tournaments || []).find(item => item.id === btnDuplicate.dataset.duplicateTourn);
            const form = document.getElementById('form-tournament');
            if (!t || !modalTournament || !form) return;

            form.reset();
            document.getElementById('modal-tournament-title').textContent = 'Duplicate Tournament';
            document.getElementById('tournament-edit-id').value = '';
            document.getElementById('tournament-event-starters').hidden = false;
            document.getElementById('t-title').value = `${String(t.title || 'Tournament').slice(0, 72)} - Copy`;
            document.getElementById('t-badge').value = t.badge || '';
            document.getElementById('t-kicker').value = '';
            document.getElementById('t-status').value = 'Coming Soon';
            document.getElementById('t-format').value = t.format || '';
            document.getElementById('t-slots').value = t.slots || '';
            document.getElementById('t-event-type').value = t.eventType || '';
            document.getElementById('t-platform').value = t.platform || '';
            document.getElementById('t-dates').value = '';
            document.getElementById('t-starts-at').value = '';
            document.getElementById('t-prize').value = '';
            document.getElementById('t-prize-details').value = '';
            document.getElementById('t-min-elo').value = t.minXP ?? t.minElo ?? '';
            document.getElementById('t-max-elo').value = t.maxXP ?? t.maxElo ?? '';
            document.getElementById('t-entry-link').value = '';
            document.getElementById('t-desc').value = '';
            document.getElementById('t-rules').value = '';
            document.getElementById('t-reg-open').checked = false;
            document.getElementById('t-checkin-open').checked = false;
            document.getElementById('t-published').checked = false;
            document.getElementById('t-featured-cup').checked = false;
            syncFeaturedCupTitle();
            document.getElementById('tournament-feedback').textContent = 'Format, capacity, and XP limits were copied. Add the event-specific details before saving.';
            syncTournamentPreview();
        modalTournament.showModal();
            return;
        }

        if (btnRoster) {
            openTournamentRoster(btnRoster.dataset.rosterTourn);
            return;
        }

        if (btnEdit) {
            const tid = btnEdit.dataset.editTourn;
            const t = (cachedContent.tournaments || []).find(item => item.id === tid);
            if (!t) return;
            openTournamentEditor(t);
        }

        if (btnToggle) {
            const tid = btnToggle.dataset.toggleReg;
            const current = btnToggle.dataset.current === 'true';
            const newStatus = !current ? 'Registration Open' : 'Coming Soon';
            try {
                await adminFetch(`/api/admin/tournaments/${encodeURIComponent(tid)}`, {
                    method: 'PUT',
                    body: JSON.stringify({ registrationOpen: !current, status: newStatus })
                });
                showToast(`Registration ${!current ? 'opened' : 'closed'}!`);
                loadTournaments();
                loadAdminActivity();
            } catch (err) {
                alert(`Error toggling registration: ${err.message}`);
            }
        }

        if (btnDel) {
            const tid = btnDel.dataset.deleteTourn;
            if (confirm('Delete this tournament event?')) {
                try {
                    await adminFetch(`/api/admin/tournaments/${encodeURIComponent(tid)}`, {
                        method: 'DELETE'
                    });
                    showToast('Tournament deleted.');
                    loadTournaments();
                    loadAdminActivity();
                } catch (err) {
                    alert(`Error: ${err.message}`);
                }
            }
        }
    });

    // Submit Tournament Form
    document.getElementById('form-tournament')?.addEventListener('submit', async (e) => {
        e.preventDefault();
        const editId = document.getElementById('tournament-edit-id').value;
        const feedback = document.getElementById('tournament-feedback');
        const submitButton = document.getElementById('tournament-submit-btn');
        submitButton.disabled = true;
        submitButton.textContent = 'Saving…';
        feedback.textContent = 'Saving tournament…';
        feedback.className = 'modal-feedback';

        const payload = {
            title: document.getElementById('t-title').value.trim(),
            badge: document.getElementById('t-badge').value.trim(),
            kicker: document.getElementById('t-kicker').value.trim(),
            status: document.getElementById('t-status').value,
            format: document.getElementById('t-format').value.trim(),
            slots: document.getElementById('t-slots').value.trim(),
            eventType: document.getElementById('t-event-type').value.trim(),
            platform: document.getElementById('t-platform').value.trim(),
            dates: document.getElementById('t-dates').value.trim(),
            startsAt: document.getElementById('t-starts-at').value ? new Date(document.getElementById('t-starts-at').value).toISOString() : null,
            prizePool: document.getElementById('t-prize').value.trim(),
            prizeDetails: document.getElementById('t-prize-details').value.trim(),
            minXP: document.getElementById('t-min-elo').value ? Number(document.getElementById('t-min-elo').value) : null,
            maxXP: document.getElementById('t-max-elo').value ? Number(document.getElementById('t-max-elo').value) : null,
            entryLink: document.getElementById('t-entry-link').value.trim(),
            desc: document.getElementById('t-desc').value.trim(),
            rules: document.getElementById('t-rules').value.trim(),
            registrationOpen: document.getElementById('t-reg-open').checked ||
                document.getElementById('t-status').value === 'Registration Open',
            checkInOpen: document.getElementById('t-checkin-open').checked,
            published: document.getElementById('t-published').checked,
            featuredCup: document.getElementById('t-featured-cup').checked
        };

        try {
            const url = editId ? `/api/admin/tournaments/${encodeURIComponent(editId)}` : '/api/admin/tournaments';
            const method = editId ? 'PUT' : 'POST';
            const res = await adminFetch(url, {
                method,
                body: JSON.stringify(payload)
            });
            showToast(res.message || 'Tournament saved!');
            modalTournament.close();
            loadTournaments();
            loadAdminActivity();
        } catch (err) {
            feedback.textContent = err.message;
            feedback.className = 'modal-feedback error';
        } finally {
            submitButton.disabled = false;
            submitButton.textContent = 'Save Tournament';
        }
    });

    const adminClansList = document.getElementById('admin-clans-list');
    const loadAdminClans = async () => {
        if (!adminClansList) return;
        adminClansList.innerHTML = '<p class="table-loading">Loading clans…</p>';
        try {
            const data = await adminFetch('/api/admin/clans');
            const clans = data.clans || [];
            adminClansList.innerHTML = clans.length ? clans.map((clan) => `<form class="admin-member-competition-card admin-clan-card" data-admin-clan-id="${escapeHtml(clan.id)}">
                <div class="admin-member-competition-top"><div><span class="admin-card-kicker">${Number(clan.memberCount || 0)} members · ${escapeHtml(clan.createdAt)}</span><h4>${escapeHtml(clan.name)} <small>[${escapeHtml(clan.tag)}]</small></h4></div><span class="admin-member-review-status status-${escapeHtml(clan.reviewStatus)}">${escapeHtml(clan.reviewStatus)}</span></div>
                <div class="admin-member-edit-grid">
                    <label>Clan name<input name="name" maxlength="40" value="${escapeHtml(clan.name)}" required></label>
                    <label>Clan tag<input name="tag" maxlength="8" value="${escapeHtml(clan.tag)}" required></label>
                    <label>Platform<input name="platform" maxlength="80" value="${escapeHtml(clan.platform)}"></label>
                    <label>Approval<select name="reviewStatus">${['pending','approved','paused','rejected'].map((status) => `<option value="${status}" ${clan.reviewStatus === status ? 'selected' : ''}>${status}</option>`).join('')}</select></label>
                    <label class="admin-member-wide">About<textarea name="about" maxlength="250" rows="2">${escapeHtml(clan.about)}</textarea></label>
                    <label class="admin-member-wide">Message to organizer<textarea name="adminNote" maxlength="500" rows="2">${escapeHtml(clan.adminNote)}</textarea></label>
                </div>
                <div class="admin-member-competition-actions">${clan.reviewStatus === 'pending' ? '<button class="admin-action-btn primary" type="submit" name="quickStatus" value="approved">Approve clan</button>' : ''}<button class="admin-action-btn secondary" type="submit" name="quickStatus" value="paused">Pause</button><button class="admin-action-btn secondary" type="submit">Save changes</button></div>
            </form>`).join('') : '<p class="table-loading">No clans have been submitted yet.</p>';
        } catch (error) { adminClansList.innerHTML = `<p class="table-error">Clans could not load: ${escapeHtml(error.message)}</p>`; }
    };
    adminClansList?.addEventListener('submit', async (event) => {
        const form = event.target.closest('[data-admin-clan-id]');
        if (!form) return;
        event.preventDefault();
        const submitter = event.submitter;
        const payload = Object.fromEntries(new FormData(form));
        if (submitter?.name === 'quickStatus') payload.reviewStatus = submitter.value;
        delete payload.quickStatus;
        const button = submitter || form.querySelector('[type="submit"]');
        button.disabled = true;
        try {
            const result = await adminFetch(`/api/admin/clans/${encodeURIComponent(form.dataset.adminClanId)}`, { method: 'PATCH', body: JSON.stringify(payload) });
            showToast(result.message || 'Clan updated.');
            await loadAdminClans();
        } catch (error) { showToast(error.message || 'Clan could not be updated.', 'error'); button.disabled = false; }
    });
    document.getElementById('admin-clans-refresh')?.addEventListener('click', loadAdminClans);
    if (new URLSearchParams(window.location.hash.slice(1)).get('tab') === 'clubs' || window.location.hash === '#clubs') loadAdminClans();

    // Club standings are derived from verified player profiles.
    const loadClubs = async () => {
        const tbody = document.getElementById('clubs-tbody');
        tbody.innerHTML = '<tr><td colspan="6" class="table-loading">Loading club standings from player records…</td></tr>';
        try {
            const data = await adminFetch('/api/site/clubs');
            const clubs = data.clubs || [];
            tbody.innerHTML = clubs.length ? clubs.map((club) => `
                <tr>
                    <td><strong>#${club.rank}</strong></td>
                    <td><strong>${escapeHtml(club.name)}</strong></td>
                    <td>${club.members}</td>
                    <td><strong class="user-elo-val">${Number(club.averageRating).toLocaleString()}</strong></td>
                    <td>${escapeHtml(club.record)}</td>
                    <td>${club.players.map(escapeHtml).join(', ')}</td>
                </tr>
            `).join('') : '<tr><td colspan="6" class="table-empty">No verified players have a club assignment. Assign a club in the player editor.</td></tr>';
        } catch (err) {
            tbody.innerHTML = `<tr><td colspan="6" class="table-error">Error: ${escapeHtml(err.message)}</td></tr>`;
        }
        await loadAdminClans();
    };

    document.getElementById('btn-clubs-goto-users')?.addEventListener('click', () => {
        document.querySelector('.admin-tab[data-tab="users"]')?.click();
    });

    // League Cup Bracket Master
    const loadBracket = async () => {
        const container = document.getElementById('admin-bracket-tree');
        container.innerHTML = '<p class="table-loading">Loading tournament bracket…</p>';
        try {
            const data = await adminFetch('/api/admin/content');
            const bracket = data.content?.bracket || {};
            cachedContent.bracket = bracket;
            cachedContent.tournaments = data.content?.tournaments || [];
            renderAdminCupConnection();
            renderAdminBracket();
        } catch (err) {
            container.innerHTML = `<p class="table-error">Error: ${err.message}</p>`;
        }
    };

    const renderAdminBracket = () => {
        const container = document.getElementById('admin-bracket-tree');
        const b = cachedContent.bracket || {};
        const legacy = Array.isArray(b.round1);
        const generic = Array.isArray(b.rounds);
        const rounds = generic
            ? b.rounds.map((round, index) => ({ ...round, key: `dynamic-${index}`, dynamicIndex: index }))
            : legacy
            ? [
                { key: 'round1', name: 'Round of 16', matches: b.round1 },
                { key: 'quarterFinals', name: 'Quarter-Finals', matches: b.quarterFinals || [] },
                { key: 'semiFinals', name: 'Semi-Finals', matches: b.semiFinals || [] },
                { key: 'finalMatch', name: 'Grand Final', matches: b.finalMatch ? [b.finalMatch] : [] }
            ]
            : [
                { key: 'round32', name: 'Round of 32', matches: b.round32 || [] },
                { key: 'round16', name: 'Round of 16', matches: b.round16 || [] },
                { key: 'quarterFinals', name: 'Quarter-Finals', matches: b.quarterFinals || [] },
                { key: 'semiFinals', name: 'Semi-Finals', matches: b.semiFinals || [] },
                { key: 'finalMatch', name: 'Grand Final', matches: b.finalMatch ? [b.finalMatch] : [] }
            ];
        if (!rounds.some((round) => round.matches.length)) {
            container.innerHTML = '<p class="table-loading">No Cup bracket is published yet. Select “Seed from registered players” to build one from the featured Cup roster.</p>';
            return;
        }
        container.innerHTML = `<div class="admin-bracket-grid">${rounds.map((round) => `
            <div class="bracket-col ${round.key === 'finalMatch' || round.dynamicIndex === rounds.length - 1 ? 'final-col' : ''}">
                <h4>${round.name} (${round.matches.length} match${round.matches.length === 1 ? '' : 'es'})</h4>
                ${round.matches.map((match, idx) => `
                    <div class="admin-bracket-card ${round.key === 'finalMatch' || round.dynamicIndex === rounds.length - 1 ? 'is-final' : ''} ${match.isBye ? 'is-bye' : ''}">
                        ${['p1', 'p2'].map((side) => {
                            const team = match[side] || 'TBD';
                            const selected = match.winner === team && team !== 'TBD';
                            return `<label class="bracket-team-option ${selected ? 'is-winner' : ''}">
                                <input type="radio" name="${round.key}-${idx}" value="${side}" data-bracket-round="${round.key}" data-bracket-index="${idx}" ${round.dynamicIndex !== undefined ? `data-bracket-round-index="${round.dynamicIndex}"` : ''} ${selected ? 'checked' : ''} ${team === 'TBD' || team === 'BYE' || match.p1 === 'TBD' || match.p2 === 'TBD' ? 'disabled' : ''}>
                                <span>${escapeHtml(team)}</span>
                            </label>`;
                        }).join('')}
                        ${match.isBye ? '<small class="bracket-bye-note">Automatic bye · advances to next round</small>' : ''}
                    </div>
                `).join('')}
                ${(round.key === 'finalMatch' || round.dynamicIndex === rounds.length - 1) && b.champion ? `<div class="admin-champ-box">🏆 CROWNED CHAMPION: <strong>${escapeHtml(b.champion)}</strong></div>` : ''}
            </div>
        `).join('')}</div>`;
    };

    document.getElementById('admin-bracket-tree')?.addEventListener('change', (e) => {
        const input = e.target;
        const b = cachedContent.bracket;
        if (!b) return;
        if (Array.isArray(b.rounds) && input.dataset.bracketRoundIndex !== undefined) {
            const roundIndex = Number(input.dataset.bracketRoundIndex);
            const matchIndex = Number(input.dataset.bracketIndex);
            const round = b.rounds[roundIndex];
            const match = round?.matches?.[matchIndex];
            if (!match) return;
            const previousWinner = match.winner;
            match.winner = match[input.value];
            if (roundIndex === b.rounds.length - 1) {
                b.champion = match.winner;
            } else {
                let advancingMatchIndex = matchIndex;
                let advancingWinner = match.winner;
                for (let nextRoundIndex = roundIndex + 1; nextRoundIndex < b.rounds.length; nextRoundIndex += 1) {
                    const nextMatchIndex = Math.floor(advancingMatchIndex / 2);
                    const nextSide = advancingMatchIndex % 2 === 0 ? 'p1' : 'p2';
                    const nextMatch = b.rounds[nextRoundIndex].matches[nextMatchIndex];
                    if (!nextMatch) break;
                    const oldAdvancingPlayer = nextMatch[nextSide];
                    nextMatch[nextSide] = advancingWinner || 'TBD';
                    if (oldAdvancingPlayer !== nextMatch[nextSide] && nextMatch.winner !== nextMatch.p1 && nextMatch.winner !== nextMatch.p2) nextMatch.winner = null;
                    if (oldAdvancingPlayer !== nextMatch[nextSide]) {
                        advancingWinner = nextMatch.winner || 'TBD';
                        advancingMatchIndex = nextMatchIndex;
                    } else break;
                }
                if (previousWinner !== match.winner) b.champion = null;
            }
            renderAdminBracket();
            return;
        }
        const legacy = Array.isArray(b.round1);
        const keys = legacy
            ? ['round1', 'quarterFinals', 'semiFinals', 'finalMatch']
            : ['round32', 'round16', 'quarterFinals', 'semiFinals', 'finalMatch'];
        const roundKey = input.dataset.bracketRound;
        const roundIndex = keys.indexOf(roundKey);
        if (roundIndex < 0) return;
        const matchIndex = Number(input.dataset.bracketIndex);
        const roundMatches = roundKey === 'finalMatch' ? [b.finalMatch] : b[roundKey];
        const match = roundMatches?.[matchIndex];
        if (!match) return;
        match.winner = match[input.value];
        if (roundKey === 'finalMatch') {
            b.champion = match.winner;
        } else {
            const nextKey = keys[roundIndex + 1];
            const nextIndex = Math.floor(matchIndex / 2);
            const nextSide = matchIndex % 2 === 0 ? 'p1' : 'p2';
            const nextMatch = nextKey === 'finalMatch' ? b.finalMatch : b[nextKey]?.[nextIndex];
            if (nextMatch) {
                nextMatch[nextSide] = match.winner;
                nextMatch.winner = null;
                for (let followingRound = roundIndex + 2; followingRound < keys.length; followingRound += 1) {
                    const followingKey = keys[followingRound];
                    const followingIndex = Math.floor(nextIndex / 2);
                    const followingSide = nextIndex % 2 === 0 ? 'p1' : 'p2';
                    const followingMatch = followingKey === 'finalMatch' ? b.finalMatch : b[followingKey]?.[followingIndex];
                    if (followingMatch) {
                        followingMatch[followingSide] = 'TBD';
                        followingMatch.winner = null;
                    }
                }
                b.champion = null;
            }
        }
        renderAdminBracket();
    });

    const buildSingleEliminationBracket = (players) => {
        const countInput = document.getElementById('bracket-entrant-count');
        const requested = countInput.value === '' ? players.length : Number(countInput.value);
        if (!Number.isInteger(requested) || requested < 2 || requested > 128) throw new Error('Choose a bracket size from 2 to 128 players.');
        if (requested > players.length) throw new Error(`Only ${players.length} players are currently registered for this event.`);
        const selectedPlayers = players.slice().sort((a, b) => Number(b.rating || 0) - Number(a.rating || 0) || String(a.gamerTag).localeCompare(String(b.gamerTag))).slice(0, requested);
        let size = 2; while (size < requested) size *= 2;
        let seedOrder = [1, 2];
        while (seedOrder.length < size) {
            const nextSize = seedOrder.length * 2;
            seedOrder = seedOrder.flatMap((seed) => [seed, nextSize + 1 - seed]);
        }
        const bySeed = new Map(selectedPlayers.map((player, index) => [index + 1, `#${index + 1} ${player.gamerTag}`]));
        const firstMatches = Array.from({ length: size / 2 }, (_, index) => {
            const p1 = bySeed.get(seedOrder[index * 2]) || 'BYE';
            const p2 = bySeed.get(seedOrder[index * 2 + 1]) || 'BYE';
            const isBye = p1 === 'BYE' || p2 === 'BYE';
            return { p1, p2, winner: isBye ? (p1 === 'BYE' ? p2 : p1) : null, isBye };
        });
        const rounds = [];
        let matches = firstMatches;
        let remainingSlots = size;
        while (remainingSlots >= 2) {
            const name = remainingSlots === 2 ? 'Grand Final' : remainingSlots === 4 ? 'Semi-Finals' : remainingSlots === 8 ? 'Quarter-Finals' : `Round of ${remainingSlots}`;
            rounds.push({ name, matches });
            if (matches.length === 1) break;
            const next = [];
            for (let index = 0; index < matches.length; index += 2) {
                next.push({ p1: matches[index].winner || 'TBD', p2: matches[index + 1].winner || 'TBD', winner: null });
            }
            matches = next; remainingSlots /= 2;
        }
        return { format: 'single-elimination', entrantCount: requested, rounds, champion: null, generatedAt: new Date().toISOString() };
    };

    document.getElementById('btn-reset-bracket-default')?.addEventListener('click', async () => {
        const cup = (cachedContent.tournaments || []).find((tournament) => tournament.featuredCup === true);
        if (!cup) {
            alert('Mark one event as the League Cup in Tournament Management before seeding the bracket.');
            return;
        }
        const existingBracketHasWinners = [
            ...(cachedContent.bracket?.rounds || []).flatMap((round) => round.matches || []),
            ...(cachedContent.bracket?.round32 || []),
            ...(cachedContent.bracket?.round16 || []),
            ...(cachedContent.bracket?.round1 || []),
            ...(cachedContent.bracket?.quarterFinals || []),
            ...(cachedContent.bracket?.semiFinals || []),
            ...(cachedContent.bracket?.finalMatch ? [cachedContent.bracket.finalMatch] : [])
        ].some((match) => match.winner && !match.isBye);
        if (existingBracketHasWinners && !confirm('Regenerating seeds clears all current bracket winners. Continue?')) return;
        try {
            const data = await adminFetch(`/api/admin/tournaments/${encodeURIComponent(cup.id)}/participants`);
            const players = (data.participants || []).slice(0, 128);
            document.getElementById('bracket-roster-count').textContent = `${data.participants?.length || 0} players registered. Leave the size blank to include everyone, or choose a smaller field.`;
            if (players.length < 2) throw new Error('At least two players must register before a knockout bracket can be built.');
            cachedContent.bracket = buildSingleEliminationBracket(players);
            renderAdminBracket();
            showToast(`Bracket built for ${cachedContent.bracket.entrantCount} players with automatic byes where needed.`);
        } catch (err) {
            alert(`Could not load the registered Cup players: ${err.message}`);
        }
    });

    document.getElementById('btn-save-bracket-live')?.addEventListener('click', async () => {
        try {
            await adminFetch('/api/admin/content/bracket', {
                method: 'PUT',
                body: JSON.stringify(cachedContent.bracket)
            });
            showToast('Bracket results saved and published to the Tournament Hub.');
        } catch (err) {
            alert(`Error: ${err.message}`);
        }
    });

    const loadAdminActivity = async () => {
        const list = document.getElementById('admin-activity-list');
        if (!list) return;
        try {
            const data = await adminFetch('/api/admin/activity?limit=30');
            list.innerHTML = data.activity?.length ? data.activity.map((entry) => `
                <li><span class="activity-action">${escapeHtml(entry.action)}</span><div><strong>${escapeHtml(entry.summary)}</strong><small>${escapeHtml(entry.entity)} · ${escapeHtml(entry.actor)} · ${escapeHtml(new Date(entry.createdAt).toLocaleString())}</small></div></li>
            `).join('') : '<li>No publishing changes recorded yet.</li>';
        } catch (error) {
            list.innerHTML = `<li class="activity-error">Could not load activity: ${escapeHtml(error.message)}</li>`;
        }
    };

    // Initial Data Load
    const loadInitialData = async () => {
        await Promise.all([loadOverview(), loadUsers(), loadAdminActivity()]);
    };

    // Restore the requested work area only after every lazy loader has been initialized.
    const activateRequestedTab = () => {
        const allowedTabs = ['overview', 'users', 'matches', 'feedback', 'broadcast', 'tournaments', 'clubs', 'seasons', 'bracket'];
        if (allowedTabs.includes(requestedInitialTab)) openAdminTab(requestedInitialTab);
    };

    // Run Auth Check on startup
    checkAdminSession();

})();

