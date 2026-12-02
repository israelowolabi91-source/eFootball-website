const communityRequest = async (url, options = {}) => {
	const headers = new Headers(options.headers || {});
	if (options.body && typeof options.body === 'string' && !headers.has('Content-Type')) {
		headers.set('Content-Type', 'application/json');
	}
	const response = await fetch(url, {
		...options,
		headers,
		credentials: 'same-origin',
		cache: 'no-store'
	});
	const result = await response.json().catch(() => ({}));
	if (!response.ok) throw new Error(result.message || `Community request failed (${response.status}).`);
	return result;
};

const communityNode = (tag, className = '', text = '') => {
	const element = document.createElement(tag);
	if (className) element.className = className;
	if (text) element.textContent = text;
	return element;
};

const communityTypeLabels = {
	news: 'eFootball news',
	discussion: 'Discussion',
	'looking-friendly': 'Looking for friendly',
	'looking-ranked': 'Looking for ranked'
};

const communityDate = (value) => {
	const date = new Date(value);
	return Number.isFinite(date.getTime())
		? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
		: 'Date unavailable';
};

const communityStatus = (element, message, isError = false) => {
	element.textContent = message;
	if (isError) element.dataset.error = 'true';
	else delete element.dataset.error;
};

const clipForm = document.querySelector('#community-clip-form');
const clipMatchSelect = document.querySelector('#clip-match');
const clipFileInput = document.querySelector('#clip-file');
const clipLinkInput = document.querySelector('#clip-link');
const clipStatus = document.querySelector('#community-clip-status');
const clipGallery = document.querySelector('#community-clip-gallery');
const postList = document.querySelector('#community-post-list');
const postComposerWrap = document.querySelector('#community-post-composer-wrap');
const postSignIn = document.querySelector('#community-post-signin');
const postForm = document.querySelector('#community-post-form');
const postStatus = document.querySelector('#community-post-status');
const postMessageInput = document.querySelector('#community-post-message');
const postImageInput = document.querySelector('#community-post-image');
const postImagePreview = document.querySelector('#community-image-preview');
const postCount = document.querySelector('#community-post-count');
const chatForm = document.querySelector('#community-chat-form');
const chatSignIn = document.querySelector('#community-chat-signin');
const chatMessages = document.querySelector('#community-chat-messages');
const chatMessageInput = document.querySelector('#community-chat-message');
const chatStatus = document.querySelector('#community-chat-status');
let currentCommunityUser = null;
let renderedChatIds = '';
let postImagePreviewUrl = null;

const loadCommunity = async () => {
	try {
		const result = await communityRequest('/api/site/community');
		renderCommunityClips(result.clips);
		renderCommunityPosts(result.posts);
	} catch (error) {
		clipGallery.replaceChildren(communityNode('p', 'community-empty-state', `Match clips could not load: ${error.message}`));
		postList.replaceChildren(communityNode('p', 'community-empty-state', `Community posts could not load: ${error.message}`));
	}
};

const renderCommunityClips = (clips) => {
	clipGallery.replaceChildren();
	if (!clips.length) {
		clipGallery.append(communityNode('p', 'community-empty-state', 'No match clips have been shared yet. Be the first to post a highlight from an approved match.'));
		return;
	}
	clips.forEach((clip) => {
		const card = communityNode('article', 'community-clip-card');
		const title = `${clip.match.challenger.gamerTag} ${clip.match.challengerScore} – ${clip.match.opponentScore} ${clip.match.opponent.gamerTag}`;
		if (clip.type === 'upload') {
			const video = communityNode('video');
			video.controls = true;
			video.preload = 'metadata';
			video.playsInline = true;
			video.src = clip.videoUrl;
			video.setAttribute('aria-label', `Match clip: ${title}`);
			card.append(video);
		} else {
			const link = communityNode('a', 'community-external-clip', '▶');
			link.href = clip.externalUrl;
			link.target = '_blank';
			link.rel = 'noopener noreferrer';
			link.setAttribute('aria-label', `Open match clip: ${title}`);
			card.append(link);
		}

		const meta = communityNode('div', 'community-clip-meta');
		meta.append(communityNode('h3', '', title));
		meta.append(communityNode('p', '', `${clip.match.ranked ? 'Ranked' : 'Friendly'} · Approved ${communityDate(clip.match.approvedAt)}`));
		const footer = communityNode('div', 'community-clip-footer');
		footer.append(communityNode('span', 'community-post-meta', `Shared by ${clip.uploader.gamerTag}`));
		if (clip.type === 'link') {
			const open = communityNode('a', '', 'Watch clip ↗');
			open.href = clip.externalUrl;
			open.target = '_blank';
			open.rel = 'noopener noreferrer';
			footer.append(open);
		}
		if (clip.canDelete) footer.append(makeCommunityDeleteButton(clip.isMine ? 'Remove clip' : 'Moderate clip', () => deleteCommunityClip(clip.id)));
		meta.append(footer);
		card.append(meta);
		clipGallery.append(card);
	});
};

const renderCommunityPosts = (posts) => {
	postList.replaceChildren();
	if (!posts.length) {
		postList.append(communityNode('p', 'community-empty-state', 'The feed is quiet for now. Share an eFootball update, start a discussion, or find your next opponent.'));
		return;
	}
	posts.forEach((post) => {
		const card = communityNode('article', 'community-post-card');
		const header = communityNode('header', 'community-post-header');
		const avatar = communityNode('span', 'community-post-avatar');
		if (post.author.avatarUrl) {
			const image = communityNode('img');
			image.src = post.author.avatarUrl;
			image.alt = '';
			image.loading = 'lazy';
			avatar.append(image);
		} else {
			avatar.textContent = (post.author.gamerTag || 'P').trim().slice(0, 1).toUpperCase();
		}
		const author = communityNode('div', 'community-post-author');
		author.append(communityNode('strong', '', post.author.gamerTag || 'Player'));
		author.append(communityNode('span', '', communityDate(post.createdAt)));
		const type = communityNode('span', 'community-post-kind', communityTypeLabels[post.type] || 'Community post');
		type.dataset.type = post.type;
		header.append(avatar, author, type);
		card.append(header);
		card.append(communityNode('p', 'community-post-message', post.message));
		if (post.imageUrl) {
			const image = communityNode('img', 'community-post-image');
			image.src = post.imageUrl;
			image.alt = `Image shared by ${post.author.gamerTag || 'a community member'}`;
			image.loading = 'lazy';
			card.append(image);
		}
		const footer = communityNode('div', 'community-post-footer');
		if (post.type === 'looking-friendly' || post.type === 'looking-ranked') {
			const challengeLink = communityNode('a', 'community-match-link', 'Open Match Centre →');
			challengeLink.href = post.author.id
				? `matches.html?challengePlayer=${encodeURIComponent(post.author.id)}`
				: 'matches.html#player-directory';
			footer.append(challengeLink);
		}
		if (post.canDelete) footer.append(makeCommunityDeleteButton(post.isMine ? 'Remove post' : 'Moderate post', () => deleteCommunityPost(post.id)));
		if (footer.childElementCount) card.append(footer);
		postList.append(card);
	});
};

const makeCommunityDeleteButton = (label, action) => {
	const button = communityNode('button', 'community-delete-button', label);
	button.type = 'button';
	button.addEventListener('click', action);
	return button;
};

const deleteCommunityClip = async (id) => {
	if (!window.confirm('Remove this clip from the Community?')) return;
	communityStatus(clipStatus, 'Removing your match clip…');
	try {
		await communityRequest(`/api/community/clips/${encodeURIComponent(id)}`, { method: 'DELETE' });
		await Promise.all([loadCommunity(), loadApprovedMatches()]);
		communityStatus(clipStatus, 'Match clip removed from the Community.');
	} catch (error) {
		communityStatus(clipStatus, error.message, true);
	}
};

const deleteCommunityPost = async (id) => {
	if (!window.confirm('Remove this community post?')) return;
	communityStatus(postStatus, 'Removing your post…');
	try {
		await communityRequest(`/api/community/posts/${encodeURIComponent(id)}`, { method: 'DELETE' });
		await loadCommunity();
		communityStatus(postStatus, 'Community post removed.');
	} catch (error) {
		communityStatus(postStatus, error.message, true);
	}
};

const deleteCommunityChatMessage = async (id) => {
	try {
		await communityRequest(`/api/community/chat/${encodeURIComponent(id)}`, { method: 'DELETE' });
		await loadCommunityChat();
	} catch (error) {
		communityStatus(chatStatus, error.message, true);
	}
};

const loadApprovedMatches = async () => {
	clipMatchSelect.replaceChildren();
	const placeholder = communityNode('option', '', 'Choose an approved match');
	placeholder.value = '';
	placeholder.selected = true;
	clipMatchSelect.append(placeholder);
	if (!currentCommunityUser) {
		placeholder.textContent = 'Sign in to load your approved matches';
		clipMatchSelect.disabled = true;
		return;
	}
	clipMatchSelect.disabled = true;
	try {
		const result = await communityRequest('/api/me/community/matches');
		if (!result.matches.length) {
			placeholder.textContent = 'No approved played matches available';
			return;
		}
		result.matches.forEach((match) => {
			const option = communityNode('option', '', `${match.challenger} ${match.challengerScore} – ${match.opponentScore} ${match.opponent} · ${match.ranked ? 'Ranked' : 'Friendly'}${match.clipId ? ' · clip already shared' : ''}`);
			option.value = match.id;
			option.disabled = Boolean(match.clipId);
			clipMatchSelect.append(option);
		});
	} catch (error) {
		placeholder.textContent = `Approved matches could not load: ${error.message}`;
	} finally {
		clipMatchSelect.disabled = ![...clipMatchSelect.options].some((option) => option.value && !option.disabled);
	}
};

const loadCommunityChat = async () => {
	try {
		const result = await communityRequest('/api/site/community/chat');
		const nextIds = result.messages.map((entry) => entry.id).join('|');
		if (nextIds === renderedChatIds) return;
		const shouldScrollToBottom = chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 36;
		chatMessages.replaceChildren();
		renderedChatIds = nextIds;
		if (!result.messages.length) {
			chatMessages.append(communityNode('p', 'community-empty-state', 'No messages yet. Say hello or find someone for a game.'));
			return;
		}
		result.messages.forEach((entry) => {
			const row = communityNode('article', 'community-chat-message');
			row.append(communityNode('strong', '', entry.sender.gamerTag || 'Player'));
			row.append(communityNode('p', '', entry.message));
			const time = communityNode('time', '', communityDate(entry.createdAt));
			time.dateTime = entry.createdAt;
			row.append(time);
			if (entry.canDelete) row.append(makeCommunityDeleteButton(entry.isMine ? 'Remove' : 'Moderate', () => deleteCommunityChatMessage(entry.id)));
			chatMessages.append(row);
		});
		if (shouldScrollToBottom) chatMessages.scrollTop = chatMessages.scrollHeight;
	} catch (error) {
		chatMessages.replaceChildren(communityNode('p', 'community-empty-state', `Lobby chat could not load: ${error.message}`));
	}
};

const setCommunitySession = async () => {
	try {
		const session = await communityRequest('/api/auth/session');
		currentCommunityUser = session.authenticated ? session : null;
	} catch {
		currentCommunityUser = null;
	}
	const signedIn = Boolean(currentCommunityUser);
	postComposerWrap.hidden = !signedIn;
	postSignIn.hidden = signedIn;
	chatForm.hidden = !signedIn;
	chatSignIn.hidden = signedIn;
	await loadApprovedMatches();
};

clipForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const file = clipFileInput.files?.[0];
	const url = clipLinkInput.value.trim();
	const matchId = clipMatchSelect.value;
	if (!matchId) return communityStatus(clipStatus, 'Choose one of your approved matches first.', true);
	if (Boolean(file) === Boolean(url)) return communityStatus(clipStatus, 'Choose either an MP4/WebM file or a video link.', true);
	if (file && file.size > 25 * 1024 * 1024) return communityStatus(clipStatus, 'Match clips must be 25 MB or smaller.', true);
	if (file && !['video/mp4', 'video/webm'].includes(file.type)) return communityStatus(clipStatus, 'Choose an MP4 or WebM video file.', true);

	const submit = clipForm.querySelector('button[type="submit"]');
	submit.disabled = true;
	communityStatus(clipStatus, 'Sharing your clip…');
	try {
		if (file) {
			await communityRequest(`/api/matches/${encodeURIComponent(matchId)}/community-clips`, {
				method: 'POST',
				headers: { 'Content-Type': file.type },
				body: file
			});
		} else {
			await communityRequest(`/api/matches/${encodeURIComponent(matchId)}/community-clips/link`, {
				method: 'POST',
				body: JSON.stringify({ url })
			});
		}
		clipForm.reset();
		await Promise.all([loadCommunity(), loadApprovedMatches()]);
		communityStatus(clipStatus, 'Your approved-match clip is now in the Community.');
	} catch (error) {
		communityStatus(clipStatus, error.message, true);
	} finally {
		submit.disabled = false;
	}
});

postMessageInput.addEventListener('input', () => {
	postCount.textContent = `${postMessageInput.value.length.toLocaleString()} / 1,200`;
});

postImageInput.addEventListener('change', () => {
	if (postImagePreviewUrl) URL.revokeObjectURL(postImagePreviewUrl);
	postImagePreviewUrl = null;
	postImagePreview.replaceChildren();
	postImagePreview.hidden = true;
	const file = postImageInput.files?.[0];
	if (!file) return;
	if (file.size > 5 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type)) {
		postImageInput.value = '';
		communityStatus(postStatus, 'Choose a JPG, PNG, or WebP image no larger than 5 MB.', true);
		return;
	}
	const image = communityNode('img');
	postImagePreviewUrl = URL.createObjectURL(file);
	image.src = postImagePreviewUrl;
	image.alt = 'Selected community image preview';
	postImagePreview.append(image);
	postImagePreview.hidden = false;
});

postForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const submit = postForm.querySelector('button[type="submit"]');
	const imageFile = postImageInput.files?.[0];
	submit.disabled = true;
	communityStatus(postStatus, 'Publishing your post…');
	try {
		let imageDataUrl = null;
		if (imageFile) {
			imageDataUrl = await new Promise((resolve, reject) => {
				const reader = new FileReader();
				reader.addEventListener('load', () => resolve(reader.result));
				reader.addEventListener('error', () => reject(new Error('The selected image could not be read.')));
				reader.readAsDataURL(imageFile);
			});
		}
		await communityRequest('/api/community/posts', {
			method: 'POST',
			body: JSON.stringify({
				type: postForm.elements.type.value,
				message: postMessageInput.value,
				imageDataUrl
			})
		});
		postForm.reset();
		postCount.textContent = '0 / 1,200';
		if (postImagePreviewUrl) URL.revokeObjectURL(postImagePreviewUrl);
		postImagePreviewUrl = null;
		postImagePreview.replaceChildren();
		postImagePreview.hidden = true;
		await loadCommunity();
		communityStatus(postStatus, 'Your post is now visible in the Community.');
	} catch (error) {
		communityStatus(postStatus, error.message, true);
	} finally {
		submit.disabled = false;
	}
});

chatForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const message = chatMessageInput.value.trim();
	if (!message) return;
	const submit = chatForm.querySelector('button[type="submit"]');
	submit.disabled = true;
	try {
		await communityRequest('/api/community/chat', {
			method: 'POST',
			body: JSON.stringify({ message })
		});
		chatMessageInput.value = '';
		await loadCommunityChat();
		communityStatus(chatStatus, 'Message sent.');
	} catch (error) {
		communityStatus(chatStatus, error.message, true);
	} finally {
		submit.disabled = false;
	}
});

const startCommunity = async () => {
	await setCommunitySession();
	await Promise.all([loadCommunity(), loadCommunityChat()]);
	window.setInterval(() => {
		if (document.visibilityState === 'visible') loadCommunityChat();
	}, 8000);
};

startCommunity();
