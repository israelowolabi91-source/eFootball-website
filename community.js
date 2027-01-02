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
const postTagsInput = document.querySelector('#community-post-tags');
const postSearchInput = document.querySelector('#community-search');
const postCategoryFilter = document.querySelector('#community-category-filter');
const postTagFilter = document.querySelector('#community-tag-filter');
const postSortSelect = document.querySelector('#community-sort');
const postLoadMore = document.querySelector('#community-load-more');
const postFeedStatus = document.querySelector('#community-feed-status');
const communityToastElement = document.querySelector('#community-toast');
const communityReportQueue = document.querySelector('#community-report-queue');
const communityReportList = document.querySelector('#community-report-list');
const communityReportRefresh = document.querySelector('#community-report-refresh');
const chatForm = document.querySelector('#community-chat-form');
const chatSignIn = document.querySelector('#community-chat-signin');
const chatMessages = document.querySelector('#community-chat-messages');
const chatMessageInput = document.querySelector('#community-chat-message');
const chatStatus = document.querySelector('#community-chat-status');
const clanForm = document.querySelector('#community-clan-form');
const clanNameInput = document.querySelector('#community-clan-name');
const clanTagInput = document.querySelector('#community-clan-tag');
const clanStatus = document.querySelector('#community-clan-status');
const clanSignIn = document.querySelector('#community-clan-signin');
const clanList = document.querySelector('#community-clan-list');
const clanStatusForm = document.querySelector('#community-status-form');
const clanStatusSelect = document.querySelector('#community-status-clan');
const clanStatusInput = document.querySelector('#community-status-message');
const clanStatusFeedback = document.querySelector('#community-status-feedback');
const clanStatusFeed = document.querySelector('#community-status-feed');
const playerStatusRail = document.querySelector('#player-status-rail');
const playerStatusOpen = document.querySelector('#player-status-open');
const playerStatusForm = document.querySelector('#player-status-form');
const playerStatusClose = document.querySelector('#player-status-close');
const playerStatusCaption = document.querySelector('#player-status-caption');
const playerStatusMedia = document.querySelector('#player-status-media');
const playerStatusFeedback = document.querySelector('#player-status-feedback');
const playerStatusSignin = document.querySelector('#player-status-signin');
let currentCommunityUser = null;
let renderedChatIds = '';
let postImagePreviewUrl = null;
let preparedPostImageData = null;

const prepareCommunityImage = async (file) => {
	let blob = file;
	if (/\.hei[cf]$/i.test(file.name || '') || /image\/(heic|heif)/i.test(file.type || '')) {
		if (!window.heic2any) {
			await new Promise((resolve, reject) => {
				const loader = document.createElement('script');
				loader.src = 'https://cdn.jsdelivr.net/npm/heic2any@0.0.4/dist/heic2any.min.js';
				loader.onload = resolve;
				loader.onerror = () => reject(new Error('This HEIC photo could not be opened. Save it as JPG and try again.'));
				document.head.append(loader);
			});
		}
		const converted = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.9 });
		blob = Array.isArray(converted) ? converted[0] : converted;
	}
	let bitmap;
	if (window.createImageBitmap) {
		try { bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' }); }
		catch { try { bitmap = await createImageBitmap(blob); } catch { /* Use the image element fallback below. */ } }
	}
	if (!bitmap) {
		const objectUrl = URL.createObjectURL(blob);
		const image = new Image();
		try {
			await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(new Error('This browser could not open the selected photo format.')); image.src = objectUrl; });
			bitmap = { width: image.naturalWidth, height: image.naturalHeight, image, close: () => URL.revokeObjectURL(objectUrl) };
		} catch (error) { URL.revokeObjectURL(objectUrl); throw error; }
	}
	try {
		const scale = Math.min(1, 1800 / Math.max(bitmap.width, bitmap.height));
		const canvas = document.createElement('canvas');
		canvas.width = Math.max(1, Math.round(bitmap.width * scale));
		canvas.height = Math.max(1, Math.round(bitmap.height * scale));
		const context = canvas.getContext('2d', { alpha: false });
		if (!context) throw new Error('This browser could not prepare the image.');
		context.drawImage(bitmap.image || bitmap, 0, 0, canvas.width, canvas.height);
		const optimized = await new Promise((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error('This image could not be converted.')), 'image/jpeg', 0.84));
		if (optimized.size > 5 * 1024 * 1024) throw new Error('This image is still too large after optimization. Choose a smaller image.');
		return await new Promise((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(reader.result);
			reader.onerror = () => reject(new Error('The optimized image could not be read.'));
			reader.readAsDataURL(optimized);
		});
	} finally { bitmap.close?.(); }
};
let communityPostPage = 1;
let communityPostHasMore = false;
let communityPostLoading = false;
let communityPostReloadPending = false;
let postSearchTimer = null;
let toastTimer = null;
let loadedCommunityPosts = [];

const loadCommunity = async () => {
	if (communityPostLoading) {
		communityPostReloadPending = true;
		return;
	}
	communityPostLoading = true;
	postList.setAttribute('aria-busy', 'true');
	try {
		const params = new URLSearchParams({
			page: '1',
			category: postCategoryFilter.value,
			tag: postTagFilter.value,
			sort: postSortSelect.value,
			search: postSearchInput.value.trim()
		});
		const result = await communityRequest(`/api/site/community?${params}`);
		renderCommunityClips(result.clips);
		loadedCommunityPosts = result.posts;
		communityPostPage = result.page;
		communityPostHasMore = result.hasMore;
		renderCommunityPosts(result.posts);
		renderCommunityTagOptions(result.tags);
		postLoadMore.hidden = !communityPostHasMore;
		postFeedStatus.textContent = result.total ? `Showing ${result.posts.length} of ${result.total} posts.` : '';
	} catch (error) {
		clipGallery.replaceChildren(communityNode('p', 'community-empty-state', `Match clips could not load: ${error.message}`));
		if (!loadedCommunityPosts.length) postList.replaceChildren(communityNode('p', 'community-empty-state', `Community posts could not load: ${error.message}`));
		communityToast(`Community posts could not load: ${error.message}`, true);
	} finally {
		communityPostLoading = false;
		postList.setAttribute('aria-busy', 'false');
		if (communityPostReloadPending) {
			communityPostReloadPending = false;
			void loadCommunity();
		}
	}
};

const loadMoreCommunityPosts = async () => {
	if (communityPostLoading || !communityPostHasMore) return;
	communityPostLoading = true;
	postLoadMore.disabled = true;
	postLoadMore.textContent = 'Loading posts…';
	try {
		const params = new URLSearchParams({
			page: String(communityPostPage + 1),
			category: postCategoryFilter.value,
			tag: postTagFilter.value,
			sort: postSortSelect.value,
			search: postSearchInput.value.trim()
		});
		const result = await communityRequest(`/api/site/community?${params}`);
		communityPostPage = result.page;
		communityPostHasMore = result.hasMore;
		loadedCommunityPosts.push(...result.posts);
		renderCommunityPosts(result.posts, true);
		postLoadMore.hidden = !communityPostHasMore;
		postFeedStatus.textContent = `Showing ${loadedCommunityPosts.length} of ${result.total} posts.`;
	} catch (error) {
		communityToast(`More posts could not load: ${error.message}`, true);
	} finally {
		communityPostLoading = false;
		postLoadMore.disabled = false;
		postLoadMore.textContent = 'Load more posts';
		if (communityPostReloadPending) {
			communityPostReloadPending = false;
			void loadCommunity();
		}
	}
};

const renderCommunityTagOptions = (tags) => {
	const selectedTag = postTagFilter.value;
	postTagFilter.replaceChildren(new Option('All tags', ''));
	tags.forEach((tag) => postTagFilter.add(new Option(`#${tag}`, tag)));
	if (tags.includes(selectedTag)) postTagFilter.value = selectedTag;
};

const communityToast = (message, isError = false) => {
	communityToastElement.textContent = message;
	communityToastElement.dataset.error = String(isError);
	communityToastElement.classList.add('is-visible');
	window.clearTimeout(toastTimer);
	toastTimer = window.setTimeout(() => communityToastElement.classList.remove('is-visible'), 3800);
};

const loadCommunityReports = async () => {
	communityReportList.setAttribute('aria-busy', 'true');
	communityReportList.replaceChildren(communityNode('p', 'community-inline-status', 'Loading reports…'));
	try {
		const result = await communityRequest('/api/admin/community/reports');
		communityReportList.replaceChildren();
		if (!result.reports.length) {
			communityReportList.append(communityNode('p', 'community-inline-status', 'No open reports.'));
			return;
		}
		result.reports.forEach((report) => {
			const item = communityNode('article', 'community-report-item');
			item.append(communityNode('strong', '', `${report.reason.replace('-', ' ')} · ${report.reporter}`));
			item.append(communityNode('p', '', `${report.author}: ${report.message}`));
			const actions = communityNode('div', 'community-report-item-actions');
			const link = communityNode('a', 'community-text-action', 'View post');
			link.href = `#community-post-${report.postId}`;
			link.addEventListener('click', async (event) => {
				event.preventDefault();
				postCategoryFilter.value = 'all';
				postTagFilter.value = '';
				postSearchInput.value = report.message.slice(0, 120);
				await loadCommunity();
				const post = document.getElementById(`community-post-${report.postId}`);
				if (!post) return;
				window.history.replaceState(null, '', link.href);
				post.scrollIntoView({ behavior: 'smooth', block: 'center' });
				post.setAttribute('tabindex', '-1');
				post.focus({ preventScroll: true });
			});
			const reviewed = communityNode('button', 'community-report-review-button', 'Mark reviewed');
			reviewed.type = 'button';
			reviewed.addEventListener('click', async () => {
				reviewed.disabled = true;
				try {
					const response = await communityRequest(`/api/admin/community/reports/${encodeURIComponent(report.id)}`, {
						method: 'PATCH',
						body: JSON.stringify({ status: 'reviewed' })
					});
					communityToast(response.message);
					await loadCommunityReports();
				} catch (error) {
					communityToast(error.message, true);
					reviewed.disabled = false;
				}
			});
			actions.append(link, reviewed);
			item.append(actions);
			communityReportList.append(item);
		});
	} catch (error) {
		communityReportList.replaceChildren(communityNode('p', 'community-inline-status', `Reports could not load: ${error.message}`));
	} finally {
		communityReportList.setAttribute('aria-busy', 'false');
	}
};

communityReportRefresh.addEventListener('click', async () => {
	communityReportRefresh.disabled = true;
	try {
		await loadCommunityReports();
	} finally {
		communityReportRefresh.disabled = false;
	}
});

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
			video.addEventListener('error', () => {
				const fallback = communityNode('a', 'community-video-fallback', 'Video unavailable · open the clip');
				fallback.href = clip.videoUrl;
				fallback.target = '_blank';
				fallback.rel = 'noopener noreferrer';
				video.replaceWith(fallback);
			}, { once: true });
			card.append(video);
		} else {
			const link = communityNode('a', 'community-external-clip', '▶');
			link.href = clip.externalUrl;
			try { link.textContent = `Watch on ${new URL(clip.externalUrl).hostname.replace(/^www\./, '')}`; } catch { link.textContent = 'Open match highlight'; }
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

const makeCommunityCommentForm = (postId, section, parentId = null, initialMessage = '') => {
	const form = communityNode('form', 'community-comment-form');
	if (initialMessage) form.classList.add('community-comment-edit-form');
	const label = communityNode('label', '', parentId ? 'Write a reply' : 'Add a comment');
	const input = communityNode('textarea');
	input.name = 'message';
	input.rows = 2;
	input.maxLength = 500;
	input.required = true;
	input.value = initialMessage;
	input.placeholder = parentId ? 'Reply to this comment…' : 'Join the conversation…';
	label.append(input);
	const footer = communityNode('div', 'community-comment-form-actions');
	const counter = communityNode('span', 'community-character-count', `${input.value.length} / 500`);
	input.addEventListener('input', () => { counter.textContent = `${input.value.length} / 500`; });
	const submit = communityNode('button', 'community-button community-button-primary', initialMessage ? 'Save edit' : parentId ? 'Reply' : 'Comment');
	submit.type = 'submit';
	footer.append(counter, submit);
	form.append(label, footer);
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		const message = input.value.trim();
		if (!message) return communityToast('Write a comment before posting.', true);
		submit.disabled = true;
		try {
			if (initialMessage) {
				await communityRequest(`/api/community/comments/${encodeURIComponent(form.dataset.commentId)}`, {
					method: 'PATCH',
					body: JSON.stringify({ message })
				});
				communityToast('Comment updated.');
			} else {
				await communityRequest(`/api/community/posts/${encodeURIComponent(postId)}/comments`, {
					method: 'POST',
					body: JSON.stringify({ message, parentId })
				});
				communityToast('Comment posted.');
			}
			await refreshPostComments(postId, section);
		} catch (error) {
			communityToast(error.message, true);
		} finally {
			submit.disabled = false;
		}
	});
	return form;
};

const renderCommunityComment = (postId, section, comment) => {
	const item = communityNode('article', 'community-comment');
	const heading = communityNode('div', 'community-comment-heading');
	heading.append(communityNode('strong', '', comment.author.gamerTag));
	const time = communityNode('time', '', communityDate(comment.updatedAt || comment.createdAt));
	time.dateTime = comment.updatedAt || comment.createdAt;
	heading.append(time);
	item.append(heading, communityNode('p', 'community-comment-message', comment.message));
	const actions = communityNode('div', 'community-comment-actions');
	if (currentCommunityUser && comment.parentId === null) {
		const reply = makeCommunityDeleteButton('Reply', () => {
			if (item.querySelector('.community-comment-form')) return;
			item.append(makeCommunityCommentForm(postId, section, comment.id));
		});
		reply.classList.add('community-text-action');
		actions.append(reply);
	}
	if (comment.canEdit) {
		const edit = makeCommunityDeleteButton('Edit', () => {
			if (item.querySelector('.community-comment-form')) return;
			const form = makeCommunityCommentForm(postId, section, comment.parentId, comment.message);
			form.dataset.commentId = comment.id;
			item.append(form);
		});
		edit.classList.add('community-text-action');
		actions.append(edit);
	}
	if (comment.canDelete) {
		actions.append(makeCommunityDeleteButton('Delete', async () => {
			if (!window.confirm('Delete this comment and any replies?')) return;
			try {
				await communityRequest(`/api/community/comments/${encodeURIComponent(comment.id)}`, { method: 'DELETE' });
				await refreshPostComments(postId, section);
				communityToast('Comment deleted.');
			} catch (error) {
				communityToast(error.message, true);
			}
		}));
	}
	if (actions.childElementCount) item.append(actions);
	comment.replies.forEach((reply) => item.append(renderCommunityComment(postId, section, reply)));
	return item;
};

const refreshPostComments = async (postId, section) => {
	const result = await communityRequest(`/api/site/community/posts/${encodeURIComponent(postId)}/comments`);
	const comments = section.querySelector('.community-comments-list');
	comments.replaceChildren();
	result.comments.forEach((comment) => comments.append(renderCommunityComment(postId, section, comment)));
	const count = result.comments.reduce((total, comment) => total + 1 + comment.replies.length, 0);
	const post = loadedCommunityPosts.find((entry) => entry.id === postId);
	if (post) post.commentCount = count;
	const toggle = [...postList.querySelectorAll('[data-comments-toggle]')].find((button) => button.dataset.commentsToggle === postId);
	if (toggle) toggle.textContent = `Comments · ${count}`;
	section.querySelector('.community-comment-composer')?.remove();
	if (currentCommunityUser) {
		const composer = makeCommunityCommentForm(postId, section);
		composer.classList.add('community-comment-composer');
		section.append(composer);
	} else {
		section.append(communityNode('p', 'community-inline-status', 'Sign in to join the conversation.'));
	}
};

const renderCommunityPosts = (posts, append = false) => {
	if (!append) postList.replaceChildren();
	if (!posts.length && !append) {
		const message = postSearchInput.value.trim() || postCategoryFilter.value !== 'all' || postTagFilter.value
			? 'No posts match those filters. Try another search or category.'
			: 'The feed is quiet for now. Share an eFootball update, start a discussion, or find your next opponent.';
		postList.append(communityNode('p', 'community-empty-state', message));
		return;
	}
	posts.forEach((post) => {
		const card = communityNode('article', 'community-post-card');
		card.id = `community-post-${post.id}`;
		card.dataset.pinned = String(post.isPinned);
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
		const time = communityNode('time', '', communityDate(post.createdAt));
		time.dateTime = post.createdAt;
		author.append(communityNode('span', '', post.isPinned ? `Pinned · ${time.textContent}` : time.textContent));
		const type = communityNode('span', 'community-post-kind', communityTypeLabels[post.type] || 'Community post');
		type.dataset.type = post.type;
		header.append(avatar, author, type);
		card.append(header);
		card.append(communityNode('p', 'community-post-message', post.message));
		if (post.tags.length) {
			const tagList = communityNode('div', 'community-post-tags');
			post.tags.forEach((tag) => tagList.append(communityNode('span', 'community-post-tag', `#${tag}`)));
			card.append(tagList);
		}
		if (post.imageUrl) {
			const image = communityNode('img', 'community-post-image');
			image.src = `${post.imageUrl}${post.imageUrl.includes('?') ? '&' : '?'}v=${encodeURIComponent(post.createdAt || post.id)}`;
			image.alt = `Image shared by ${post.author.gamerTag || 'a community member'}`;
			image.loading = 'lazy';
			image.addEventListener('error', () => {
				image.alt = 'This community image could not be loaded. Refresh the page to try again.';
				image.classList.add('is-unavailable');
			}, { once: true });
			card.append(image);
		}
		const actions = communityNode('div', 'community-post-actions');
		const like = communityNode('button', `community-post-action community-like-button${post.likedByMe ? ' is-liked' : ''}`, `♥ ${post.likeCount}`);
		like.type = 'button';
		like.dataset.likeCount = String(post.likeCount);
		like.setAttribute('aria-live', 'polite');
		like.setAttribute('aria-pressed', String(post.likedByMe));
		like.setAttribute('aria-label', `${post.likedByMe ? 'Unlike' : 'Like'} post, ${post.likeCount} likes`);
		like.addEventListener('click', () => toggleCommunityReaction(post, like));
		const commentsToggle = communityNode('button', 'community-post-action', `Comments · ${post.commentCount}`);
		commentsToggle.type = 'button';
		commentsToggle.dataset.commentsToggle = post.id;
		commentsToggle.setAttribute('aria-expanded', 'false');
		commentsToggle.setAttribute('aria-live', 'polite');
		const commentsSection = communityNode('section', 'community-comments-section');
		commentsSection.id = `community-comments-${post.id}`;
		commentsSection.hidden = true;
		commentsSection.setAttribute('aria-label', `Comments on ${post.author.gamerTag}'s post`);
		commentsToggle.setAttribute('aria-controls', commentsSection.id);
		commentsSection.innerHTML = '<div class="community-comments-list"></div>';
		commentsToggle.addEventListener('click', async () => {
			const opening = commentsSection.hidden;
			commentsSection.hidden = !opening;
			commentsToggle.setAttribute('aria-expanded', String(opening));
			if (!opening) return;
			if (commentsSection.dataset.loaded === 'true') return;
			commentsSection.querySelector('.community-comments-list').replaceChildren(communityNode('p', 'community-inline-status', 'Loading comments…'));
			try {
				await refreshPostComments(post.id, commentsSection);
				commentsSection.dataset.loaded = 'true';
			} catch (error) {
				commentsSection.querySelector('.community-comments-list').replaceChildren(communityNode('p', 'community-inline-status', `Comments could not load: ${error.message}`));
			}
		});
		actions.append(like, commentsToggle);
		const share = makeCommunityDeleteButton('Copy link', () => shareCommunityPost(post.id));
		share.classList.add('community-post-action');
		actions.append(share);
		const whatsapp = communityNode('a', 'community-post-action', 'WhatsApp');
		whatsapp.href = `https://wa.me/?text=${encodeURIComponent(`${post.message.slice(0, 180)} ${location.origin}${location.pathname}#community-post-${post.id}`)}`;
		whatsapp.target = '_blank';
		whatsapp.rel = 'noopener noreferrer';
		whatsapp.setAttribute('aria-label', 'Share this post on WhatsApp');
		actions.append(whatsapp);
		if (post.canModerate) {
			const pin = makeCommunityDeleteButton(post.isPinned ? 'Unpin' : 'Pin', () => toggleCommunityPin(post));
			pin.classList.add('community-post-action');
			actions.append(pin);
		}
		if (post.canReport) {
			const report = makeCommunityDeleteButton('Report', () => {
				const reportForm = card.querySelector('.community-report-form');
				reportForm.hidden = !reportForm.hidden;
				if (!reportForm.hidden) reportForm.querySelector('select').focus();
			});
			report.classList.add('community-post-action');
			actions.append(report);
		}
		if (post.canDelete) {
			actions.append(makeCommunityDeleteButton(post.isMine ? 'Delete post' : 'Moderate post', () => deleteCommunityPost(post.id)));
		}
		card.append(actions);
		if (post.canReport) card.append(makeCommunityReportForm(post.id));
		card.append(commentsSection);
		postList.append(card);
	});
};

const toggleCommunityReaction = async (post, button) => {
	const wasLiked = post.likedByMe;
	const oldCount = post.likeCount;
	post.likedByMe = !wasLiked;
	post.likeCount = Math.max(0, oldCount + (wasLiked ? -1 : 1));
	button.classList.toggle('is-liked', post.likedByMe);
	button.textContent = `♥ ${post.likeCount}`;
	button.setAttribute('aria-pressed', String(post.likedByMe));
	button.setAttribute('aria-label', `${post.likedByMe ? 'Unlike' : 'Like'} post, ${post.likeCount} likes`);
	button.disabled = true;
	try {
		const result = await communityRequest(`/api/community/posts/${encodeURIComponent(post.id)}/reactions`, { method: 'POST' });
		post.likedByMe = result.liked;
		post.likeCount = result.count;
		button.textContent = `♥ ${result.count}`;
		button.classList.toggle('is-liked', result.liked);
		button.setAttribute('aria-pressed', String(result.liked));
		button.setAttribute('aria-label', `${result.liked ? 'Unlike' : 'Like'} post, ${result.count} likes`);
		communityToast(result.liked ? 'Post liked.' : 'Like removed.');
	} catch (error) {
		post.likedByMe = wasLiked;
		post.likeCount = oldCount;
		button.textContent = `♥ ${oldCount}`;
		button.classList.toggle('is-liked', wasLiked);
		button.setAttribute('aria-pressed', String(wasLiked));
		communityToast(error.message, true);
	} finally {
		button.disabled = false;
	}
};

const shareCommunityPost = async (postId) => {
	const url = `${location.origin}${location.pathname}#community-post-${postId}`;
	try {
		if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(url);
		else {
			const input = communityNode('textarea');
			input.value = url;
			input.style.position = 'fixed';
			input.style.opacity = '0';
			document.body.append(input);
			input.select();
			const copied = document.execCommand('copy');
			input.remove();
			if (!copied) throw new Error('Your browser could not copy the post link.');
		}
		communityToast('Post link copied.');
	} catch (error) {
		communityToast(error.message || 'Could not copy the post link.', true);
	}
};

const toggleCommunityPin = async (post) => {
	try {
		const result = await communityRequest(`/api/community/posts/${encodeURIComponent(post.id)}/pin`, {
			method: 'PATCH',
			body: JSON.stringify({ pinned: !post.isPinned })
		});
		communityToast(result.message);
		await loadCommunity();
	} catch (error) {
		communityToast(error.message, true);
	}
};

const makeCommunityReportForm = (postId) => {
	const form = communityNode('form', 'community-report-form');
	form.hidden = true;
	const label = communityNode('label', '', 'Why are you reporting this post?');
	const select = communityNode('select');
	select.name = 'reason';
	select.required = true;
	[['', 'Choose a reason'], ['spam', 'Spam or scam'], ['harassment', 'Harassment'], ['off-topic', 'Off-topic content'], ['other', 'Other concern']].forEach(([value, text]) => select.add(new Option(text, value)));
	label.append(select);
	const submit = communityNode('button', 'community-delete-button', 'Send report');
	submit.type = 'submit';
	form.append(label, submit);
	form.addEventListener('submit', async (event) => {
		event.preventDefault();
		if (!select.value) return communityToast('Choose a reason for your report.', true);
		submit.disabled = true;
		try {
			const result = await communityRequest(`/api/community/posts/${encodeURIComponent(postId)}/report`, {
				method: 'POST',
				body: JSON.stringify({ reason: select.value })
			});
			communityToast(result.message);
			await loadCommunity();
		} catch (error) {
			communityToast(error.message, true);
		} finally {
			submit.disabled = false;
		}
	});
	return form;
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
		communityToast('Community post removed.');
	} catch (error) {
		communityStatus(postStatus, error.message, true);
		communityToast(error.message, true);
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
		const requestedMatchId = new URLSearchParams(window.location.search).get('match');
		if (requestedMatchId) {
			const requestedOption = [...clipMatchSelect.options].find((option) => option.value === requestedMatchId);
			if (requestedOption && !requestedOption.disabled) {
				clipMatchSelect.value = requestedMatchId;
				communityStatus(clipStatus, 'Your approved match is selected. Add a clip or video link to share it.');
				window.requestAnimationFrame(() => clipForm.scrollIntoView({ behavior: 'smooth', block: 'start' }));
			} else if (requestedOption?.disabled) {
				communityStatus(clipStatus, 'A clip has already been shared for this match. Choose another approved match.');
			}
		}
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
	clanForm.hidden = !signedIn;
	clanSignIn.hidden = signedIn;
	playerStatusOpen.hidden = !signedIn;
	playerStatusSignin.hidden = signedIn;
	communityReportQueue.hidden = !currentCommunityUser?.isAdmin;
	chatForm.hidden = !signedIn;
	chatSignIn.hidden = signedIn;
	await Promise.all([
		loadApprovedMatches(),
		loadPlayerStatuses(),
		currentCommunityUser?.isAdmin ? loadCommunityReports() : Promise.resolve()
	]);
};

const openStatusViewer = (player) => {
	const status = player.status;
	if (!status) return;
	const modal = communityNode('div', 'player-status-viewer');
	modal.tabIndex = -1;
	const panel = communityNode('div', 'player-status-viewer-panel');
	const close = communityNode('button', 'player-status-viewer-close', 'Close');
	close.type = 'button';
	const heading = communityNode('div', 'player-status-viewer-heading');
	heading.append(communityNode('strong', '', player.gamerTag), communityNode('time', '', communityDate(status.createdAt)));
	panel.append(close, heading);
	if (status.mediaUrl && status.mediaType?.startsWith('video/')) {
		const video = document.createElement('video'); video.src = status.mediaUrl; video.controls = true; video.autoplay = true; video.playsInline = true; panel.append(video);
	} else if (status.mediaUrl) {
		const image = document.createElement('img'); image.src = status.mediaUrl; image.alt = `${player.gamerTag} status`; panel.append(image);
	}
	if (status.caption) panel.append(communityNode('p', 'player-status-viewer-caption', status.caption));
	modal.append(panel);
	const closeViewer = () => modal.remove();
	close.addEventListener('click', closeViewer); modal.addEventListener('click', (event) => { if (event.target === modal) closeViewer(); });
	document.body.append(modal); modal.focus();
};

const loadPlayerStatuses = async () => {
	if (!playerStatusRail) return;
	try {
		const result = await communityRequest('/api/statuses');
		playerStatusRail.replaceChildren();
		if (!result.players?.length) {
			playerStatusRail.append(communityNode('p', 'community-empty-state', 'Verified players will appear here after they join the league.'));
			return;
		}
		result.players.forEach((player) => {
			const item = communityNode('article', `player-status-item${player.hasStatus ? ' has-status' : ''}`);
			item.dataset.playerId = player.id;
			const button = communityNode('button', 'player-status-avatar'); button.type = 'button'; button.title = player.hasStatus ? `View ${player.gamerTag}'s status` : player.gamerTag;
			if (player.avatarUrl) { const image = document.createElement('img'); image.src = player.avatarUrl; image.alt = ''; button.append(image); }
			else button.append(communityNode('span', '', (player.gamerTag || '?').slice(0, 1).toUpperCase()));
			button.addEventListener('click', () => openStatusViewer(player));
			item.append(button, communityNode('strong', 'player-status-name', player.gamerTag));
			if (result.signedIn && player.id !== result.viewerId) {
				const follow = communityNode('button', 'player-status-follow', player.isFollowing ? 'Following' : 'Follow'); follow.type = 'button'; follow.dataset.followPlayer = player.id; follow.classList.toggle('is-following', player.isFollowing); item.append(follow);
			}
			playerStatusRail.append(item);
		});
	} catch (error) { playerStatusRail.replaceChildren(communityNode('p', 'community-empty-state', `Player statuses could not load: ${error.message}`)); }
};

playerStatusRail?.addEventListener('click', async (event) => {
	const button = event.target.closest('[data-follow-player]');
	if (!button) return;
	button.disabled = true;
	try { const result = await communityRequest(`/api/players/${encodeURIComponent(button.dataset.followPlayer)}/follow`, { method: 'POST' }); button.textContent = result.following ? 'Following' : 'Follow'; button.classList.toggle('is-following', result.following); }
	catch (error) { communityToast(error.message, true); }
	finally { button.disabled = false; }
});

playerStatusOpen?.addEventListener('click', () => { playerStatusForm.hidden = false; playerStatusOpen.hidden = true; playerStatusCaption.focus(); });
playerStatusClose?.addEventListener('click', () => { playerStatusForm.hidden = true; playerStatusOpen.hidden = false; });
playerStatusForm?.addEventListener('submit', async (event) => {
	event.preventDefault();
	const file = playerStatusMedia.files?.[0];
	if (file && file.size > 8 * 1024 * 1024) return communityStatus(playerStatusFeedback, 'Status media must be 8 MB or smaller.', true);
	const submit = playerStatusForm.querySelector('button[type="submit"]'); submit.disabled = true;
	try {
		let mediaDataUrl = null;
		if (file && (file.type.startsWith('image/') || /\.hei[cf]$/i.test(file.name || ''))) mediaDataUrl = await prepareCommunityImage(file);
		else if (file) mediaDataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = () => reject(new Error('The selected media could not be read.')); reader.readAsDataURL(file); });
		const result = await communityRequest('/api/statuses', { method: 'POST', body: JSON.stringify({ caption: playerStatusCaption.value.trim(), mediaDataUrl }) });
		communityStatus(playerStatusFeedback, result.message); playerStatusForm.reset(); playerStatusForm.hidden = true; playerStatusOpen.hidden = false; await loadPlayerStatuses();
	} catch (error) { communityStatus(playerStatusFeedback, error.message, true); }
	finally { submit.disabled = false; }
});

const loadCommunityClans = async () => {
	try {
		const result = await communityRequest('/api/site/clans');
		clanList.replaceChildren();
		if (!result.clans.length) clanList.append(communityNode('p', 'community-empty-state', 'No approved clans yet. Create one and an administrator will review it.'));
		result.clans.forEach((clan) => {
			const card = communityNode('article', 'community-clan-card');
			const top = communityNode('div', 'community-clan-card-top');
			const identity = communityNode('div', 'community-clan-identity');
			identity.append(communityNode('span', 'community-clan-badge', clan.tag));
			const nameGroup = document.createElement('div');
			nameGroup.append(communityNode('h4', '', clan.name), communityNode('span', 'community-clan-tag', `[${clan.tag}]`));
			identity.append(nameGroup);
			top.append(identity);
			if (!currentCommunityUser) {
				const signIn = communityNode('a', 'community-clan-action', 'Sign in to join');
				signIn.href = 'login.html?next=%2Fcommunity.html%23clans';
				top.append(signIn);
			} else if (clan.isOwner) {
				top.append(communityNode('span', 'community-clan-action', 'Your clan'));
			} else {
				const action = communityNode('button', 'community-clan-action', clan.isMember ? 'Leave clan' : 'Join clan');
				action.type = 'button';
				action.dataset.clanAction = clan.isMember ? 'leave' : 'join';
				action.dataset.clanId = clan.id;
				top.append(action);
			}
			card.append(top, communityNode('p', '', clan.about || 'A player-led eFootball clan.'));
			card.append(communityNode('small', '', `${clan.platform} · ${clan.memberCount} member${clan.memberCount === 1 ? '' : 's'}`));
			clanList.append(card);
		});

		clanStatusSelect.replaceChildren(communityNode('option', '', 'Choose one of your clans'));
		clanStatusSelect.options[0].value = '';
		result.clans.filter((clan) => clan.isMember || clan.isOwner).forEach((clan) => {
			const option = communityNode('option', '', `${clan.name} [${clan.tag}]`);
			option.value = clan.id;
			clanStatusSelect.append(option);
		});
		clanStatusForm.hidden = !currentCommunityUser || clanStatusSelect.options.length < 2;

		clanStatusFeed.replaceChildren();
		if (!result.statuses.length) clanStatusFeed.append(communityNode('p', 'community-empty-state', 'No clan statuses yet. Start one for your squad.'));
		result.statuses.forEach((status) => {
			const card = communityNode('article', 'community-status-card');
			const heading = communityNode('div', 'community-status-card-heading');
			heading.append(communityNode('span', '', status.clanTag));
			const author = document.createElement('div');
			author.append(communityNode('strong', '', `${status.author} · ${status.clanName}`));
			const time = communityNode('time', '', communityDate(status.createdAt));
			time.dateTime = status.createdAt;
			author.append(time);
			heading.append(author);
			card.append(heading, communityNode('p', '', status.message));
			if (status.canDelete) {
				const remove = communityNode('button', 'community-status-delete', status.isMine ? 'Remove my status' : 'Moderate status');
				remove.type = 'button';
				remove.dataset.deleteClanStatus = status.id;
				card.append(remove);
			}
			clanStatusFeed.append(card);
		});

		if (currentCommunityUser) {
			const mine = await communityRequest('/api/me/clans').catch(() => ({ clans: [] }));
			const pending = (mine.clans || []).filter((clan) => clan.reviewStatus !== 'approved');
			if (pending.length) {
				const note = communityNode('p', 'community-form-message', pending.map((clan) => `${clan.name}: ${clan.reviewStatus}${clan.adminNote ? ` · ${clan.adminNote}` : ''}`).join(' | '));
				clanList.prepend(note);
			}
		}
	} catch (error) {
		clanList.replaceChildren(communityNode('p', 'community-empty-state', `Clans could not load: ${error.message}`));
	}
};

clanForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const submit = clanForm.querySelector('button[type="submit"]');
	submit.disabled = true;
	communityStatus(clanStatus, 'Sending clan to admin review…');
	try {
		const result = await communityRequest('/api/clans', { method: 'POST', body: JSON.stringify({ name: clanNameInput.value.trim(), tag: clanTagInput.value.trim(), platform: clanForm.elements.platform.value, about: clanForm.elements.about.value.trim() }) });
		clanForm.reset();
		communityStatus(clanStatus, result.message);
		communityToast(result.message);
		await loadCommunityClans();
	} catch (error) {
		communityStatus(clanStatus, error.message, true);
		communityToast(error.message, true);
	} finally { submit.disabled = false; }
});

clanList.addEventListener('click', async (event) => {
	const button = event.target.closest('[data-clan-action]');
	if (!button) return;
	button.disabled = true;
	try {
		const method = button.dataset.clanAction === 'join' ? 'POST' : 'DELETE';
		const result = await communityRequest(`/api/clans/${encodeURIComponent(button.dataset.clanId)}/join`, { method });
		communityToast(result.message);
		await loadCommunityClans();
	} catch (error) { communityToast(error.message, true); button.disabled = false; }
});

clanStatusForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const clanId = clanStatusSelect.value;
	const message = clanStatusInput.value.trim();
	if (!clanId || !message) return communityStatus(clanStatusFeedback, 'Choose your clan and write a status first.', true);
	const submit = clanStatusForm.querySelector('button[type="submit"]');
	submit.disabled = true;
	try {
		const result = await communityRequest(`/api/clans/${encodeURIComponent(clanId)}/statuses`, { method: 'POST', body: JSON.stringify({ message }) });
		clanStatusInput.value = '';
		communityStatus(clanStatusFeedback, result.message);
		await loadCommunityClans();
	} catch (error) { communityStatus(clanStatusFeedback, error.message, true); }
	finally { submit.disabled = false; }
});

clanStatusFeed.addEventListener('click', async (event) => {
	const button = event.target.closest('[data-delete-clan-status]');
	if (!button) return;
	button.disabled = true;
	try {
		await communityRequest(`/api/clans/statuses/${encodeURIComponent(button.dataset.deleteClanStatus)}`, { method: 'DELETE' });
		await loadCommunityClans();
	} catch (error) { communityToast(error.message, true); button.disabled = false; }
});
document.querySelector('#community-clans-refresh')?.addEventListener('click', loadCommunityClans);

clipForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const file = clipFileInput.files?.[0];
	const url = clipLinkInput.value.trim();
	const matchId = clipMatchSelect.value;
	if (!matchId) return communityStatus(clipStatus, 'Choose one of your approved matches first.', true);
	if (Boolean(file) === Boolean(url)) return communityStatus(clipStatus, 'Choose one video file or a video link.', true);
	if (file && file.size > 100 * 1024 * 1024) return communityStatus(clipStatus, 'Match clips must be 100 MB or smaller.', true);
	const extension = file?.name.split('.').pop().toLowerCase();
	const videoType = file?.type === 'video/webm' || extension === 'webm' ? 'video/webm' : ['mp4', 'm4v', 'mov'].includes(extension) || ['video/mp4', 'video/quicktime', 'video/x-m4v'].includes(file?.type) ? 'video/mp4' : null;
	if (file && !videoType) return communityStatus(clipStatus, 'Choose an MP4, M4V, MOV, or WebM video.', true);

	const submit = clipForm.querySelector('button[type="submit"]');
	submit.disabled = true;
	communityStatus(clipStatus, 'Sharing your clip…');
	try {
		if (file) {
			await communityRequest(`/api/matches/${encodeURIComponent(matchId)}/community-clips`, {
				method: 'POST',
				headers: { 'Content-Type': videoType },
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

const refreshCommunityPostFilters = () => {
	communityPostPage = 1;
	communityPostHasMore = false;
	postLoadMore.hidden = true;
	void loadCommunity();
};

postSearchInput.addEventListener('input', () => {
	window.clearTimeout(postSearchTimer);
	postSearchTimer = window.setTimeout(refreshCommunityPostFilters, 250);
});
postCategoryFilter.addEventListener('change', refreshCommunityPostFilters);
postTagFilter.addEventListener('change', refreshCommunityPostFilters);
postSortSelect.addEventListener('change', refreshCommunityPostFilters);
postLoadMore.addEventListener('click', loadMoreCommunityPosts);

postImageInput.addEventListener('change', () => {
	preparedPostImageData = null;
	if (postImagePreviewUrl) URL.revokeObjectURL(postImagePreviewUrl);
	postImagePreviewUrl = null;
	postImagePreview.replaceChildren();
	postImagePreview.hidden = true;
	const file = postImageInput.files?.[0];
	if (!file) return;
	if (file.size > 20 * 1024 * 1024) {
		postImageInput.value = '';
		communityStatus(postStatus, 'Choose an image smaller than 20 MB.', true);
		return;
	}
	const image = communityNode('img');
	image.alt = 'Selected community image preview';
	postImagePreview.hidden = false;
	postImagePreview.append(image);
	communityStatus(postStatus, 'Optimizing image for upload…');
	prepareCommunityImage(file).then((dataUrl) => {
		if (postImageInput.files?.[0] !== file) return;
		preparedPostImageData = dataUrl;
		image.src = dataUrl;
		communityStatus(postStatus, 'Image ready to publish.');
	}).catch((error) => {
		postImageInput.value = '';
		preparedPostImageData = null;
		postImagePreview.hidden = true;
		communityStatus(postStatus, error.message || 'This image could not be prepared.', true);
	});
});

postForm.addEventListener('submit', async (event) => {
	event.preventDefault();
	const submit = postForm.querySelector('button[type="submit"]');
	const imageFile = postImageInput.files?.[0];
	const message = postMessageInput.value.trim();
	const tags = postTagsInput.value.trim();
	if (!message) {
		communityStatus(postStatus, 'Write a message before publishing your post.', true);
		postMessageInput.focus();
		return;
	}
	const tagList = tags ? tags.split(',').map((tag) => tag.trim()).filter(Boolean) : [];
	if (tagList.length > 5 || tagList.some((tag) => tag.length > 24)) {
		communityStatus(postStatus, 'Add up to five tags, each no longer than 24 characters.', true);
		postTagsInput.focus();
		return;
	}
	submit.disabled = true;
	communityStatus(postStatus, 'Publishing your post…');
	try {
		let imageDataUrl = null;
		if (imageFile) imageDataUrl = preparedPostImageData || await prepareCommunityImage(imageFile);
		await communityRequest('/api/community/posts', {
			method: 'POST',
			body: JSON.stringify({
				type: postForm.elements.type.value,
				message,
				tags,
				imageDataUrl
			})
		});
		postForm.reset();
		preparedPostImageData = null;
		postCount.textContent = '0 / 1,200';
		if (postImagePreviewUrl) URL.revokeObjectURL(postImagePreviewUrl);
		postImagePreviewUrl = null;
		postImagePreview.replaceChildren();
		postImagePreview.hidden = true;
		await loadCommunity();
		communityStatus(postStatus, 'Your post is now visible in the Community.');
		communityToast('Your post is now visible in the Community.');
	} catch (error) {
		communityStatus(postStatus, error.message, true);
		communityToast(error.message, true);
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
	await Promise.all([loadCommunity(), loadCommunityChat(), loadCommunityClans()]);
	window.setInterval(() => {
		if (document.visibilityState === 'visible') loadCommunityChat();
	}, 8000);
	window.setInterval(() => {
		if (document.visibilityState === 'visible') loadCommunityClans();
	}, 60000);
};

startCommunity();
