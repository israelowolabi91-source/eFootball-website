(() => {
  const boot = () => {
    const body = document.body;
    if (!body?.classList.contains('app-page')) return;

    const header = document.querySelector('.site-header');
    const progress = document.createElement('div');
    progress.className = 'cinematic-scroll-progress';
    progress.setAttribute('aria-hidden', 'true');
    body.append(progress);

    let scrollFrame = 0;
    const updateScrollChrome = () => {
      if (scrollFrame) return;
      scrollFrame = window.requestAnimationFrame(() => {
        scrollFrame = 0;
        const scrollable = document.documentElement.scrollHeight - window.innerHeight;
        progress.style.transform = `scaleX(${scrollable > 0 ? Math.min(1, Math.max(0, window.scrollY / scrollable)) : 0})`;
        header?.classList.toggle('is-scrolled', window.scrollY > 12);
      });
    };
    window.addEventListener('scroll', updateScrollChrome, { passive: true });
    window.addEventListener('resize', updateScrollChrome, { passive: true });
    updateScrollChrome();

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const revealSelector = 'main > section:not(.home-hero):not(.tournament-hero):not(.matches-hero):not(.rankings-hero):not(.community-hero):not(.play-hero), .dashboard-card, .event-format-guide-card, .tourn-card, .member-event-card, .home-community-card, .news-card, .club-record-card, .table-panel, .player-directory-card';
    if (!reducedMotion && 'IntersectionObserver' in window) {
      const observer = new IntersectionObserver((entries, currentObserver) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          entry.target.classList.add('is-visible');
          currentObserver.unobserve(entry.target);
        });
      }, { threshold: 0.08, rootMargin: '0px 0px -35px 0px' });

      const prepareReveals = (root = document) => {
        const elements = [];
        if (root instanceof Element && root.matches(revealSelector)) elements.push(root);
        if (root.querySelectorAll) elements.push(...root.querySelectorAll(revealSelector));
        elements.forEach((element, index) => {
          if (element.classList.contains('cinematic-reveal')) return;
          element.classList.add('cinematic-reveal');
          element.style.setProperty('--reveal-delay', `${Math.min(index % 5, 4) * 55}ms`);
          observer.observe(element);
        });
      };

      prepareReveals();
      document.documentElement.classList.add('motion-ready');
      const mutationObserver = new MutationObserver((records) => {
        records.forEach((record) => record.addedNodes.forEach((node) => {
          if (node instanceof Element) prepareReveals(node);
        }));
      });
      mutationObserver.observe(document.body, { childList: true, subtree: true });
    }

    document.addEventListener('pointermove', (event) => {
      if (event.pointerType === 'touch') return;
      const target = event.target instanceof Element ? event.target.closest('.dashboard-card, .tourn-card, .member-event-card, .event-format-guide-card, .home-community-card, .news-card, .club-record-card, .table-panel, .player-directory-card') : null;
      if (!target) return;
      const bounds = target.getBoundingClientRect();
      target.style.setProperty('--pointer-x', `${event.clientX - bounds.left}px`);
      target.style.setProperty('--pointer-y', `${event.clientY - bounds.top}px`);
    }, { passive: true });
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
  else boot();
})();
