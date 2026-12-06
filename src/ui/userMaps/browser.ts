// Community library, opened from New game or Simulation → World.
import './userMaps.css';
import communityIndex from '../../../public/maps/community/index.json';
import { FREESTYLE_COURSE, MAP_FILTERS, matchesMapFilter, type CourseSummary, type MapFilter } from '../../maps/library';
import { hasMap, MAPS, preloadMap } from '../../maps/maps';
import { cachedUserMaps, fetchUserMap, isUserMapId, listUserMaps, loadMapFavorites, parseMapRef, previewUrl, removeCachedUserMap, saveMapFavorites, shareLink, userMapInfo, type CachedUserMap, type MapFavorite, type UserMapSummary } from '../../net/userMaps';
import { el, openModal } from '../dom';
import { focusEl } from '../menu/nav';
import { consentDialog, disclaimerAccepted, notice, reportDialog, userBadge } from './dialogs';

const kib = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MiB` : `${Math.max(1, Math.round(n / 1024))} KiB`);

async function copy(text: string, btn: HTMLElement) {
  const was = btn.textContent;
  try { await navigator.clipboard.writeText(text); btn.textContent = 'Copied'; } catch { btn.textContent = 'Copy failed'; }
  setTimeout(() => { btn.textContent = was; }, 1500);
}

/** A small modal while something loads; returns its close(). */
function busy(text: string): () => void {
  const card = el('div', { class: 'gm-modal-card' }, el('h2', {}, 'User map'), el('p', { role: 'status' }, text));
  const m = openModal({ label: text, card, onCancel: () => {}, className: 'um' });
  return m.close;
}

/**
 * Load user map `id` after the pilot agrees: a consent card (with the disclaimer the first time),
 * skipped for a map already on this device once the disclaimer is accepted. Resolves the map id
 * once it is registered, or null (declined, or it failed: the pilot was told why).
 */
export async function confirmAndFetch(id: string, o: { title?: string; lead?: string; known?: UserMapSummary | null } = {}): Promise<string | null> {
  const onDevice = (await cachedUserMaps()).find((m) => m.id === id);
  if (!(onDevice && disclaimerAccepted())) {
    let info: { id: string; name: string; author: string; license?: string; description?: string } | null = o.known ?? onDevice ?? null;
    if (!info) {
      const done = busy('Looking up the map…');
      const r = await userMapInfo(id);
      done();
      if (!r.map) { await notice('User map unavailable', r.error ?? 'The map could not be found.'); return null; }
      if (r.map.status !== 'ok') { await notice('User map unavailable', r.map.status === 'hidden' ? 'This user map is hidden after reports while it is reviewed.' : 'This user map was removed.'); return null; }
      info = r.map;
    }
    if (!(await consentDialog({ title: o.title ?? 'Load a user map?', lead: o.lead, map: info }))) return null;
  }
  const done = busy('Loading the user map…');
  try { await fetchUserMap(id); return id; }
  catch (e) { done(); await notice('The user map could not be loaded', String((e as Error)?.message ?? e)); return null; }
  finally { done(); }
}

export interface CommunityLaunch { mapId: string; courseId: string; mode: 'race' | 'free' | 'freestyle' }

type Tab = 'bundled' | 'new' | 'popular' | 'favorites' | 'device';
const TABS: [Tab, string][] = [['bundled', 'Bundled'], ['new', 'Newest'], ['popular', 'Most flown'], ['favorites', 'Favorites'], ['device', 'On this device']];
const FILTER_NAMES: Record<MapFilter, string> = { race: 'Race', freestyle: 'Freestyle', whoop: 'Whoop' };
let lastTab: Tab = 'bundled';

interface LibraryMap {
  id: string; name: string; author: string; license: string; version?: string; description?: string; tags?: string[];
  courses?: CourseSummary[]; preview?: string; size?: number; downloads?: number; cached?: boolean; summary?: UserMapSummary;
}

const base = import.meta.env.BASE_URL;
const bundled = communityIndex.maps.filter((m) => hasMap(m.id)).map((m): LibraryMap => ({ ...m, preview: m.preview ? base + m.preview : undefined }));
const fromSummary = (m: UserMapSummary): LibraryMap => ({ ...m, preview: m.preview ? previewUrl(m.id) : undefined, summary: m });
const fromCache = (m: CachedUserMap): LibraryMap => ({ ...m, preview: m.preview ? previewUrl(m.id) : undefined, cached: true });

function favoriteRecord(m: LibraryMap): MapFavorite {
  return { id: m.id, summary: isUserMapId(m.id) ? m.summary ?? {
    id: m.id, name: m.name, author: m.author, license: m.license, description: m.description ?? '', tags: m.tags ?? [], courses: m.courses,
    preview: !!m.preview, version: m.version ?? '', size: m.size ?? 0, created: 0, downloads: 0, listed: false, status: 'ok',
  } : undefined };
}

function preview(m: LibraryMap): HTMLElement | null {
  return m.preview ? el('img', { src: m.preview, alt: '', loading: 'lazy', onerror: (e: Event) => (e.target as HTMLElement).remove() }) : null;
}

/** onPick selects a loaded map. onLaunch starts a local session with the chosen course. */
export function openUserMapBrowser(o: { current?: string; onPick(id: string): void; onLaunch?(choice: CommunityLaunch): void | Promise<void> }): void {
  const card = el('div', { class: 'gm-modal-card wide' });
  const close = () => { clearTimeout(qTimer); seq++; modal.close(); };
  const status = el('p', { class: 'um-status', role: 'status', 'aria-live': 'polite' });
  const list = el('div', { class: 'um-list' });
  const more = el('button', { class: 'gm-btn ghost', hidden: true, onclick: () => {
    if (!more.hasAttribute('aria-disabled')) void fill(false);
  } }, 'Load more');
  const q = el('input', { class: 'gm-input', type: 'search', placeholder: 'Search by name or author', 'aria-label': 'Search community maps', maxlength: 64 });
  const ref = el('input', { class: 'gm-input', placeholder: 'User map ID or link', 'aria-label': 'User map ID or link', spellcheck: 'false', autocomplete: 'off' });
  let tab: Tab = lastTab, mode: MapFilter | undefined, cursor: string | null = null, seq = 0;
  let qTimer: ReturnType<typeof setTimeout> | undefined;
  let favorites = loadMapFavorites();
  let opening = false;

  const tabs = el('div', { class: 'gm-tabs um-tabs', role: 'group', 'aria-label': 'Map source' });
  for (const [id, label] of TABS) {
    const btn = el('button', { class: 'gm-tab', 'data-autofocus': tab === id, 'aria-pressed': String(tab === id), onclick: () => {
      tab = lastTab = id;
      tabs.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-pressed', 'true');
      void fill(true);
    } }, label);
    tabs.append(btn);
  }
  const filters = el('div', { class: 'um-filters', role: 'group', 'aria-label': 'Map type' });
  for (const id of [undefined, ...MAP_FILTERS]) {
    const btn = el('button', { class: 'gm-btn sm ghost', 'aria-pressed': String(id === mode), onclick: () => {
      mode = id;
      filters.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-pressed', 'true');
      void fill(true);
    } }, id ? FILTER_NAMES[id] : 'All types');
    filters.append(btn);
  }

  const prepare = async (id: string, known?: UserMapSummary): Promise<boolean> => {
    if (isUserMapId(id) && !(await confirmAndFetch(id, { known }))) return false;
    const done = isUserMapId(id) ? () => {} : busy('Loading the map…');
    try {
      await preloadMap(id);
      return modal.root.isConnected && !modal.root.closest('.gm.hidden');
    } catch (e) {
      done();
      await notice('Map unavailable', String((e as Error)?.message ?? e));
      return false;
    } finally { done(); }
  };

  const useMap = async (id: string, known?: UserMapSummary, launch?: Omit<CommunityLaunch, 'mapId'>, details?: ReturnType<typeof openModal>) => {
    if (opening) return;
    opening = true;
    try {
      if (!(await prepare(id, known)) || (details && !details.root.isConnected)) return;
      if (launch?.mode === 'race' || launch?.mode === 'freestyle') {
        const map = MAPS[id]();
        const gates = launch.courseId ? map.courses?.find((course) => course.id === launch.courseId)?.gates : map.gates;
        const available = launch.mode === 'freestyle' ? gates?.some((gate) => gate.kind !== 'flag') : gates?.length;
        if (!available) { await notice('Course unavailable', 'The loaded map has no usable openings for this course.'); return; }
      }
      details?.close();
      close();
      if (launch && o.onLaunch) await o.onLaunch({ mapId: id, ...launch });
      else o.onPick(id);
    } catch (e) { await notice('Map unavailable', String((e as Error)?.message ?? e)); }
    finally { opening = false; }
  };

  const showDetails = (initial: LibraryMap) => {
    let m = initial;
    const detail = el('div', { class: 'gm-modal-card um-detail' });
    const dismiss = () => details.close();
    const renderDetails = () => {
      const back = el('button', { class: 'gm-btn ghost', 'data-autofocus': true, onclick: dismiss }, 'Back');
      const actions = el('div', { class: 'gm-actions' },
        el('button', { class: 'gm-btn', onclick: () => void useMap(m.id, m.summary, undefined, details) }, 'Select map'),
        o.onLaunch ? el('button', { class: 'gm-btn primary', onclick: () => void useMap(m.id, m.summary, { mode: 'free', courseId: '' }, details) }, 'Free flight') : null);
      const courseList = el('div', { class: 'um-courses' });
      if (m.courses === undefined) {
        const load = el('button', { class: 'gm-btn sm', onclick: async () => {
          if (opening) return;
          opening = true;
          const lookingWithPad = load.classList.contains('is-focus');
          load.setAttribute('aria-disabled', 'true');
          load.textContent = 'Loading course details…';
          try {
            if (!(await prepare(m.id, m.summary)) || !details.root.isConnected) return;
            const { info } = await fetchUserMap(m.id);
            if (!details.root.isConnected) return;
            m = { ...m, ...info, preview: info.preview ? previewUrl(m.id) : undefined };
            if (m.summary) m.summary = { ...m.summary, ...info };
            if (favorites.some((favorite) => favorite.id === m.id)) {
              favorites = favorites.map((favorite) => favorite.id === m.id ? favoriteRecord(m) : favorite);
              saveMapFavorites(favorites);
            }
            renderDetails();
            const firstAction = detail.querySelector<HTMLElement>('.um-courses button, .um-courses ~ .gm-actions button');
            if (firstAction && lookingWithPad) focusEl(firstAction);
            else firstAction?.focus();
          } catch (e) { await notice('Course details unavailable', String((e as Error)?.message ?? e)); }
          finally {
            opening = false;
            load.removeAttribute('aria-disabled');
            load.textContent = 'Load course details';
          }
        } }, 'Load course details');
        courseList.append(load);
      } else if (!m.courses.length) courseList.append(el('p', { class: 'ts' }, 'No timed courses.'));
      else for (const course of m.courses) {
        const freestyle = course.id === FREESTYLE_COURSE;
        courseList.append(el('div', { class: 'um-course' }, el('div', {},
          el('strong', {}, course.name),
          el('div', { class: 'ts' }, `${course.gates} ${freestyle ? 'marked openings' : course.gates === 1 ? 'gate' : 'gates'}${course.spawn ? ` · Start at ${course.spawn}` : ''}`)),
        o.onLaunch ? el('button', { class: 'gm-btn sm primary', 'aria-label': `${freestyle ? 'Fly' : 'Race'} ${course.name}`,
          onclick: () => void useMap(m.id, m.summary, { mode: freestyle ? 'freestyle' : 'race', courseId: course.id }, details) }, freestyle ? 'Score gaps' : 'Race') : null));
      }
      const copyButton = el('button', { class: 'gm-btn sm ghost', onclick: () => void copy(shareLink(m.id), copyButton) }, 'Copy link');
      detail.replaceChildren(...[back, el('h2', {}, m.name), preview(m), el('p', { class: 'ts' }, `By ${m.author} · ${m.license}${m.version ? ` · v${m.version}` : ''}`),
        isUserMapId(m.id) ? userBadge() : null, m.description ? el('p', {}, m.description) : null,
        el('h3', {}, 'Courses'), courseList,
        isUserMapId(m.id) ? el('div', { class: 'um-row' }, copyButton, el('button', { class: 'gm-btn sm ghost', onclick: () => void reportDialog(m) }, 'Report'),
          m.cached ? el('button', { class: 'gm-btn sm ghost', onclick: async () => { await removeCachedUserMap(m.id); dismiss(); void fill(true); } }, 'Remove download') : null) : null,
        actions].filter((node) => node !== null));
    };
    // Prepare the DOM before opening so focus lands on the first action.
    renderDetails();
    const details = openModal({ label: m.name, card: detail, onCancel: dismiss, className: 'um' });
  };

  const mapCard = (m: LibraryMap) => {
    const isFavorite = () => favorites.some((item) => item.id === m.id);
    const markFavorite = () => {
      const saved = isFavorite();
      favorite.setAttribute('aria-pressed', String(saved));
      favorite.setAttribute('aria-label', `${saved ? 'Remove' : 'Add'} ${m.name} ${saved ? 'from' : 'to'} favorites`);
      favorite.textContent = saved ? '★' : '☆';
    };
    const favorite = el('button', { class: 'gm-btn sm ghost um-star', onclick: () => {
      favorites = isFavorite() ? favorites.filter((item) => item.id !== m.id) : [favoriteRecord(m), ...favorites].slice(0, 100);
      saveMapFavorites(favorites);
      markFavorite();
      if (tab === 'favorites') {
        const card = favorite.closest('.um-card')!;
        const adjacent = (card.nextElementSibling ?? card.previousElementSibling)?.querySelector<HTMLElement>('.um-star');
        const target = adjacent ?? tabs.querySelector<HTMLElement>('[aria-pressed="true"]');
        if (favorite.classList.contains('is-focus')) focusEl(target);
        else target?.focus();
        card.remove();
        if (!list.childElementCount) status.textContent = q.value.trim() || mode ? 'No matching maps.' : 'Favorite maps to find them here.';
      }
    } });
    markFavorite();
    const race = mode !== 'freestyle' ? m.courses?.find((course) => course.id !== FREESTYLE_COURSE) : undefined;
    const freestyle = mode === 'freestyle' ? m.courses?.find((course) => course.id === FREESTYLE_COURSE) : undefined;
    const details = el('button', { class: 'gm-btn sm ghost', 'aria-label': `Details for ${m.name}`, onclick: () => showDetails(m) }, 'Details');
    return el('article', { class: 'um-card' }, preview(m),
      el('div', { class: 'um-card-top' }, el('h3', { class: 'tt' }, m.name), favorite),
      el('span', { class: 'ts' }, `By ${m.author} · ${m.license}`),
      el('span', { class: 'ts' }, [m.cached ? 'Downloaded' : '', m.size ? kib(m.size) : '',
        m.downloads !== undefined ? `${m.downloads} download${m.downloads === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ')),
      el('div', { class: 'um-badges' }, ...MAP_FILTERS.filter((id) => matchesMapFilter(m, id)).map((id) => el('span', { class: 'gm-badge' }, FILTER_NAMES[id])),
        isUserMapId(m.id) ? userBadge() : null),
      el('div', { class: 'gm-actions' }, details, o.onLaunch ? el('button', { class: 'gm-btn sm primary',
        onclick: () => void useMap(m.id, m.summary, { mode: race ? 'race' : freestyle ? 'freestyle' : 'free', courseId: race?.id ?? freestyle?.id ?? '' }) },
      race ? 'Race' : freestyle ? 'Score gaps' : 'Fly') :
        el('button', { class: 'gm-btn sm primary', onclick: () => void useMap(m.id, m.summary) }, o.current === m.id ? 'Selected' : 'Select')));
  };

  const fill = async (reset: boolean) => {
    clearTimeout(qTimer);
    const n = ++seq;
    if (reset) { cursor = null; list.replaceChildren(); more.hidden = true; }
    more.setAttribute('aria-disabled', 'true');
    status.textContent = 'Loading…';
    const source = tab, search = q.value.trim(), filter = mode;
    const [cached, remote] = await Promise.all([
      source === 'bundled' ? [] : cachedUserMaps(),
      source === 'new' || source === 'popular' ? listUserMaps({ sort: source, cursor, q: search, mode: filter }) : null,
    ]);
    if (n !== seq) return;
    more.removeAttribute('aria-disabled');
    const cache = new Map(cached.map((m) => [m.id, fromCache(m)]));
    const withCache = (m: LibraryMap): LibraryMap => {
      const local = cache.get(m.id);
      return local ? { ...m, courses: m.courses ?? local.courses, cached: true } : m;
    };
    let maps: LibraryMap[];
    if (remote) {
      if (remote.error) { status.textContent = remote.error; more.hidden = !cursor; return; }
      maps = remote.maps.map((m) => withCache(fromSummary(m)));
      cursor = remote.next;
    } else {
      const term = search.toLowerCase();
      if (source === 'bundled') maps = bundled;
      else if (source === 'device') maps = [...cache.values()];
      else maps = favorites.flatMap(({ id, summary }) => {
        const map = summary ? withCache(fromSummary(summary)) : bundled.find((m) => m.id === id);
        return map ? [map] : [];
      });
      maps = maps.filter((m) => (!filter || matchesMapFilter(m, filter)) && (!term || m.name.toLowerCase().includes(term) || m.author.toLowerCase().includes(term)));
    }
    const present = new Set([...list.children].map((node) => (node as HTMLElement).dataset.mapId));
    let firstNew: HTMLElement | undefined;
    for (const m of maps) {
      if (present.has(m.id)) continue;
      const tile = mapCard(m);
      firstNew ??= tile;
      tile.dataset.mapId = m.id;
      present.add(m.id);
      list.append(tile);
    }
    if (document.activeElement === more) {
      const target = firstNew?.querySelector('button') ?? (!cursor ? ref : null);
      if (target && more.classList.contains('is-focus')) focusEl(target);
      else target?.focus();
    }
    more.hidden = !cursor;
    status.textContent = list.childElementCount ? '' : search || filter ? (cursor ? 'No matches on this page.' : 'No matching maps.') :
      source === 'favorites' ? 'Favorite maps to find them here.' : source === 'device' ? 'No downloaded maps yet.' : 'No maps to show.';
  };
  q.addEventListener('input', () => {
    clearTimeout(qTimer);
    seq++;
    qTimer = setTimeout(() => void fill(true), 300);
  });
  const openRef = () => {
    const id = parseMapRef(ref.value);
    if (!id) { status.textContent = 'Enter a user map ID beginning with u- or a user map link.'; ref.focus(); return; }
    void useMap(id);
  };
  ref.addEventListener('keydown', (e) => { if (e.key === 'Enter') openRef(); });

  card.append(
    el('h2', {}, 'Community maps'), tabs, el('div', { class: 'um-row um-toolbar' }, q, filters), status, list, more,
    el('div', { class: 'um-link' }, ref, el('button', { class: 'gm-btn', onclick: openRef }, 'Open link')),
    el('div', { class: 'gm-actions' }, el('button', { class: 'gm-btn ghost', onclick: close }, 'Close')));
  const modal = openModal({ label: 'Community maps', card, onCancel: close, className: 'um' });
  void fill(true);
}
