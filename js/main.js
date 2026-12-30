/* ==========================================================================
   ILOVHUI² · 灰灰的小站
   Vanilla JS, no build step, works from file://.
   ========================================================================== */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  const prefersReduced = () => reduceMotion.matches;
  const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }[ch]));

  /* ------------------------------------------------------------------ dates */
  const BIRTH = new Date(2026, 4, 3); // 2026.05.03

  const pad2 = (n) => String(n).padStart(2, '0');
  const formatDate = (d) => `${d.getFullYear()}.${pad2(d.getMonth() + 1)}.${pad2(d.getDate())}`;

  function ageParts(from, to = new Date()) {
    if (to < from) return null;
    let years = to.getFullYear() - from.getFullYear();
    let months = to.getMonth() - from.getMonth();
    let days = to.getDate() - from.getDate();
    if (days < 0) {
      months -= 1;
      const prevMonthDays = new Date(to.getFullYear(), to.getMonth(), 0).getDate();
      days += prevMonthDays;
    }
    if (months < 0) {
      years -= 1;
      months += 12;
    }
    return { years, months, days };
  }

  function ageLong(from, to = new Date()) {
    const p = ageParts(from, to);
    if (!p) return '还没出生';
    const parts = [];
    if (p.years) parts.push(`${p.years} 岁`);
    if (p.months) parts.push(`${p.months} 个月`);
    parts.push(`${p.days} 天`);
    return parts.join(' ');
  }

  function ageShort(from, to = new Date()) {
    const p = ageParts(from, to);
    if (!p) return '还没出生';
    if (p.years) return p.months ? `${p.years} 岁 ${p.months} 个月` : `${p.years} 岁`;
    return `${p.months} 个月`;
  }

  function daysUntilNextBirthday(now = new Date()) {
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    let next = new Date(today.getFullYear(), BIRTH.getMonth(), BIRTH.getDate());
    if (next < today) next = new Date(today.getFullYear() + 1, BIRTH.getMonth(), BIRTH.getDate());
    return Math.round((next - today) / 86400000);
  }

  function aliveBreakdown(now = new Date()) {
    let total = Math.floor((now - BIRTH) / 1000);
    if (total < 0) total = 0;
    const days = Math.floor(total / 86400);
    const hh = pad2(Math.floor((total % 86400) / 3600));
    const mm = pad2(Math.floor((total % 3600) / 60));
    const ss = pad2(total % 60);
    return `${days} 天 ${hh}:${mm}:${ss}`;
  }

  const ageNowEl = $('#ageNow');
  const birthdayLeftEl = $('#birthdayLeft');
  const ageStageEl = $('#ageStage');
  const aliveTickerEl = $('#aliveTicker');

  function renderAgeLine(now = new Date()) {
    if (ageNowEl) ageNowEl.textContent = ageLong(BIRTH, now);
    if (birthdayLeftEl) birthdayLeftEl.textContent = String(daysUntilNextBirthday(now));
    if (ageStageEl) ageStageEl.textContent = ageShort(BIRTH, now);
    if (aliveTickerEl) aliveTickerEl.textContent = aliveBreakdown(now);
  }
  renderAgeLine();
  // 首页只展示日龄与生日倒计时；不再每秒跳动。
  setInterval(renderAgeLine, 60000);

  /* ------------------------------------------------------------------ toast */
  const toastEl = $('#toast');
  let toastTimer = 0;

  function showToast(message, duration = 2400) {
    if (!toastEl) return;
    toastEl.textContent = message;
    toastEl.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => toastEl.classList.remove('is-show'), duration);
  }

  /* ------------------------------------------------------------------ nav */
  const navToggle = $('#navToggle');
  const siteNav = $('#siteNav');

  function closeNav() {
    document.body.classList.remove('nav-open');
    if (navToggle) {
      navToggle.setAttribute('aria-expanded', 'false');
      navToggle.textContent = '菜单';
    }
  }

  if (navToggle && siteNav) {
    navToggle.addEventListener('click', () => {
      const open = document.body.classList.toggle('nav-open');
      navToggle.setAttribute('aria-expanded', String(open));
      navToggle.textContent = open ? '收起' : '菜单';
    });

    $$('a', siteNav).forEach((link) => link.addEventListener('click', closeNav));

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && document.body.classList.contains('nav-open')) closeNav();
    });

    window.addEventListener('resize', () => {
      if (window.innerWidth > 760) closeNav();
    });
  }

  /* ------------------------------------------------------------------ hero: eyes follow pointer */
  const heroSvg = $('.hero-svg');
  const irises = $$('.cat-iris');
  const heroCat = $('#heroCat');
  const purrBubble = $('#purrBubble');

  if (heroSvg && irises.length && window.matchMedia('(pointer: fine)').matches && !prefersReduced()) {
    let rafId = 0;
    let pointerX = 0;
    let pointerY = 0;

    const applyEyes = () => {
      rafId = 0;
      const rect = heroSvg.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      const cx = rect.left + rect.width * 0.5;
      const cy = rect.top + rect.height * 0.335;
      const nx = Math.max(-1, Math.min(1, (pointerX - cx) / (rect.width * 0.42)));
      const ny = Math.max(-1, Math.min(1, (pointerY - cy) / (rect.height * 0.42)));
      const tx = (nx * 5.2).toFixed(1);
      const ty = (ny * 3.8).toFixed(1);
      irises.forEach((iris) => {
        iris.style.transform = `translate(${tx}px, ${ty}px)`;
      });
    };

    window.addEventListener('pointermove', (event) => {
      pointerX = event.clientX;
      pointerY = event.clientY;
      if (!rafId) rafId = window.requestAnimationFrame(applyEyes);
    }, { passive: true });

    document.addEventListener('pointerleave', () => {
      irises.forEach((iris) => {
        iris.style.transform = '';
      });
    });
  }

  /* ------------------------------------------------------------------ hero: purr */
  let purrTimer = 0;

  function purr() {
    if (!heroCat || !purrBubble) return;
    heroCat.classList.remove('is-purring');
    // Force a restart of the CSS animation.
    void heroCat.offsetWidth;
    heroCat.classList.add('is-purring');
    purrBubble.classList.add('is-show');
    clearTimeout(purrTimer);
    purrTimer = window.setTimeout(() => {
      purrBubble.classList.remove('is-show');
      heroCat.classList.remove('is-purring');
    }, 1800);
  }

  if (heroCat) heroCat.addEventListener('click', purr);

  /* ------------------------------------------------------------------ timeline data */
  const TIMELINE = [
    {
      date: '2026.05.03',
      age: '0 天',
      title: '一只灰扑扑的小猫出生了',
      text: '2026 年 5 月 3 日，灰灰出生。后来它被 300 块领回家，成了焕佳和文卓共同的小猫。',
      img: 'assets/illustrations/gen/birth.webp',
      alt: '灰灰出生时的插画：一只小灰猫躺在小床里',
      tint: '#FFD166',
      sticker: 'DAY 01'
    },
    {
      date: '2026.09',
      age: '约 4 个月',
      title: '领回家：先在猫箱里吃根猫条',
      text: '第一次见面的地点是猫箱。灰灰很给面子，在箱子里先吃了一根猫条——民以食为天，猫也是。',
      img: 'assets/photos/tl-01.jpg',
      alt: '灰灰躲进箱子里，从箱口探出头看向镜头',
      tint: '#8AD9C4',
      sticker: 'WELCOME HOME'
    },
    {
      date: '2026.09',
      age: '到家第 1 天',
      title: '巡视员正式上岗',
      text: '从猫箱里出来，没有躲。先闻一遍新家，边走边打呼，像在给每个角落盖章：这里、这里，还有这里，都归我了。',
      img: 'assets/photos/tl-02.jpg',
      alt: '灰灰趴在铺着毯子的床上，低头看着旁边的手机',
      tint: '#FFD166',
      sticker: '新家巡视'
    },
    {
      date: '2026.09',
      age: '约 4 个月',
      title: '衣柜里的猫宿舍',
      text: '旧衣服搭成的猫窝，灰灰很喜欢。于是衣柜里多了一间猫宿舍，铺着人类舍不得扔的旧衣服。',
      img: 'assets/photos/tl-03.jpg',
      alt: '灰灰趴在衣柜的旧衣服上，圆眼睛看向镜头',
      tint: '#FFB3C7',
      sticker: '猫宿舍'
    },
    {
      date: '小时候',
      age: '童年限定',
      title: '踩奶这门手艺，后来退休了',
      text: '以前会在怀里踩奶，一下一下地按，软乎乎的。长大之后就不踩了。手艺说放就放，倒是挺酷。',
      img: 'assets/illustrations/gen/knead.webp',
      alt: '灰灰趴在珊瑚色软垫上踩奶，两只前爪收拢着往下按的插画',
      tint: '#FFB3C7',
      sticker: '已光荣退休'
    },
    {
      date: '2026.10',
      age: '约 5 个月',
      title: '搬家？先巡视一遍再说',
      text: '2026 年 10 月搬进新家。灰灰没有害怕，还是老流程：先巡视一遍。熟悉的速度比人类搬箱子还快。',
      img: 'assets/photos/tl-04.jpg',
      alt: '灰灰从桌上的帆布包和花束后面探出头',
      tint: '#FFC9A6',
      sticker: '新家·老流程'
    },
    {
      date: '2026.10',
      age: '约 5 个月',
      title: '茶几才是床',
      text: '新垫子被无视，桌子成了床。最爱新家的玻璃茶几，冰冰凉凉，躺上去就不下来。',
      img: 'assets/illustrations/gen/coffee.webp',
      alt: '灰灰睡在玻璃茶几上的插画，旁边飘着 Z 字',
      tint: '#9AD3F5',
      sticker: '睡姿认证'
    },
    {
      date: '2026.10',
      age: '约 5 个月',
      title: '三块毯子，三处抓抓点',
      text: '餐厅一块、客厅一块、卧室一块。三块毯子，全部通过了灰灰的抓抓认证。',
      img: 'assets/illustrations/gen/blankets.webp',
      alt: '三块不同颜色的毯子围在四周，灰灰坐在中间的插画',
      tint: '#FFD166',
      sticker: '抓抓地图'
    },
    {
      date: '2026.11',
      age: '约 6 个月',
      title: '喝水冠军 & 干饭选手',
      text: '灰灰爱喝水，水碗前常驻。正餐认准猫粮；湿粮？兴趣不大。',
      img: 'assets/photos/tl-05.jpg',
      alt: '灰灰低头舔着碗里的食物',
      tint: '#FFD166',
      sticker: '干饭进行时'
    },
    {
      date: '2026.11',
      age: '约 6 个月',
      title: '埋饭仪式',
      text: '湿粮吃剩了，就用爪子认真地埋起来。埋得怎么样不重要，仪式感到位就行。',
      img: 'assets/illustrations/gen/bury.webp',
      alt: '灰灰用爪子认真埋湿粮的插画，旁边有一罐湿粮',
      tint: '#8AD9C4',
      sticker: '仪式感满分'
    },
    {
      date: '2026.12',
      age: '约 7 个月',
      title: '玩心不减',
      text: '逗猫棒、毛毡球、快递箱里那条白色塑料绑带，都是它的快乐源泉。玩到吐舌头、直喘气，还是想再来一局。',
      img: 'assets/illustrations/gen/play.webp',
      alt: '灰灰举爪玩逗猫棒的插画，旁边有毛线球',
      tint: '#FFB3C7',
      sticker: '再玩亿局'
    },
    {
      date: '2027.05.03',
      age: '即将 1 岁',
      title: '一岁生日预告',
      text: '再过一阵，灰灰就一岁了。蛋糕和蜡烛先画在这里——到时候记得给它补一根猫条，或者两根。',
      img: 'assets/illustrations/gen/birthday.webp',
      alt: '灰灰戴着生日帽，面前放着蛋糕和蜡烛的插画',
      tint: '#FFD166',
      sticker: 'COMING SOON'
    }
  ];

  const timelineList = $('#timelineList');
  const timelineMore = $('#timelineMore');
  const majorTimelineIndices = new Set([0, 1, 5, 10, 11]);
  let fullTimeline = false;
  let timelineImageObserver = null;
  function loadTimelineImage(img) {
    if (!img.dataset.src) return;
    img.src = img.dataset.src;
    delete img.dataset.src;
  }
  function observeTimelineImages() {
    if (timelineImageObserver) timelineImageObserver.disconnect();
    const images = [...timelineList.querySelectorAll('img[data-src]')];
    if (!('IntersectionObserver' in window)) { images.forEach(loadTimelineImage); return; }
    const observer = new IntersectionObserver(entries => {
      for (const entry of entries) if (entry.isIntersecting && entry.target.isConnected) {
        loadTimelineImage(entry.target);
        observer.unobserve(entry.target);
      }
    },{rootMargin:'360px 0px',threshold:0});
    timelineImageObserver = observer;
    images.forEach(img => observer.observe(img));
  }
  function renderTimeline() {
    if (!timelineList) return;
    const events = fullTimeline ? TIMELINE : TIMELINE.filter((item, index) => majorTimelineIndices.has(index));
    timelineList.innerHTML = events.map((item) => `
      <article class="tl-item" style="--tint:${item.tint}">
        <figure class="tl-art">
          <img data-src="${item.img}" alt="${item.alt}" width="800" height="600" decoding="async">
        </figure>
        <span class="tl-dot" aria-hidden="true"></span>
        <div class="tl-copy">
          <div class="tl-meta">
            <time class="tl-date">${item.date}</time>
            <span class="tl-age">${item.age}</span>
          </div>
          <h3>${item.title}</h3>
          <p>${item.text}</p>
          <span class="tl-sticker">${item.sticker}</span>
        </div>
      </article>
    `).join('');
    observeTimelineImages();
    if (timelineMore) {
      timelineMore.setAttribute('aria-expanded', String(fullTimeline));
      timelineMore.textContent = fullTimeline ? '收起为 5 个关键节点 −' : `展开全部 ${TIMELINE.length} 个故事 ＋`;
    }
  }
  renderTimeline();
  if (timelineMore) timelineMore.addEventListener('click', () => { fullTimeline = !fullTimeline; renderTimeline(); });

  /* ------------------------------------------------------------------ gallery */
  const MEDIA = window.SITE_MEDIA || { categories: ['全部'], photos: [], videos: [] };
  const PHOTOS = Array.isArray(MEDIA.photos) ? MEDIA.photos : [];
  const VIDEOS = Array.isArray(MEDIA.videos) ? MEDIA.videos : [];
  const CATEGORIES = Array.isArray(MEDIA.categories) && MEDIA.categories.length ? MEDIA.categories : ['全部'];
  const filtersEl = $('#filters');
  const galleryGrid = $('#galleryGrid');
  const activePhotos = [];
  // 9 张首页精选：三类各 3 张。保留原始索引，灯箱沿用全量数据。
  const homePhotoIds = ['g01', 'g02', 'g03', 'g10', 'g05', 'g06', 'g04', 'g26', 'g15'];
  const curatedPhotos = homePhotoIds.map(id => PHOTOS.findIndex(item => item.id === id))
    .filter(index => index >= 0).map(index => ({ item: PHOTOS[index], index }));

  function applyGalleryFilter(filter) {
    activePhotos.length = 0;
    if (!galleryGrid) return;
    $$('.g-card', galleryGrid).forEach((card) => {
      const visible = filter === '全部' || card.dataset.cat === filter;
      card.hidden = !visible;
      if (visible) activePhotos.push(Number(card.dataset.photo));
    });
  }

  if (filtersEl && galleryGrid) {
    filtersEl.innerHTML = CATEGORIES.map((category, index) => `
      <button class="filter" type="button" data-filter="${escapeHtml(category)}" aria-pressed="${index === 0}">${escapeHtml(category)}</button>
    `).join('');

    const rotations = [-1.4, 1.1, -0.7, 1.3, -1.0, 0.8];

    galleryGrid.innerHTML = curatedPhotos.map(({ item, index }, renderIndex) => {
      const rot = rotations[renderIndex % rotations.length];
      return `
        <button class="g-card" type="button" style="--rot:${rot}deg;--tint:${item.tint};--ar:${item.ratio}" data-cat="${escapeHtml(item.tag)}" data-photo="${index}" aria-label="查看照片：${escapeHtml(item.title)}">
          <img class="g-media" src="${item.src}" srcset="${item.srcset}" sizes="(max-width: 600px) 44vw, (max-width: 960px) 46vw, 32vw" width="${item.width}" height="${item.height}" loading="lazy" decoding="async" alt="${escapeHtml(item.alt)}">
          <span class="g-cap"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.tag)}</span></span>
        </button>
      `;
    }).join('');

    filtersEl.addEventListener('click', (event) => {
      const button = event.target.closest('.filter');
      if (!button) return;
      $$('.filter', filtersEl).forEach((btn) => btn.setAttribute('aria-pressed', String(btn === button)));
      applyGalleryFilter(button.dataset.filter);
    });

    applyGalleryFilter(CATEGORIES[0] || '全部');
  }

  /* ------------------------------------------------------------------ full photo roll */
  const archiveFiltersEl = $('#archiveFilters');
  const archiveGrid = $('#archiveGrid');
  const archiveTotalEl = $('#archiveTotal');
  const photosDisclosure = $('#all-photos');
  const photosSummaryCount = $('#photosSummaryCount');
  let photoArchiveRendered = false;
  const ARCHIVE_CATEGORIES = Array.isArray(MEDIA.archiveCategories) && MEDIA.archiveCategories.length
    ? MEDIA.archiveCategories
    : ['全部', '人类', '灰灰'];
  let archiveVisible = [];

  const subjectOf = (item) => item.subject || (item.tag === '贴贴' || item.tag === '人类' ? '人类' : '灰灰');

  function applyArchiveFilter(filter) {
    archiveVisible = [];
    if (!archiveGrid) return;
    $$('.a-tile', archiveGrid).forEach((tile) => {
      const index = Number(tile.dataset.photo);
      const visible = filter === '全部' || subjectOf(PHOTOS[index]) === filter;
      tile.hidden = !visible;
      if (visible) archiveVisible.push(index);
    });
  }

  if (archiveFiltersEl && archiveGrid) {
    const archiveTotal = PHOTOS.length;
    if (archiveTotalEl) archiveTotalEl.textContent = `${archiveTotal} 张`;
    if (photosSummaryCount) photosSummaryCount.textContent = `${archiveTotal} 张`;
    if (photosDisclosure && !archiveTotal) photosDisclosure.hidden = true;

    archiveFiltersEl.innerHTML = ARCHIVE_CATEGORIES.map((category, index) => {
      const count = category === '全部'
        ? archiveTotal
        : PHOTOS.filter((item) => subjectOf(item) === category).length;
      return `
        <button class="archive-filter" type="button" data-filter="${escapeHtml(category)}" aria-pressed="${index === 0}">
          ${escapeHtml(category)}<span class="archive-n">${count}</span>
        </button>
      `;
    }).join('');

    function renderFullPhotoArchive() {
      if (photoArchiveRendered) return;
      photoArchiveRendered = true;
      archiveGrid.innerHTML = PHOTOS.map((item, index) => `
      <button class="a-tile" type="button" data-photo="${index}" aria-label="查看照片：${escapeHtml(item.title)}">
        <img src="${item.thumb}" width="600" height="600" loading="lazy" decoding="async" alt="${escapeHtml(item.alt)}">
      </button>
    `).join('');
      applyArchiveFilter(ARCHIVE_CATEGORIES[0] || '全部');
    }
    if (photosDisclosure) {
      photosDisclosure.addEventListener('toggle', () => { if (photosDisclosure.open) renderFullPhotoArchive(); });
      if (photosDisclosure.open) renderFullPhotoArchive();
    } else renderFullPhotoArchive();

    archiveFiltersEl.addEventListener('click', (event) => {
      const button = event.target.closest('.archive-filter');
      if (!button) return;
      $$('.archive-filter', archiveFiltersEl).forEach((btn) => btn.setAttribute('aria-pressed', String(btn === button)));
      applyArchiveFilter(button.dataset.filter);
    });

  }

  /* ------------------------------------------------------------------ lightbox */
  const lightbox = $('#lightbox');
  const lightboxPanel = $('#lbPanel');
  const lbImg = $('#lbImg');
  const lbCaption = $('#lbCaption');
  const lbCount = $('#lbCount');
  const lbPrev = $('#lbPrev');
  const lbNext = $('#lbNext');
  const lbClose = $('#lbClose');
  const lbBackdrop = $('#lbBackdrop');
  const lightboxOpen = { value: false };
  let lbPosition = 0;
  let lbList = [];
  let lbTrigger = null;

  function setLightboxImage(position) {
    const item = PHOTOS[lbList[position]];
    if (!item) return;
    lbPosition = position;
    if (lbImg) {
      lbImg.src = item.full || item.src;
      lbImg.alt = item.alt || item.title;
    }
    if (lbCaption) lbCaption.textContent = item.title;
    if (lbCount) lbCount.textContent = `${position + 1} / ${lbList.length}`;
    const single = lbList.length <= 1;
    if (lbPrev) lbPrev.disabled = single;
    if (lbNext) lbNext.disabled = single;
  }

  function openLightbox(photoIndex, trigger, list = activePhotos) {
    if (!lightbox) return;
    const position = list.indexOf(photoIndex);
    if (position < 0) return;
    lbTrigger = trigger || null;
    lbList = list.slice();
    setLightboxImage(position);
    lightbox.hidden = false;
    document.body.classList.add('is-locked');
    lightboxOpen.value = true;
    window.requestAnimationFrame(() => {
      if (lightboxPanel) lightboxPanel.focus({ preventScroll: true });
    });
  }

  function closeLightbox() {
    if (!lightbox || !lightboxOpen.value) return;
    lightbox.hidden = true;
    document.body.classList.remove('is-locked');
    lightboxOpen.value = false;
    if (lbTrigger && typeof lbTrigger.focus === 'function') lbTrigger.focus();
    lbTrigger = null;
  }

  function stepLightbox(direction) {
    if (lbList.length < 2) return;
    const next = (lbPosition + direction + lbList.length) % lbList.length;
    setLightboxImage(next);
  }

  if (lightbox) {
    if (galleryGrid) {
      galleryGrid.addEventListener('click', (event) => {
        const card = event.target.closest('.g-card');
        if (!card) return;
        openLightbox(Number(card.dataset.photo), card);
      });
    }

    if (archiveGrid) {
      archiveGrid.addEventListener('click', (event) => {
        const tile = event.target.closest('.a-tile');
        if (!tile) return;
        openLightbox(Number(tile.dataset.photo), tile, archiveVisible);
      });
    }

    if (lbClose) lbClose.addEventListener('click', closeLightbox);
    if (lbBackdrop) lbBackdrop.addEventListener('click', closeLightbox);
    if (lbPrev) lbPrev.addEventListener('click', () => stepLightbox(-1));
    if (lbNext) lbNext.addEventListener('click', () => stepLightbox(1));

    document.addEventListener('keydown', (event) => {
      if (!lightboxOpen.value) return;
      if (event.key === 'Escape') {
        closeLightbox();
        return;
      }
      if (event.key === 'ArrowLeft') {
        stepLightbox(-1);
        return;
      }
      if (event.key === 'ArrowRight') {
        stepLightbox(1);
        return;
      }
      if (event.key !== 'Tab' || !lightbox) return;
      const focusables = $$('button:not([disabled])', lightbox);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!lightbox.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  /* ------------------------------------------------------------------ videos */
  const videoGrid = $('#videoGrid');
  const videoArchiveGrid = $('#videoArchiveGrid');
  const videoTotal = $('#videoTotal');
  const videosDisclosure = $('#all-videos');
  const videosSummaryCount = $('#videosSummaryCount');
  let videoArchiveRendered = false;
  const videoModal = $('#videoModal');
  const vmVideo = $('#vmVideo');
  const vmTitle = $('#vmTitle');
  const vmDesc = $('#vmDesc');
  const vmClose = $('#vmClose');
  const vmBackdrop = $('#vmBackdrop');
  const vmPanel = $('#vmPanel');
  const videoOpen = { value: false };
  let vmTrigger = null;

  const videoRotations = [-1.0, 0.9, -0.6, 1.0, -0.8, 0.7, -0.5];
  const videoCardMarkup = (item, index, archive = false) => `
    <button class="v-card${archive ? ' va-card' : ''}${item.wide ? ' is-wide' : ''}" type="button" data-video="${index}" style="--rot:${videoRotations[index % videoRotations.length]}deg;--tint:${item.tint};--ar:${item.ratio}" aria-label="播放视频：${escapeHtml(item.title)}">
      <span class="v-media">
        <img src="${item.poster}" width="${item.posterWidth}" height="${item.posterHeight}" alt="" loading="lazy" decoding="async">
        <span class="v-play" aria-hidden="true">▶</span>
        <span class="v-duration">${escapeHtml(item.durationLabel)}</span>
      </span>
      <span class="v-cap"><strong>${escapeHtml(item.title)}</strong><span>${escapeHtml(item.desc)}</span></span>
    </button>
  `;
  const homeVideoIds = ['v02', 'v03', 'v05'];
  const curatedVideos = homeVideoIds.map(id => VIDEOS.findIndex(item => item.id === id))
    .filter(index => index >= 0).map(index => ({ item: VIDEOS[index], index }));

  if (videoGrid) {
    videoGrid.innerHTML = curatedVideos.map(({ item, index }) => videoCardMarkup(item, index)).join('');
  }
  function renderFullVideoArchive() {
    if (!videoArchiveGrid || videoArchiveRendered) return;
    videoArchiveRendered = true;
    videoArchiveGrid.innerHTML = VIDEOS.map((item, index) => videoCardMarkup(item, index, true)).join('');
  }
  if (videosDisclosure) {
    videosDisclosure.hidden = !VIDEOS.length;
    videosDisclosure.addEventListener('toggle', () => { if (videosDisclosure.open) renderFullVideoArchive(); });
    if (videosDisclosure.open) renderFullVideoArchive();
  } else renderFullVideoArchive();
  if (videoTotal) videoTotal.textContent = `${VIDEOS.length} 段`;
  if (videosSummaryCount) videosSummaryCount.textContent = `${VIDEOS.length} 段`;

  // 保留旧 #all-photos / #all-videos 链接的直接进入能力。
  function openLinkedArchive() {
    if (location.hash === '#all-photos' && photosDisclosure) { photosDisclosure.open = true; }
    if (location.hash === '#all-videos' && videosDisclosure) { videosDisclosure.open = true; }
  }
  window.addEventListener('hashchange', openLinkedArchive);
  openLinkedArchive();

  function openVideoModal(videoIndex, trigger) {
    const item = VIDEOS[videoIndex];
    if (!item || !videoModal || !vmVideo || lightboxOpen.value) return;
    vmTrigger = trigger || null;
    videoModal.classList.toggle('is-wide', Boolean(item.wide));
    if (vmTitle) vmTitle.textContent = item.title;
    if (vmDesc) vmDesc.textContent = item.desc;
    vmVideo.poster = item.poster;
    vmVideo.src = item.src;
    videoModal.hidden = false;
    document.body.classList.add('is-locked');
    videoOpen.value = true;
    const playPromise = vmVideo.play();
    if (playPromise && typeof playPromise.catch === 'function') playPromise.catch(() => {});
    window.requestAnimationFrame(() => {
      if (vmPanel) vmPanel.focus({ preventScroll: true });
    });
  }

  function closeVideoModal() {
    if (!videoModal || !videoOpen.value) return;
    if (vmVideo) {
      vmVideo.pause();
      vmVideo.removeAttribute('src');
      vmVideo.load();
    }
    videoModal.hidden = true;
    document.body.classList.remove('is-locked');
    videoOpen.value = false;
    if (vmTrigger && typeof vmTrigger.focus === 'function') vmTrigger.focus();
    vmTrigger = null;
  }

  if (videoModal) {
    const onVideoGridClick = (event) => {
      const card = event.target.closest('.v-card');
      if (!card) return;
      openVideoModal(Number(card.dataset.video), card);
    };
    if (videoGrid) videoGrid.addEventListener('click', onVideoGridClick);
    if (videoArchiveGrid) videoArchiveGrid.addEventListener('click', onVideoGridClick);

    if (vmClose) vmClose.addEventListener('click', closeVideoModal);
    if (vmBackdrop) vmBackdrop.addEventListener('click', closeVideoModal);
    if (vmVideo) {
      vmVideo.addEventListener('error', () => {
        if (videoOpen.value) showToast('这个视频暂时播不了，换一个试试。');
      });
    }

    document.addEventListener('keydown', (event) => {
      if (!videoOpen.value) return;
      if (event.key === 'Escape') {
        closeVideoModal();
        return;
      }
      if (event.key !== 'Tab') return;
      const focusables = $$('button:not([disabled]), video', videoModal);
      if (!focusables.length) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      if (!videoModal.contains(document.activeElement)) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  /* ------------------------------------------------------------------ guestbook */
  const GUEST_KEY = 'ilovhui2-guestbook-v1';
  const GUEST_API = 'api/guests';      // 同源相对路径：挂在子目录下也能用
  const STAMP_TINTS = {
    '🐾': '#FFD166',
    '🐟': '#9AD3F5',
    '🧶': '#FFB3C7',
    '❤️': '#FFC9A6'
  };
  const SEED_GUESTS = [
    { name: '焕佳', message: '欢迎回家，灰灰。以后这里就是你的地盘。', stamp: '🐾', date: '2026.09', seed: true },
    { name: '文卓', message: '三块毯子都给你准备好了，随便抓。', stamp: '🧶', date: '2026.09', seed: true },
    { name: '灰灰', message: '喵。（翻译：饭呢？）', stamp: '🐟', date: '2026.12', seed: true }
  ];

  const guestForm = $('#guestForm');
  const guestName = $('#guestName');
  const guestMessage = $('#guestMessage');
  const guestCount = $('#guestCount');
  const guestError = $('#guestError');
  const guestList = $('#guestList');
  const guestNote = $('.local-note');

  const isValidGuest = (guest) => guest && typeof guest.name === 'string' && typeof guest.message === 'string';

  /** 服务器 / 本地缓存共用一套形状，渲染层不用关心来源。 */
  function normalizeGuest(guest) {
    return {
      name: String(guest.name).slice(0, 12),
      message: String(guest.message).slice(0, 120),
      stamp: STAMP_TINTS[guest.stamp] ? guest.stamp : '🐾',
      date: typeof guest.date === 'string' ? guest.date : formatDate(new Date())
    };
  }

  function loadLocalGuests() {
    try {
      const raw = window.localStorage.getItem(GUEST_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(isValidGuest).map(normalizeGuest);
    } catch (error) {
      return [];
    }
  }

  function saveLocalGuests(guests) {
    try {
      window.localStorage.setItem(GUEST_KEY, JSON.stringify(guests));
    } catch (error) {
      // Storage can be blocked (private mode / file:// in some browsers); keep the
      // in-memory list so the page still works for this visit.
    }
  }

  let savedGuests = loadLocalGuests();
  let guestSource = 'local';   // 'server' = 留言写在服务器本地 JSON 文件里

  function setGuestNote() {
    if (!guestNote) return;
    guestNote.textContent = guestSource === 'server'
      ? '留言存在灰灰自己的服务器上（一个 JSON 文件，没上数据库），下次谁打开都看得见。'
      : '服务器暂时没接上，留言先存在你这台设备的浏览器里（localStorage）；接上后才会同步给所有人。';
  }

  async function fetchGuests() {
    try {
      const res = await fetch(`${GUEST_API}?_=${Date.now()}`, {
        headers: { accept: 'application/json' },
        cache: 'no-store'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const list = Array.isArray(data && data.guests) ? data.guests : [];
      savedGuests = list.filter(isValidGuest).map(normalizeGuest);
      guestSource = 'server';
      saveLocalGuests(savedGuests);   // 断网时至少还能看到上次的内容
    } catch (error) {
      guestSource = 'local';
    }
    setGuestNote();
    renderGuests();
  }

  function renderGuests() {
    if (!guestList) return;
    // 服务器里已经有 seed 了，别再拼一遍；本地降级时才把 seed 垫在前面
    const guests = guestSource === 'server' ? savedGuests : savedGuests.concat(SEED_GUESTS);
    guestList.replaceChildren();

    if (!guests.length) {
      const empty = document.createElement('p');
      empty.className = 'guest-empty';
      empty.textContent = '还没有留言。第一个夸灰灰的人会是谁呢？';
      guestList.appendChild(empty);
      return;
    }

    guests.forEach((guest) => {
      const card = document.createElement('article');
      card.className = 'guest-card';
      card.style.setProperty('--tint', STAMP_TINTS[guest.stamp] || '#FFD166');

      const stamp = document.createElement('span');
      stamp.className = 'guest-stamp';
      stamp.setAttribute('aria-hidden', 'true');
      stamp.textContent = guest.stamp;

      const body = document.createElement('div');
      body.className = 'guest-body';

      const header = document.createElement('header');
      const name = document.createElement('strong');
      name.textContent = guest.name;
      const time = document.createElement('time');
      time.textContent = guest.date;
      header.append(name, time);

      const message = document.createElement('p');
      message.textContent = guest.message;

      body.append(header, message);
      card.append(stamp, body);
      guestList.appendChild(card);
    });
  }

  function updateGuestCount() {
    if (guestCount && guestMessage) guestCount.textContent = `${guestMessage.value.length} / 120`;
  }

  if (guestForm && guestName && guestMessage && guestError && guestList) {
    guestMessage.addEventListener('input', () => {
      updateGuestCount();
      guestError.textContent = '';
    });
    guestName.addEventListener('input', () => {
      guestError.textContent = '';
    });

    guestForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const name = guestName.value.trim();
      const message = guestMessage.value.trim();

      if (!name) {
        guestError.textContent = '先告诉灰灰你是谁吧。';
        guestName.focus();
        return;
      }
      if (!message) {
        guestError.textContent = '总得说点什么吧，夸它可爱也行。';
        guestMessage.focus();
        return;
      }
      if (name.length > 12 || message.length > 120) {
        guestError.textContent = '称呼最多 12 个字，留言最多 120 个字。';
        return;
      }

      const stampInput = guestForm.querySelector('input[name="stamp"]:checked');
      const stamp = stampInput ? stampInput.value : '🐾';
      const payload = { name, message, stamp: STAMP_TINTS[stamp] ? stamp : '🐾' };

      submitGuest(payload);
    });

    async function submitGuest(payload) {
      const btn = guestForm.querySelector('button[type="submit"]');
      if (btn) btn.disabled = true;
      guestError.textContent = '';
      try {
        const res = await fetch(GUEST_API, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.ok) throw new Error(
          (data && data.error ? data.error : `HTTP ${res.status}`) +
          (data && data.stage ? ` [stage=${data.stage} code=${data.code ?? ''}]` : '')
        );

        savedGuests = [normalizeGuest(data.guest)].concat(savedGuests);
        guestSource = 'server';
        saveLocalGuests(savedGuests);
        setGuestNote();
        guestMessage.value = '';
        updateGuestCount();
        showToast('留言已盖章，灰灰看到了（大概）。');
      } catch (error) {
        // 服务器没接上 / 被限流：本地先存，不打断心情
        const reason = String(error && error.message ? error.message : '');
        if (/HTTP 4|慢一点|额度|不许|太长/.test(reason)) {
          guestError.textContent = reason.replace(/^HTTP \d+\s*/, '') || '这条留言没送出去，换个说法再试。';
          return;
        }
        savedGuests.unshift(normalizeGuest(Object.assign({ date: formatDate(new Date()) }, payload)));
        guestSource = 'local';
        saveLocalGuests(savedGuests);
        setGuestNote();
        showToast('服务器没接上，先存在你这台设备里了。' + (reason.includes('[stage=') ? ' ' + reason.slice(reason.indexOf('[stage=')) : ''));
      } finally {
        if (btn) btn.disabled = false;
        renderGuests();
      }
    }
  }

  renderGuests();
  updateGuestCount();
  fetchGuests();

  /* ------------------------------------------------------------------ fish bank */
  const FISH_KEY = 'ilovhui2-fish-v1';
  const fishBtn = $('#fishBtn');
  const fishCountEl = $('#fishCount');
  let fishCount = 0;

  try {
    const stored = Number.parseInt(window.localStorage.getItem(FISH_KEY) || '0', 10);
    fishCount = Number.isFinite(stored) && stored > 0 ? stored : 0;
  } catch (error) {
    fishCount = 0;
  }

  if (fishCountEl) fishCountEl.textContent = String(fishCount);

  function addFish() {
    fishCount += 1;
    if (fishCountEl) fishCountEl.textContent = String(fishCount);
    try {
      window.localStorage.setItem(FISH_KEY, String(fishCount));
    } catch (error) {
      // Same as the guestbook: in-memory fallback.
    }
    if (fishBtn) {
      fishBtn.classList.remove('is-bump');
      void fishBtn.offsetWidth;
      fishBtn.classList.add('is-bump');
    }
    showToast(`小鱼干 +1。灰灰的小金库现在有 ${fishCount} 根了。`);
  }

  if (fishBtn) fishBtn.addEventListener('click', addFish);

  /* ------------------------------------------------------------------ easter egg buttons */
  $$('.egg-btn').forEach((button) => {
    button.addEventListener('click', () => {
      const egg = button.dataset.egg;
      if (egg === 'purr') {
        const hero = $('.hero');
        if (hero) hero.scrollIntoView({ behavior: prefersReduced() ? 'auto' : 'smooth', block: 'start' });
        window.setTimeout(purr, prefersReduced() ? 50 : 550);
      } else if (egg === 'fish') {
        addFish();
      }
    });
  });

  /* ------------------------------------------------------------------ click paws */
  const PAW_SVG = '<svg viewBox="0 0 40 40" aria-hidden="true"><ellipse cx="20" cy="26" rx="10" ry="8" fill="#FF8A5B"/><circle cx="10" cy="17" r="4" fill="#FF8A5B"/><circle cx="17" cy="12" r="4" fill="#FF8A5B"/><circle cx="24" cy="12" r="4" fill="#FF8A5B"/><circle cx="31" cy="17" r="4" fill="#FF8A5B"/></svg>';
  let lastPawAt = 0;
  let pawSeed = 0;

  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (prefersReduced()) return;
    if (lightboxOpen.value || videoOpen.value) return;
    const target = event.target;
    if (target && target.closest && target.closest('a, button, input, textarea, select, label, [role="button"]')) return;
    // 撸猫区自己会画爪印，别叠一层全站点击彩蛋
    if (target && target.closest && target.closest('#petStage')) return;

    const now = performance.now();
    if (now - lastPawAt < 140) return;
    lastPawAt = now;

    const paw = document.createElement('span');
    paw.className = 'click-paw';
    paw.setAttribute('aria-hidden', 'true');
    paw.style.left = `${event.clientX}px`;
    paw.style.top = `${event.clientY}px`;
    paw.style.setProperty('--r', `${(pawSeed % 5) * 9 - 18}deg`);
    pawSeed += 1;
    paw.innerHTML = PAW_SVG;
    document.body.appendChild(paw);
    window.setTimeout(() => paw.remove(), 1000);
  });

  /* ------------------------------------------------------------------ reveal on scroll */
  function initReveal() {
    const elements = $$('.reveal');
    if (!elements.length) return;
    if (prefersReduced() || !('IntersectionObserver' in window)) {
      elements.forEach((el) => el.classList.add('is-visible'));
      return;
    }
    const observer = new IntersectionObserver((entries, obs) => {
      entries.forEach((entry) => {
        if (!entry.isIntersecting) return;
        entry.target.classList.add('is-visible');
        obs.unobserve(entry.target);
      });
    }, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
    elements.forEach((el) => observer.observe(el));
  }

  initReveal();
})();
