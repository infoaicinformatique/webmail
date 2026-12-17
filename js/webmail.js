/* Webmail Exchange for Nextcloud – main UI (vanilla JS, no build step) */
(function () {
	'use strict'

	/** Translated text (Nextcloud l10n: l10n/<language>.js); the French text is the key. */
	const _ = (s, vars) => (window.t ? window.t('webmail', s, vars, undefined, { escape: false }) : s)
	const locale = () => ((window.OC && OC.getLanguage && OC.getLanguage()) || 'fr').replace('_', '-')

	const BASE = '/apps/webmail/api'
	const PAGE_SIZE = 50
	/** first rows of a folder never seen: shown sooner, the rest of the page follows at once */
	const FIRST_PAGE = 25
	/** unread messages at the top of the inbox loaded in advance while the browser is idle */
	const IDLE_PREFETCH = 5
	const REFRESH_MS = 120000
	const ROLE_ORDER = ['inbox', 'drafts', 'sentitems', 'junkemail', 'deleteditems', 'outbox']
	const ROLE_ICON = { inbox: '📥', drafts: '📝', sentitems: '📤', junkemail: '⚠️', deleteditems: '🗑️', outbox: '📮' }

	const state = {
		// folders whose messages show their remote images at once (the choice of « Comptes et signature »)
		imageFolders: { inbox: true, sentitems: true, other: true, junkemail: false },
		accounts: [],
		accountId: null,
		folders: [],
		folderId: 'inbox',
		messages: [],
		total: 0,
		hasMore: false,
		query: '',
		// search filters; all: every folder instead of the current one
		filters: { unread: false, attachments: false, flagged: false, since: '', all: false },
		// messages put aside (« Reporter »): id in « Reportés » → when it comes back (UTC)
		snoozes: new Map(),
		unified: false, // « Toutes les boîtes de réception »: the inboxes of every account in one list
		today: false, // « Aujourd'hui » shown in the reading pane
		filesView: false, // « Pièces jointes » shown in the reading pane
		vip: new Set(), // the priority senders of the account (addresses, lower case)
		vipView: false, // « Prioritaires » shown in the reading pane
		assistant: null, // what the Assistant of Nextcloud can do (summary, reply, translate), when there is one
		unifiedItems: [],
		pinned: new Map(), // id -> summary (with its folder): kept at the top of their folder
		savedSearches: [], // « Recherches enregistrées » of the account
		searchCounts: {}, // saved search id -> its unread messages
		showFilters: false,
		// the list grouped by conversation (one row each), remembered
		grouped: (() => { try { return localStorage.getItem('webmail.grouped') === '1' } catch (e) { return false } })(),
		// « Prioritaires / Autres » in the inbox (opt-in), and the tab shown
		focus: (() => { try { return localStorage.getItem('webmail.focus') === '1' } catch (e) { return false } })(),
		focusTab: 'priority',
		/** « Trier par »: « date-desc » (the default), « from-asc », « subject-asc », « size-desc »… */
		sort: (() => { try { return localStorage.getItem('webmail.sort') || 'date-desc' } catch (e) { return 'date-desc' } })(),
		selectedId: null,
		checked: new Set(), // messages ticked for a grouped action
		current: null, // opened message
		view: 'list', // mobile: list | detail
		loadingList: false,
		domains: [],
		isAdmin: false,
		module: 'mail', // mail | calendar | contacts
	}

	/** Browser time zone, sent with calendar requests (wall-clock times are interpreted in it). */
	const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } catch (e) { return 'UTC' } })()
	const MODULES = () => [
		{ id: 'mail', label: _('Courrier'), icon: '✉️' },
		{ id: 'calendar', label: _('Agenda'), icon: '📅' },
		{ id: 'contacts', label: _('Contacts'), icon: '👤' },
		{ id: 'tasks', label: _('Tâches'), icon: '✅' },
	]
	// calendar.js and contacts.js register themselves here
	window.WebmailModules = window.WebmailModules || {}

	let root, navEl, listEl, detailEl, refreshTimer

	// ------------------------------------------------------------------
	// caches: what was already seen is shown at once, then refreshed
	// ------------------------------------------------------------------

	/** "account|folder" -> { messages, total, hasMore, scrollTop } (lists without search) */
	const listCache = new Map()
	/** "account|item id" -> message (without remote images), most recent last */
	const msgCache = new Map()
	const MSG_CACHE_MAX = 100
	/** "account|item id" -> pending fetch (prefetch, not marked as read) */
	const msgPending = new Map()
	let listSeq = 0
	let listObserver = null

	const listKey = () => state.accountId + '|' + state.folderId + (grouped() ? '|conversations' : (state.sort !== 'date-desc' ? '|' + state.sort : '')) + (focusOn() ? '|focus' : '')
	/** The orders offered: value, label. */
	const SORTS = [
		['date-desc', () => _('Plus récents')],
		['date-asc', () => _('Plus anciens')],
		['from-asc', () => _('Expéditeur (A → Z)')],
		['from-desc', () => _('Expéditeur (Z → A)')],
		['subject-asc', () => _('Objet (A → Z)')],
		['size-desc', () => _('Plus volumineux')],
	]
	const sortField = () => (SORTS.some(([v]) => v === state.sort) ? state.sort : 'date-desc').split('-')
	/** The list shows conversations (not while searching: the results are messages). */
	const grouped = () => state.grouped && !isSearching()
	const listEndpoint = () => '/accounts/' + state.accountId + (grouped() ? '/conversations' : '/messages')
	const NO_FILTERS = { unread: false, attachments: false, flagged: false, since: '', all: false }
	const filtersOn = () => ['unread', 'attachments', 'flagged', 'since'].filter((k) => state.filters[k]).length
	/** a search or a filter is active: the list is not the folder's content */
	const isSearching = () => !!state.query || filtersOn() > 0

	/**
	 * Changes made here to messages of the list (read, flag, categories…, or taken out of it), with
	 * their time: a list asked for before them, answered after, must not undo them on screen.
	 * id -> { changes, at }
	 */
	const localEdits = new Map()
	const LOCAL_EDIT_TTL = 120000
	function noteEdit(id, changes) {
		const e = localEdits.get(id)
		localEdits.set(id, { changes: Object.assign(e ? e.changes : {}, changes), at: Date.now() })
	}
	/** The list items of an answer to a request sent at $sentAt, with the changes made since. */
	function withLocalEdits(items, sentAt) {
		const now = Date.now()
		localEdits.forEach((e, id) => { if (now - e.at > LOCAL_EDIT_TTL) localEdits.delete(id) })
		const after = (m) => { const e = localEdits.get(m.id); return e && e.at >= sentAt ? e.changes : null }
		return items.filter((m) => { const c = after(m); return !(c && c.gone) }).map((m) => {
			const c = after(m)
			if (!c) return m
			const { gone, ...rest } = c
			return Object.assign(m, rest)
		})
	}

	function resetSearch() {
		state.query = ''
		state.filters = Object.assign({}, NO_FILTERS)
		state.showFilters = false
	}

	/**
	 * The period a date belongs to, as a heading of the list: « Aujourd'hui », « Hier »,
	 * « Cette semaine », « La semaine dernière », « Ce mois-ci », then the month (« Septembre 2026 »).
	 */
	function dayPeriods() {
		const now = new Date()
		const day = (n) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n).getTime()
		const today = day(0)
		const weekStart = day(-((now.getDay() + 6) % 7)) // Monday
		const lastWeekStart = weekStart - 7 * 86400000
		const monthStart = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
		return (iso) => {
			const d = new Date(iso)
			if (!iso || isNaN(d)) return null
			const t = d.getTime()
			if (t >= today) return _('Aujourd\'hui')
			if (t >= day(-1)) return _('Hier')
			if (t >= weekStart) return _('Cette semaine')
			if (t >= lastWeekStart) return _('La semaine dernière')
			if (t >= monthStart) return _('Ce mois-ci')
			const label = d.toLocaleDateString(locale(), { month: 'long', year: 'numeric' })
			return label.charAt(0).toUpperCase() + label.slice(1)
		}
	}

	/** Search while typing: the pause (ms) and the fewest characters before Exchange is asked. */
	const SEARCH_DELAY = 350
	const SEARCH_MIN = 2
	let searchTimer = null

	/** The searches made recently (per account, in this browser): offered again under the field. */
	const RECENT_SEARCHES = 8
	const searchKey = () => 'webmail.searches.' + state.accountId
	function recentSearches() {
		try {
			const v = JSON.parse(localStorage.getItem(searchKey()) || '[]')
			return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
		} catch (e) { return [] }
	}
	function rememberSearch(q) {
		q = (q || '').trim()
		// (a category chosen from its menu is not a search typed)
		if (q.length < SEARCH_MIN || /^category:"/.test(q)) return
		const list = [q].concat(recentSearches().filter((x) => x.toLowerCase() !== q.toLowerCase())).slice(0, RECENT_SEARCHES)
		try { localStorage.setItem(searchKey(), JSON.stringify(list)) } catch (e) { /* not kept */ }
	}

	/** Query parameters of the list request (folder, search words, filters). */
	function listQuery(offset, limit) {
		const f = state.filters
		const since = f.since ? new Date(Date.now() - parseInt(f.since, 10) * 86400000) : null
		return {
			folder: state.folderId,
			offset,
			limit,
			q: state.query,
			unread: f.unread ? 1 : undefined,
			attachments: f.attachments ? 1 : undefined,
			flagged: f.flagged ? 1 : undefined,
			since: since ? since.getFullYear() + '-' + String(since.getMonth() + 1).padStart(2, '0') + '-' + String(since.getDate()).padStart(2, '0') : undefined,
			scope: f.all && isSearching() ? 'all' : undefined,
			focus: focusOn() ? 1 : undefined,
			sort: state.sort !== 'date-desc' && sortField()[0] !== 'date' ? sortField()[0] : undefined,
			order: state.sort === 'date-desc' ? undefined : sortField()[1],
		}
	}
	const msgKey = (id) => state.accountId + '|' + id

	function cacheMessage(msg) {
		const key = msgKey(msg.id)
		msgCache.delete(key)
		msgCache.set(key, msg)
		while (msgCache.size > MSG_CACHE_MAX) msgCache.delete(msgCache.keys().next().value)
	}

	function saveListCache() {
		if (isSearching() || !state.accountId) return
		// (a list asked for before « Prioritaires / Autres » was turned on: not kept as the sorted one)
		if (focusOn() && state.messages.some((m) => !('other' in m))) return
		const key = listKey()
		listCache.delete(key) // most recent last
		listCache.set(key, { messages: state.messages.slice(), total: state.total, hasMore: state.hasMore, scrollTop: listEl ? listEl.scrollTop : 0 })
		persistTab()
	}

	// ------------------------------------------------------------------
	// tab memory: the lists seen (their summaries: sender, subject, date,
	// preview; never the content of the messages) and the folders, kept for
	// this tab only (sessionStorage, emptied when the tab is closed). After a
	// reload, the mailbox shows at once, then is refreshed from Exchange.
	// ------------------------------------------------------------------

	const TAB_KEY = 'webmail.tab.v1'
	const TAB_LISTS_MAX = 6 // folders kept
	const TAB_LIST_ITEMS = 100 // rows kept per folder
	/** account id -> { folders, usage } */
	const folderCache = new Map()
	let tabTimer = null
	const tabUser = () => (window.OC && OC.getCurrentUser && OC.getCurrentUser() && OC.getCurrentUser().uid) || ''

	function restoreTab() {
		try {
			const data = JSON.parse(sessionStorage.getItem(TAB_KEY) || 'null')
			if (!data) return
			// another Nextcloud user in this tab: nothing of the previous one is shown
			if (data.user !== tabUser()) { sessionStorage.removeItem(TAB_KEY); return }
			;(data.lists || []).forEach(([key, list]) => listCache.set(key, list))
			Object.entries(data.folders || {}).forEach(([id, f]) => folderCache.set(id, f))
		} catch (e) { /* storage blocked or damaged: start from Exchange */ }
	}

	/** A removed account: nothing of it is kept, in memory or in the tab. */
	function forgetAccount(id) {
		const prefix = id + '|'
		;[...listCache.keys()].filter((k) => k.startsWith(prefix)).forEach((k) => listCache.delete(k))
		;[...msgCache.keys()].filter((k) => k.startsWith(prefix)).forEach((k) => msgCache.delete(k))
		folderCache.delete(String(id))
		writeTab()
	}

	function persistTab() {
		clearTimeout(tabTimer)
		tabTimer = setTimeout(writeTab, 500)
	}

	function writeTab() {
		clearTimeout(tabTimer)
		try {
			const lists = [...listCache.entries()].slice(-TAB_LISTS_MAX).map(([key, list]) => [key, {
				messages: list.messages.slice(0, TAB_LIST_ITEMS),
				total: list.total,
				hasMore: list.hasMore || list.messages.length > TAB_LIST_ITEMS,
				scrollTop: list.scrollTop,
			}])
			sessionStorage.setItem(TAB_KEY, JSON.stringify({ user: tabUser(), lists, folders: Object.fromEntries(folderCache) }))
		} catch (e) { /* storage full or blocked: memory only */ }
	}

	function isMobile() {
		return window.matchMedia('(max-width: 800px)').matches
	}

	// ------------------------------------------------------------------
	// helpers
	// ------------------------------------------------------------------

	function url(path) {
		return OC.generateUrl(BASE + path)
	}

	async function api(path, opts = {}) {
		const init = { method: opts.method || 'GET', headers: { requesttoken: OC.requestToken, Accept: 'application/json' } }
		if (opts.body instanceof FormData) {
			init.body = opts.body
		} else if (opts.body !== undefined) {
			init.headers['Content-Type'] = 'application/json'
			init.body = JSON.stringify(opts.body)
		}
		let full = url(path)
		if (opts.query) {
			const qs = new URLSearchParams()
			Object.entries(opts.query).forEach(([k, v]) => { if (v !== undefined && v !== null) qs.append(k, v) })
			full += (full.includes('?') ? '&' : '?') + qs.toString()
		}
		let res
		try {
			res = await fetch(full, init)
		} catch (e) {
			// no network (or Nextcloud unreachable): said once, in the banner, not in every toast
			if (e && e.name === 'AbortError') throw e
			setOffline(true)
			throw new Error(_('Pas de connexion'))
		}
		// a proxy in front of Nextcloud answering for it: Nextcloud is unreachable
		if (res.status === 502 || res.status === 503 || res.status === 504) {
			setOffline(true)
			throw new Error(_('Nextcloud ne répond pas (erreur {status})', { status: res.status }))
		}
		setOffline(false)
		let data = null
		try { data = await res.json() } catch (e) { /* empty */ }
		if (!res.ok) {
			throw new Error((data && data.message) || _('Erreur {status}', { status: res.status }))
		}
		return data
	}

	// ------------------------------------------------------------------
	// offline: a banner, what is already loaded stays readable, and a new try
	// every few seconds (at once when the browser says the network is back)
	// ------------------------------------------------------------------

	const RETRY_DELAYS = [5, 10, 20, 30, 60]
	const offline = { on: false, tries: 0, timer: null, tick: null, at: 0, banner: null }

	function setOffline(on) {
		if (on === offline.on) {
			if (on && !offline.timer) scheduleRetry()
			return
		}
		offline.on = on
		if (on) {
			offline.tries = 0
			scheduleRetry()
		} else {
			clearTimeout(offline.timer)
			clearInterval(offline.tick)
			offline.timer = null
			toast(_('Connexion rétablie'))
			// what changed meanwhile
			if (state.accountId && state.module === 'mail') { loadFolders(); loadMessages(true) }
		}
		renderOffline()
	}

	function scheduleRetry() {
		clearTimeout(offline.timer)
		clearInterval(offline.tick)
		const delay = RETRY_DELAYS[Math.min(offline.tries, RETRY_DELAYS.length - 1)]
		offline.at = Date.now() + delay * 1000
		offline.timer = setTimeout(retryNow, delay * 1000)
		offline.tick = setInterval(renderOffline, 1000)
		renderOffline()
	}

	/** A light request: its answer says the connection is back (api() then leaves offline mode). */
	async function retryNow() {
		clearTimeout(offline.timer)
		offline.timer = null
		offline.tries++
		try {
			await api('/accounts')
		} catch (e) {
			if (offline.on) scheduleRetry()
		}
	}

	function renderOffline() {
		if (!root) return
		if (!offline.on) {
			if (offline.banner) { offline.banner.remove(); offline.banner = null }
			root.classList.remove('wm-is-offline')
			return
		}
		root.classList.add('wm-is-offline')
		const secs = Math.max(0, Math.ceil((offline.at - Date.now()) / 1000))
		const text = _('Hors connexion : les messages déjà chargés restent lisibles.') + ' ' + (offline.timer ? _('Nouvel essai dans {secs} s.', { secs }) : _('Nouvel essai…'))
		if (!offline.banner) {
			offline.banner = h('div', { class: 'wm-offline', role: 'status', 'aria-live': 'polite' },
				h('span', { class: 'wm-offline-text' }),
				h('button', { type: 'button', class: 'wm-small', onclick: () => { clearInterval(offline.tick); retryNow(); renderOffline() } }, _('Réessayer')))
			root.prepend(offline.banner)
		}
		offline.banner.querySelector('.wm-offline-text').textContent = '⚠ ' + text
	}
	window.addEventListener('offline', () => setOffline(true))
	window.addEventListener('online', () => { if (offline.on) retryNow() })

	/** Tiny DOM builder: h('div', {class: 'x', onclick: fn}, child, 'text') */
	function h(tag, attrs, ...children) {
		const e = document.createElement(tag)
		if (attrs) {
			for (const [k, v] of Object.entries(attrs)) {
				if (v === undefined || v === null || v === false) continue
				if (k.startsWith('on') && typeof v === 'function') e.addEventListener(k.slice(2), v)
				else if (k === 'class') e.className = v
				else if (k === 'dataset') Object.assign(e.dataset, v)
				else if (k in e && typeof v !== 'string') e[k] = v
				else e.setAttribute(k, v === true ? '' : v)
			}
		}
		for (const c of children.flat()) {
			if (c === null || c === undefined || c === false) continue
			e.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c)
		}
		return e
	}

	function clear(e) { while (e.firstChild) e.removeChild(e.firstChild) }

	/**
	 * A short message at the bottom; with an action (« Annuler »), a button that stays a little longer
	 * (and while the pointer is on it).
	 */
	function toast(message, isError, action) {
		let box = document.getElementById('wm-toasts')
		if (!box) {
			box = h('div', { id: 'wm-toasts', 'aria-live': 'polite' })
			document.body.appendChild(box)
		}
		const t = h('div', { class: 'wm-toast' + (isError ? ' wm-toast-error' : '') + (action ? ' wm-toast-undo' : ''), role: 'status' }, message)
		box.appendChild(t)
		while (box.children.length > 3) box.firstChild.remove()
		let timers = []
		const leave = () => {
			timers.forEach(clearTimeout)
			timers = [setTimeout(() => t.classList.add('wm-toast-hide'), action ? 8000 : 4000), setTimeout(() => t.remove(), action ? 8600 : 4600)]
		}
		if (action) {
			t.appendChild(h('button', {
				type: 'button',
				class: 'wm-toast-action',
				onclick: () => { t.remove(); action.run() },
			}, action.label))
			t.addEventListener('mouseenter', () => { timers.forEach(clearTimeout); t.classList.remove('wm-toast-hide') })
			t.addEventListener('mouseleave', leave)
		}
		leave()
	}

	// ------------------------------------------------------------------
	// undo send: a few seconds to change one's mind (this browser's setting)
	// ------------------------------------------------------------------

	// ------------------------------------------------------------------
	// reply templates (of the Nextcloud user, for all accounts)
	// ------------------------------------------------------------------

	let templatesLoad = null
	function loadTemplates(force) {
		if (force || !templatesLoad) {
			templatesLoad = api('/templates').then((r) => r.templates).catch((e) => { templatesLoad = null; throw e })
		}
		return templatesLoad
	}
	async function saveTemplate(body) {
		const r = await api('/templates', { method: 'POST', body })
		templatesLoad = Promise.resolve(r.templates)
		return r.templates
	}
	async function deleteTemplate(id) {
		const r = await api('/templates/delete', { method: 'POST', body: { id } })
		templatesLoad = Promise.resolve(r.templates)
		return r.templates
	}

	/**
	 * Does the text written (not the signature nor a quotation) speak of an attachment?
	 * In French and in English, whatever the language of the page.
	 */
	const ATTACHMENT_WORDS = /\b(ci[-\s]?joint(e|s|es)?|pi[eè]ces?[-\s]jointes?|en\s+p\.?\s?j\.?|joint(e|s|es)?\s+(à|a)\s+(ce|cet|mon|notre)\s+(message|mail|e-?mail|courriel)|attached|attachments?|enclosed)\b/i
	function mentionsAttachment(editor) {
		const copy = editor.cloneNode(true)
		copy.querySelectorAll('.wm-signature, blockquote').forEach((n) => n.remove())
		return ATTACHMENT_WORDS.test(copy.textContent || '')
	}

	const UNDO_DELAYS = [0, 5, 10, 20, 30]
	function undoDelay() {
		let v = null
		try { v = localStorage.getItem('webmail.undoSend') } catch (e) { /* default */ }
		const n = v === null ? 5 : parseInt(v, 10)
		return UNDO_DELAYS.includes(n) ? n : 5
	}
	let pendingSends = 0
	window.addEventListener('beforeunload', (e) => { if (pendingSends) { e.preventDefault(); e.returnValue = '' } })

	/** « Sending in N s — Undo »: resolves true to send, false when undone. */
	function undoCountdown(seconds) {
		let box = document.getElementById('wm-toasts')
		if (!box) {
			box = h('div', { id: 'wm-toasts', 'aria-live': 'polite' })
			document.body.appendChild(box)
		}
		return new Promise((resolve) => {
			let left = seconds
			const label = h('span', {}, _('Envoi dans {seconds} s', { seconds: left }))
			const finish = (send) => { clearInterval(timer); t.remove(); pendingSends--; resolve(send) }
			const undo = h('button', { type: 'button', class: 'wm-toast-action', onclick: () => finish(false) }, _('Annuler l\'envoi'))
			const now = h('button', { type: 'button', class: 'wm-toast-action', onclick: () => finish(true) }, _('Envoyer maintenant'))
			const t = h('div', { class: 'wm-toast wm-toast-undo', role: 'status' }, label, undo, now)
			pendingSends++
			box.appendChild(t)
			const timer = setInterval(() => {
				left--
				if (left <= 0) finish(true)
				else label.textContent = _('Envoi dans {seconds} s', { seconds: left })
			}, 1000)
		})
	}

	function formatDate(iso, long) {
		if (!iso) return ''
		const d = new Date(iso)
		const now = new Date()
		if (long) {
			return d.toLocaleString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' })
		}
		if (d.toDateString() === now.toDateString()) {
			return d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
		}
		if (d.getFullYear() === now.getFullYear()) {
			return d.toLocaleDateString(locale(), { day: 'numeric', month: 'short' })
		}
		return d.toLocaleDateString(locale(), { day: '2-digit', month: '2-digit', year: 'numeric' })
	}

	function formatSize(bytes) {
		if (!bytes) return ''
		if (bytes < 1024) return _('{size} o', { size: bytes })
		if (bytes < 1024 * 1024) return _('{size} Ko', { size: Math.round(bytes / 1024) })
		return _('{size} Mo', { size: (bytes / 1024 / 1024).toLocaleString(locale(), { minimumFractionDigits: 1, maximumFractionDigits: 1, useGrouping: false }) })
	}

	function personLabel(p) {
		if (!p) return ''
		if (p.name && p.email && !p.email.startsWith('/')) return p.name + ' <' + p.email + '>'
		return p.name || p.email || ''
	}

	function personShort(p) {
		if (!p) return ''
		return p.name || (p.email && !p.email.startsWith('/') ? p.email : '') || ''
	}

	// shared mailboxes (contact@…) of the account: their folders, apart from the account's own
	const shared = { accountId: null, list: [] } // [{ email, name, folders, open }]

	function sharedFolders() {
		return shared.accountId === state.accountId ? shared.list.flatMap((m) => m.folders || []) : []
	}

	/** The shared mailbox shown, or null for the account's own mailbox. */
	function currentMailbox() {
		if (shared.accountId !== state.accountId) return null
		return shared.list.find((m) => (m.folders || []).some((f) => f.id === state.folderId)) || null
	}

	/** Where a message of the folder shown can be moved: a folder of the same mailbox. */
	function moveTargets() {
		const mb = currentMailbox()
		return (mb ? mb.folders : state.folders).filter((f) => f.id !== state.folderId)
	}

	function currentFolder() {
		return state.folders.find((f) => f.id === state.folderId || f.role === state.folderId)
			|| sharedFolders().find((f) => f.id === state.folderId)
	}

	/** the inbox in two tabs « Prioritaires / Autres »: chosen, and this list can be */
	function focusOn() {
		return state.focus && !state.unified && !grouped() && !isSearching() && folderRole() === 'inbox'
	}
	const inOther = (m) => !!m.other

	function folderRole() {
		const f = currentFolder()
		return f ? f.role : (ROLE_ORDER.includes(state.folderId) ? state.folderId : null)
	}

	let popping = false
	let ignorePop = false

	/**
	 * list | detail | nav (on phones only one is visible). Leaving the list
	 * adds a browser history entry, so the phone's Back button comes back
	 * to it instead of leaving the app.
	 */
	function setView(v) {
		const prev = state.view
		state.view = v
		root.dataset.view = v
		if (!isMobile() || v === prev) return
		try {
			const ours = history.state && history.state.webmail
			if (v !== 'list' && prev === 'list') history.pushState({ webmail: v }, '')
			else if (v !== 'list' && ours) history.replaceState({ webmail: v }, '')
			else if (v === 'list' && ours && !popping) { ignorePop = true; history.back() }
		} catch (e) { /* history is a comfort */ }
	}

	window.addEventListener('popstate', () => {
		if (ignorePop) { ignorePop = false; return }
		if (!root || state.view === 'list') return
		popping = true
		setView('list')
		popping = false
	})

	// ------------------------------------------------------------------
	// layout
	// ------------------------------------------------------------------

	function buildLayout() {
		clear(root)
		navEl = h('nav', { class: 'wm-nav', 'aria-label': _('Dossiers') })
		listEl = h('section', { class: 'wm-list', 'aria-label': _('Messages') })
		detailEl = h('section', { class: 'wm-detail', 'aria-label': _('Lecture') })
		root.append(navEl, listEl, detailEl, splitter('nav'), splitter('list'))
		applyPanes()
		root.dataset.module = state.module
		setView('list')
		watchSplitters()
		placeSplitters()
	}

	// ------------------------------------------------------------------
	// widths of the columns: the separators between them
	// ------------------------------------------------------------------
	const PANES_KEY = 'webmail.panes'
	/** smallest and largest width of each column (px); the reading pane keeps at least DETAIL_MIN */
	const PANE_LIMITS = { nav: [160, 480], list: [240, 900] }
	const DETAIL_MIN = 320
	let splitterObserver = null

	function panes() {
		try {
			const v = JSON.parse(localStorage.getItem(PANES_KEY) || '{}')
			return v && typeof v === 'object' ? v : {}
		} catch (e) { return {} }
	}

	function savePanes(p) {
		try { localStorage.setItem(PANES_KEY, JSON.stringify(p)) } catch (e) { /* not kept */ }
	}

	/** The widths chosen (none: those of the page). */
	function applyPanes() {
		const p = panes()
		;['nav', 'list'].forEach((k) => {
			if (Number.isFinite(p[k])) root.style.setProperty('--wm-' + k + '-w', Math.round(p[k]) + 'px')
			else root.style.removeProperty('--wm-' + k + '-w')
		})
	}

	/** A width within the limits, the reading pane keeping its least width. */
	function clampPane(which, w) {
		const [min, max] = PANE_LIMITS[which]
		const other = which === 'nav' ? listEl.getBoundingClientRect().width : navEl.getBoundingClientRect().width
		const room = root.getBoundingClientRect().width - other - DETAIL_MIN
		return Math.round(Math.max(min, Math.min(max, room, w)))
	}

	function setPane(which, w, keep) {
		root.style.setProperty('--wm-' + which + '-w', w + 'px')
		placeSplitters()
		if (keep) savePanes(Object.assign(panes(), { [which]: w }))
	}

	/** The separators on the edges of the columns (hidden with their column: calendar, phone). */
	function placeSplitters() {
		const box = root.getBoundingClientRect()
		root.querySelectorAll(':scope > .wm-splitter').forEach((s) => {
			const pane = s.dataset.pane === 'nav' ? navEl : listEl
			const r = pane.getBoundingClientRect()
			s.hidden = r.width === 0
			s.style.left = (r.right - box.left) + 'px'
			s.setAttribute('aria-valuenow', String(Math.round(r.width)))
		})
	}

	function splitter(which) {
		const pane = () => (which === 'nav' ? navEl : listEl)
		const [min, max] = PANE_LIMITS[which]
		const el = h('div', {
			class: 'wm-splitter',
			role: 'separator',
			tabindex: '0',
			'aria-orientation': 'vertical',
			'aria-valuemin': String(min),
			'aria-valuemax': String(max),
			'aria-label': which === 'nav' ? _('Largeur des dossiers') : _('Largeur de la liste des messages'),
			title: _('Glisser pour élargir ou rétrécir (double-clic : largeur d\'origine)'),
			dataset: { pane: which },
		})
		el.addEventListener('pointerdown', (e) => {
			if (e.button !== 0) return
			e.preventDefault()
			const startX = e.clientX
			const startW = pane().getBoundingClientRect().width
			let last = startW
			el.setPointerCapture(e.pointerId)
			el.classList.add('wm-dragging')
			root.classList.add('wm-resizing')
			const move = (ev) => { last = clampPane(which, startW + ev.clientX - startX); setPane(which, last, false) }
			const up = () => {
				el.removeEventListener('pointermove', move)
				el.removeEventListener('pointerup', up)
				el.removeEventListener('pointercancel', up)
				el.classList.remove('wm-dragging')
				root.classList.remove('wm-resizing')
				if (last !== startW) setPane(which, last, true)
			}
			el.addEventListener('pointermove', move)
			el.addEventListener('pointerup', up)
			el.addEventListener('pointercancel', up)
		})
		// back to the width of the page
		el.addEventListener('dblclick', () => {
			const p = panes()
			delete p[which]
			savePanes(p)
			applyPanes()
			placeSplitters()
		})
		el.addEventListener('keydown', (e) => {
			const step = e.shiftKey ? 64 : 16
			const d = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
			if (!d) return
			e.preventDefault()
			setPane(which, clampPane(which, pane().getBoundingClientRect().width + d), true)
		})
		return el
	}

	// the separators follow the columns (window resized, column shown or hidden)
	function watchSplitters() {
		if (!window.ResizeObserver) return
		if (splitterObserver) splitterObserver.disconnect()
		splitterObserver = new ResizeObserver(() => placeSplitters())
		;[root, navEl, listEl].forEach((el) => splitterObserver.observe(el))
	}

	function moduleTabs() {
		return h('div', { class: 'wm-tabs', role: 'tablist' }, MODULES().map((m) => h('button', {
			type: 'button',
			role: 'tab',
			class: 'wm-tab' + (state.module === m.id ? ' active' : ''),
			'aria-selected': state.module === m.id ? 'true' : 'false',
			dataset: { module: m.id },
			onclick: () => selectModule(m.id),
		}, h('span', { class: 'wm-tab-icon', 'aria-hidden': 'true' }, m.icon), h('span', { class: 'wm-tab-label' }, m.label))))
	}

	function accountSelector() {
		if (state.accounts.length > 1) {
			return h('select', {
				class: 'wm-account-select',
				'aria-label': _('Compte'),
				onchange: (e) => selectAccount(parseInt(e.target.value, 10)),
			}, state.accounts.map((a) => h('option', { value: String(a.id), selected: a.id === state.accountId }, a.displayName)))
		}
		if (state.accounts.length === 1) {
			return h('div', { class: 'wm-account-name', title: state.accounts[0].email }, state.accounts[0].email)
		}
		return null
	}

	function navFooter() {
		return h('div', { class: 'wm-nav-footer' },
			h('a', { href: '#', onclick: (e) => { e.preventDefault(); openAccountSettings() } }, '⚙️  ' + _('Comptes et signature')),
			h('a', { href: '#', class: 'wm-merge-link', onclick: (e) => { e.preventDefault(); openMerge() } }, '📨  ' + _('Envoi personnalisé')),
			h('a', { href: '#', class: 'wm-palette-link', onclick: (e) => { e.preventDefault(); openPalette() } }, '🔎  ' + _('Commandes'), h('kbd', { class: 'wm-desktop-only' }, /Mac|iPhone|iPad/.test(navigator.platform || '') ? '⌘K' : 'Ctrl+K')),
			h('a', { href: '#', class: 'wm-shortcuts-link wm-desktop-only', onclick: (e) => { e.preventDefault(); showShortcuts() } }, '⌨️  ' + _('Raccourcis clavier')),
			'Notification' in window
				? h('a', { href: '#', class: 'wm-notify-toggle', onclick: (e) => { e.preventDefault(); toggleNotifications() } },
					notificationsOn() ? '🔔  ' + _('Notifications activées') : '🔕  ' + _('Activer les notifications'))
				: null)
	}

	// ------------------------------------------------------------------
	// new messages: notifications and unread count in the tab title
	// ------------------------------------------------------------------

	const NOTIFY_MS = 60000
	/** account id -> date of the newest message already announced */
	const notifySince = {}
	const baseTitle = document.title
	let notifyTimer = null

	function notificationsOn() {
		try { return localStorage.getItem('webmail.notify') === 'on' && window.Notification.permission === 'granted' } catch (e) { return false }
	}

	async function toggleNotifications() {
		if (notificationsOn()) {
			try { localStorage.setItem('webmail.notify', 'off') } catch (e) { /* ignore */ }
			toast(_('Notifications désactivées'))
		} else {
			const permission = window.Notification.permission === 'granted' ? 'granted' : await window.Notification.requestPermission()
			if (permission !== 'granted') {
				toast(_('Le navigateur refuse les notifications pour ce site : autorisez-les dans les réglages du site (icône à gauche de l\'adresse).'), true)
				return
			}
			try { localStorage.setItem('webmail.notify', 'on') } catch (e) { /* ignore */ }
			toast(_('Vous serez prévenu des nouveaux messages tant que Nextcloud est ouvert dans un onglet'))
		}
		renderNav()
	}

	function setUnreadTitle(n) {
		document.title = (n > 0 ? '(' + n + ') ' : '') + baseTitle
	}

	/**
	 * Ask each account for the unread messages received since the last check.
	 * Runs every minute, also when the tab is in the background.
	 */
	let checking = null
	let checkAgain = false
	const announced = new Set()
	/**
	 * One check at a time (timer, tab shown again...): no message announced
	 * twice; a check asked for meanwhile runs right after.
	 */
	function checkNewMessages() {
		if (checking) {
			checkAgain = true
			return checking
		}
		checking = (async () => {
			do {
				checkAgain = false
				await runNewMessagesCheck()
			} while (checkAgain)
		})().finally(() => { checking = null })
		return checking
	}

	async function runNewMessagesCheck() {
		for (const account of state.accounts) {
			let r
			try {
				r = await api('/accounts/' + account.id + '/new', { query: { since: notifySince[account.id] || '' } })
			} catch (e) { continue }
			const first = !notifySince[account.id]
			notifySince[account.id] = r.latest
			if (account.id === state.accountId) {
				setUnreadTitle(r.unread)
				const inbox = state.folders.find((f) => f.role === 'inbox')
				if (inbox && inbox.unread !== r.unread && state.module === 'mail') {
					inbox.unread = r.unread
					renderNav()
				}
			}
			const fresh = r.items.filter((m) => !announced.has(m.id))
			fresh.forEach((m) => announced.add(m.id))
			if (!first && fresh.length) announce(account, fresh)
		}
	}

	function announce(account, items) {
		const many = state.accounts.length > 1 ? ' (' + account.email + ')' : ''
		const sender = (m) => (m.from && (m.from.name || m.from.email)) || _('Nouveau message')
		const inFront = !document.hidden && document.hasFocus()
		if (account.id === state.accountId && state.module === 'mail' && folderRole() === 'inbox' && !isSearching()) refresh()
		if (inFront || !notificationsOn()) {
			if (inFront) {
				toast(items.length > 1
					? _('{count} nouveaux messages', { count: items.length }) + many
					: '✉️ ' + _('Nouveau message de {sender}{account} : {subject}', { sender: sender(items[0]), account: many, subject: items[0].subject || _('(sans objet)') }))
			}
			return
		}
		const open = (id) => async () => {
			window.focus()
			if (state.accountId !== account.id) await selectAccount(account.id)
			if (state.module !== 'mail') selectModule('mail')
			const inbox = state.folders.find((f) => f.role === 'inbox')
			if (inbox && state.folderId !== inbox.id) selectFolder(inbox.id)
			if (id) openMessage(id)
		}
		const icon = OC.imagePath('webmail', 'app-dark')
		if (items.length > 3) {
			const n = new window.Notification(_('{count} nouveaux messages', { count: items.length }) + many, { body: items.slice(0, 3).map((m) => _('{sender} : {subject}', { sender: sender(m), subject: m.subject })).join('\n'), icon, tag: 'webmail-' + account.id })
			n.onclick = open(null)
			return
		}
		items.forEach((m) => {
			const n = new window.Notification(sender(m) + many, { body: m.subject || _('(sans objet)'), icon, tag: 'webmail-' + m.id })
			n.onclick = open(m.id)
		})
	}

	// ------------------------------------------------------------------
	// keyboard shortcuts (mail)
	// ------------------------------------------------------------------

	const SHORTCUTS = () => [
		[_('j  ou  ↓'), _('Message suivant')],
		[_('k  ou  ↑'), _('Message précédent')],
		[_('Entrée'), _('Ouvrir le message sélectionné')],
		['r', _('Répondre')],
		['a', _('Répondre à tous')],
		['f', _('Transférer')],
		['n', _('Nouveau message')],
		[_('Suppr'), _('Supprimer (Maj+Suppr : définitivement)')],
		['e', _('Archiver')],
		['u', _('Marquer comme non lu')],
		['x', _('Sélectionner le message (Ctrl+clic, Maj+clic dans la liste)')],
		['s', _('Assurer un suivi / le retirer')],
		['/', _('Rechercher dans le dossier')],
		[_('Échap'), _('Revenir à la liste')],
		['?', _('Afficher cette aide')],
		[_('Ctrl+K'), _('Palette de commandes : aller à un dossier, créer, rechercher')],
	]

	function showShortcuts() {
		if (document.querySelector('.wm-overlay')) return
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true) }
		const onKey = (e) => { if (e.key === 'Escape' || e.key === '?') { e.preventDefault(); e.stopPropagation(); close() } }
		document.addEventListener('keydown', onKey, true)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		overlay.appendChild(h('div', { class: 'wm-modal wm-shortcuts', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Raccourcis clavier') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, _('Raccourcis clavier du courrier')),
				h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('table', {}, h('tbody', {}, SHORTCUTS().map(([k, label]) => h('tr', {}, h('td', {}, h('kbd', {}, k)), h('td', {}, label)))))))
		document.body.appendChild(overlay)
	}

	// ------------------------------------------------------------------
	// command palette (Ctrl+K / ⌘K): go anywhere, do anything, with a few letters
	// ------------------------------------------------------------------

	/** Lower case, without accents: « Éléments » matches « elem ». */
	const fold = (t) => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

	/** What the palette offers now: modules, actions, the folders of the account, the other accounts. */
	function paletteCommands() {
		const mods = window.WebmailModules
		const go = (id) => () => { if (state.module !== id) selectModule(id) }
		// (the « new » button of a module: first in its pane)
		const create = (id) => () => {
			if (state.module !== id) selectModule(id)
			setTimeout(() => { const b = navEl.querySelector('.wm-compose-btn'); if (b) b.click() }, 0)
		}
		const out = [
			{ group: _('Aller à'), icon: '✉️', label: _('Courrier'), run: go('mail') },
			mods.calendar ? { group: _('Aller à'), icon: '📅', label: _('Agenda'), run: go('calendar') } : null,
			mods.contacts ? { group: _('Aller à'), icon: '👤', label: _('Contacts'), run: go('contacts') } : null,
			mods.tasks ? { group: _('Aller à'), icon: '✅', label: _('Tâches'), run: go('tasks') } : null,
			{ group: _('Créer'), icon: '✉️', label: _('Nouveau message'), keys: 'n', run: () => { if (state.module !== 'mail') selectModule('mail'); openCompose('new') } },
			mods.calendar ? { group: _('Créer'), icon: '📅', label: _('Nouvel événement'), run: create('calendar') } : null,
			mods.contacts ? { group: _('Créer'), icon: '👤', label: _('Nouveau contact'), run: create('contacts') } : null,
			mods.tasks ? { group: _('Créer'), icon: '✅', label: _('Nouvelle tâche'), run: create('tasks') } : null,
			{ group: _('Réglages'), icon: '⚙️', label: _('Comptes et signature'), run: () => openAccountSettings() },
			{ group: _('Réglages'), icon: '⌨️', label: _('Raccourcis clavier'), keys: '?', run: () => showShortcuts() },
		]
		state.folders.forEach((f) => out.push({ group: _('Dossiers'), icon: '📁', label: f.name, hint: f.unread ? String(f.unread) : '', run: () => { if (state.module !== 'mail') selectModule('mail'); selectFolder(f.id) } }))
		if (state.accounts.length > 1) {
			state.accounts.forEach((a) => { if (a.id !== state.accountId) out.push({ group: _('Comptes'), icon: '👥', label: a.email, run: () => selectAccount(a.id) }) })
		}
		return out.filter(Boolean)
	}

	/** The commands whose words all start a word of the label (or appear in it), the best first. */
	function paletteMatch(commands, query) {
		const words = fold(query).split(/\s+/).filter(Boolean)
		if (!words.length) return commands
		const scored = []
		commands.forEach((c, i) => {
			const label = fold(c.label)
			const starts = label.split(/[^a-z0-9]+/)
			if (!words.every((w) => label.includes(w))) return
			const score = (label.startsWith(words[0]) ? 0 : starts.some((x) => x.startsWith(words[0])) ? 1 : 2)
			scored.push([score, i, c])
		})
		return scored.sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((x) => x[2])
	}

	function openPalette() {
		if (document.querySelector('.wm-overlay')) return
		const opener = document.activeElement
		const overlay = h('div', { class: 'wm-overlay wm-palette-overlay' })
		const input = h('input', {
			type: 'text',
			class: 'wm-palette-input',
			placeholder: _('Aller à un dossier, créer, rechercher…'),
			'aria-label': _('Commande'),
			role: 'combobox',
			'aria-expanded': 'true',
			'aria-controls': 'wm-palette-list',
			autocomplete: 'off',
			spellcheck: 'false',
		})
		const list = h('ul', { class: 'wm-palette-list', id: 'wm-palette-list', role: 'listbox' })
		const all = paletteCommands()
		let shown = []
		let active = 0
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); if (opener && opener.isConnected) opener.focus() }
		const run = (c) => { close(); if (c) c.run() }
		const paint = () => {
			const q = input.value.trim()
			const matched = paletteMatch(all, q)
			shown = matched
			// typed text: also « search for it in all the mail »
			if (q) shown = shown.concat([{ group: _('Rechercher'), icon: '🔍', label: _('Rechercher « {text} » dans tout le courrier', { text: q }), run: () => {
				if (state.module !== 'mail') selectModule('mail')
				state.filters.all = true
				state.query = q
				setView('list')
				loadMessages(true)
			} }])
			active = Math.min(active, Math.max(0, shown.length - 1))
			clear(list)
			let group = null
			shown.slice(0, 30).forEach((c, i) => {
				if (c.group !== group) {
					group = c.group
					list.appendChild(h('li', { class: 'wm-palette-group', role: 'presentation' }, group))
				}
				list.appendChild(h('li', {
					class: 'wm-palette-item' + (i === active ? ' active' : ''),
					role: 'option',
					id: 'wm-palette-' + i,
					'aria-selected': i === active ? 'true' : 'false',
					onmousedown: (e) => { e.preventDefault(); run(c) },
					onmousemove: () => { if (active !== i) { active = i; paint() } },
				}, h('span', { class: 'wm-palette-icon', 'aria-hidden': 'true' }, c.icon), h('span', { class: 'wm-palette-label' }, c.label),
				c.hint ? h('span', { class: 'wm-badge' }, c.hint) : null, c.keys ? h('kbd', {}, c.keys) : null))
			})
			if (!matched.length) list.prepend(h('li', { class: 'wm-palette-empty' }, _('Aucune commande')))
			input.setAttribute('aria-activedescendant', shown.length ? 'wm-palette-' + active : '')
			const el = list.querySelector('.wm-palette-item.active')
			if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' })
		}
		const onKey = (e) => {
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() } else if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(active + 1, Math.min(shown.length, 30) - 1); paint() } else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(active - 1, 0); paint() } else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); run(shown[active]) }
		}
		document.addEventListener('keydown', onKey, true)
		input.addEventListener('input', () => { active = 0; paint() })
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		overlay.appendChild(h('div', { class: 'wm-modal wm-palette', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Palette de commandes') }, input, list))
		document.body.appendChild(overlay)
		paint()
		input.focus()
	}

	/**
	 * Ctrl+K (⌘K on a Mac): the palette, from any module, even while typing. Taken
	 * before the page sees it: Nextcloud 35 opens its own search with the same keys,
	 * which would take the focus from the palette (its search stays one click away).
	 */
	function onPaletteKey(e) {
		if (!root || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || (e.key !== 'k' && e.key !== 'K')) return
		e.preventDefault()
		e.stopImmediatePropagation()
		if (document.querySelector('.wm-palette-overlay')) return
		openPalette()
	}

	function onShortcut(e) {
		if (state.module !== 'mail' || !root || e.ctrlKey || e.metaKey || e.altKey || e.defaultPrevented) return
		const t = e.target
		// (a message's tick box is not a field one types in)
		if (t && t.closest && t.closest('input:not(.wm-check), textarea, select, [contenteditable="true"]')) return
		if (document.querySelector('.wm-overlay') || detailEl.querySelector('.wm-compose')) return
		const m = state.current
		const role = folderRole()
		const actions = {
			j: () => openRelative(1),
			ArrowDown: () => openRelative(1),
			k: () => openRelative(-1),
			ArrowUp: () => openRelative(-1),
			n: () => openCompose('new'),
			'/': () => { const s = listEl.querySelector('.wm-search'); if (s) { setView('list'); s.focus() } },
			'?': () => showShortcuts(),
			x: () => { if (state.selectedId) toggleChecked(state.selectedId) },
			Escape: () => { if (state.checked.size) clearChecked(); else if (state.view !== 'list') setView('list') },
		}
		if (m) {
			Object.assign(actions, {
				r: () => openCompose('reply', m),
				a: () => openCompose('replyAll', m),
				f: () => openCompose('forward', m),
				u: () => markUnread(m),
				s: () => toggleFlag(m),
				Delete: () => deleteMessages([m.id], e.shiftKey || role === 'deleteditems'),
				'#': () => deleteMessages([m.id], role === 'deleteditems'),
				e: () => { if (canArchive(role)) archiveMessages([m.id]) },
			})
		}
		const action = actions[e.key]
		if (!action) return
		e.preventDefault()
		action()
	}

	function currentModule() {
		return state.module === 'mail' ? null : window.WebmailModules[state.module]
	}

	function selectModule(id) {
		if (id !== 'mail' && !window.WebmailModules[id]) {
			toast(_('Module indisponible'), true)
			return
		}
		state.module = id
		root.dataset.module = id
		try { localStorage.setItem('webmail.module', id) } catch (e) { /* ignore */ }
		activateModule()
	}

	function activateModule() {
		const mod = currentModule()
		if (mod) {
			clear(listEl)
			clear(detailEl)
			mod.activate(core)
			return
		}
		state.selectedId = null
		renderNav()
		renderEmptyDetail()
		setView('list')
		if (state.folders.length === 0) loadFolders()
		loadMessages(true)
	}

	// ------------------------------------------------------------------
	// navigation (accounts + folders)
	// ------------------------------------------------------------------

	function renderNav() {
		clear(navEl)
		navEl.appendChild(moduleTabs())
		const mod = currentModule()
		if (mod) {
			mod.renderNav(navEl, core)
			return
		}
		navEl.appendChild(h('button', { class: 'wm-compose-btn primary', onclick: () => openCompose('new') }, '✉️  ' + _('Nouveau message')))
		const away = oofBanner()
		if (away) navEl.appendChild(away)
		const sel = accountSelector()
		if (sel) navEl.appendChild(sel)
		navEl.appendChild(h('ul', { class: 'wm-folders wm-today-nav' }, h('li', {}, h('a', {
			href: '#',
			class: 'wm-today-link' + (state.today ? ' active' : ''),
			onclick: (e) => { e.preventDefault(); openToday() },
		}, h('span', { class: 'wm-folder-name' }, '☀️ ' + _('Aujourd\'hui')))),
		h('li', {}, h('a', {
			href: '#',
			class: 'wm-files-link' + (state.filesView ? ' active' : ''),
			onclick: (e) => { e.preventDefault(); openFiles() },
		}, h('span', { class: 'wm-folder-name' }, '📎 ' + _('Pièces jointes')))),
		h('li', {}, h('a', {
			href: '#',
			class: 'wm-news-link',
			onclick: (e) => { e.preventDefault(); openNewsletters() },
		}, h('span', { class: 'wm-folder-name' }, '📰 ' + _('Lettres d\'information')))),
		(state.recurring || []).length ? h('li', {}, h('a', {
			href: '#',
			class: 'wm-recurring-link',
			onclick: (e) => { e.preventDefault(); openRecurring() },
		}, h('span', { class: 'wm-folder-name' }, '🔁 ' + _('Envois récurrents')))) : null,
		h('li', {}, h('a', {
			href: '#',
			class: 'wm-stats-link',
			onclick: (e) => { e.preventDefault(); openStats() },
		}, h('span', { class: 'wm-folder-name' }, '📊 ' + _('Statistiques')))),
		h('li', {}, h('a', {
			href: '#',
			class: 'wm-noreply-link',
			onclick: (e) => { e.preventDefault(); openNoReply() },
		}, h('span', { class: 'wm-folder-name' }, '📭 ' + _('Sans réponse')))),
		state.vip.size ? h('li', {}, h('a', {
			href: '#',
			class: 'wm-vip-link' + (state.vipView ? ' active' : ''),
			onclick: (e) => { e.preventDefault(); openVip() },
		}, h('span', { class: 'wm-folder-name' }, '⭐ ' + _('Prioritaires')))) : null))
		if (state.accounts.length > 1) {
			navEl.appendChild(h('ul', { class: 'wm-folders wm-unified' }, h('li', {}, h('a', {
				href: '#',
				class: 'wm-unified-link' + (state.unified ? ' active' : ''),
				onclick: (e) => { e.preventDefault(); openUnified() },
			}, h('span', { class: 'wm-folder-name' }, '📥 ' + _('Toutes les boîtes de réception'))))))
		}

		// the favorite folders first (those still there), one click away whatever the depth
		const favs = favorites().map((id) => state.folders.find((f) => f.id === id)).filter(Boolean)
		if (favs.length) {
			const favUl = h('ul', { class: 'wm-folders wm-favorites', 'aria-label': _('Favoris') })
			favs.forEach((f) => {
				const active = f.id === state.folderId || f.role === state.folderId
				const link = h('a', {
					href: '#',
					class: 'wm-folder' + (active ? ' active' : '') + (f.unread ? ' has-unread' : ''),
					onclick: (e) => { e.preventDefault(); selectFolder(f.id) },
					dataset: { folderId: f.id },
				},
				h('span', { class: 'wm-folder-icon', 'aria-hidden': 'true' }, '★'),
				h('span', { class: 'wm-folder-name' }, f.name),
				(state.cleanup || {})[f.id] ? h('span', { class: 'wm-cleanup-mark', title: _('Nettoyage automatique : après {count} jours', { count: state.cleanup[f.id] }) }, '🧹') : null,
				f.unread && f.role !== 'sentitems' && f.role !== 'deleteditems' ? h('span', { class: 'wm-badge' }, String(f.unread)) : null)
				folderDropTarget(link, f)
				favUl.appendChild(h('li', { class: 'wm-folder-row' }, link,
					h('button', {
						type: 'button',
						class: 'wm-folder-menu-btn wm-unfavorite',
						title: _('Retirer des favoris'),
						'aria-label': _('Retirer {name} des favoris', { name: f.name }),
						onclick: (e) => { e.stopPropagation(); setFavorite(f, false) },
					}, '✕')))
			})
			navEl.appendChild(h('div', { class: 'wm-nav-section' }, _('Favoris')))
			navEl.appendChild(favUl)
		}
		// the saved searches, with the unread messages each one finds
		if (state.savedSearches.length) {
			const now = isSearching() && !state.unified && !state.today ? currentSearch() : null
			const sUl = h('ul', { class: 'wm-folders wm-saved-searches', 'aria-label': _('Recherches enregistrées') })
			state.savedSearches.forEach((s) => {
				const n = state.searchCounts[s.id] || 0
				const link = h('a', {
					href: '#',
					class: 'wm-folder wm-saved-search' + (now && sameSearch(s, now) ? ' active' : '') + (n ? ' has-unread' : ''),
					title: s.q || s.name,
					onclick: (e) => { e.preventDefault(); openSavedSearch(s) },
					dataset: { searchId: s.id },
				},
				h('span', { class: 'wm-folder-icon', 'aria-hidden': 'true' }, '🔍'),
				h('span', { class: 'wm-folder-name' }, s.name),
				n ? h('span', { class: 'wm-badge', title: _('Non lus') }, String(n)) : null)
				sUl.appendChild(h('li', { class: 'wm-folder-row' }, link,
					h('button', {
						type: 'button',
						class: 'wm-folder-menu-btn wm-unsave-search',
						title: _('Supprimer la recherche'),
						'aria-label': _('Supprimer la recherche {name}', { name: s.name }),
						onclick: (e) => { e.stopPropagation(); deleteSavedSearch(s) },
					}, '✕')))
			})
			navEl.appendChild(h('div', { class: 'wm-nav-section' }, _('Recherches')))
			navEl.appendChild(sUl)
		}
		const ul = h('ul', { class: 'wm-folders wm-folder-tree' })
		const byParent = {}
		state.folders.forEach((f) => { (byParent[f.parentId || ''] = byParent[f.parentId || ''] || []).push(f) })
		// folders with sub-folders: each folded or not (kept per account), or all at once
		const parents = state.folders.filter((f) => (byParent[f.id] || []).length)
		const folded = foldedFolders()
		if (parents.length) {
			const allFolded = parents.every((f) => folded.has(f.id))
			navEl.appendChild(h('div', { class: 'wm-nav-section wm-folders-head' },
				h('span', {}, _('Dossiers')),
				h('button', {
					type: 'button',
					class: 'wm-folders-fold-all',
					title: allFolded ? _('Déplier tous les dossiers') : _('Replier tous les dossiers'),
					'aria-label': allFolded ? _('Déplier tous les dossiers') : _('Replier tous les dossiers'),
					onclick: () => { saveFoldedFolders(allFolded ? new Set() : new Set(parents.map((f) => f.id))); renderNav() },
				}, allFolded ? '⊞ ' + _('Tout déplier') : '⊟ ' + _('Tout replier'))))
		} else if (favs.length || state.savedSearches.length) {
			navEl.appendChild(h('div', { class: 'wm-nav-section' }, _('Dossiers')))
		}
		// the unread messages of a folded folder's sub-folders, shown on it
		const unreadBelow = (f) => (byParent[f.id] || []).reduce((n, c) => n + (c.role === 'sentitems' || c.role === 'deleteditems' ? 0 : (c.unread || 0)) + unreadBelow(c), 0)
		const top = (byParent[''] || []).slice().sort((a, b) => {
			const ra = a.role ? ROLE_ORDER.indexOf(a.role) : 99
			const rb = b.role ? ROLE_ORDER.indexOf(b.role) : 99
			return ra !== rb ? ra - rb : a.name.localeCompare(b.name, locale())
		})

		const addFolder = (f, depth) => {
			const active = f.id === state.folderId || f.role === state.folderId
			const hasChildren = (byParent[f.id] || []).length > 0
			const isFolded = hasChildren && folded.has(f.id)
			const below = isFolded ? unreadBelow(f) : 0
			const link = h('a', {
					href: '#',
					class: 'wm-folder' + (active ? ' active' : '') + (f.unread ? ' has-unread' : ''),
					style: 'padding-inline-start:' + (12 + depth * 16) + 'px',
					onclick: (e) => { e.preventDefault(); selectFolder(f.id) },
					// right-click: the actions of the folder, as with « ⋯ »
					oncontextmenu: (e) => { e.preventDefault(); openFolderMenu({ x: e.clientX, y: e.clientY }, f) },
					dataset: { folderId: f.id },
				},
				hasChildren ? h('button', {
					type: 'button',
					class: 'wm-folder-toggle',
					title: isFolded ? _('Déplier « {name} »', { name: f.name }) : _('Replier « {name} »', { name: f.name }),
					'aria-label': isFolded ? _('Déplier « {name} »', { name: f.name }) : _('Replier « {name} »', { name: f.name }),
					'aria-expanded': isFolded ? 'false' : 'true',
					onclick: (e) => {
						e.preventDefault()
						e.stopPropagation()
						const set = foldedFolders()
						if (set.has(f.id)) set.delete(f.id); else set.add(f.id)
						saveFoldedFolders(set)
						renderNav()
					},
				}, isFolded ? '▸' : '▾') : (parents.length ? h('span', { class: 'wm-folder-toggle-spacer', 'aria-hidden': 'true' }) : null),
				h('span', { class: 'wm-folder-icon', 'aria-hidden': 'true' }, ROLE_ICON[f.role] || '📁'),
				h('span', { class: 'wm-folder-name' }, f.name),
				(state.cleanup || {})[f.id] ? h('span', { class: 'wm-cleanup-mark', title: _('Nettoyage automatique : après {count} jours', { count: state.cleanup[f.id] }) }, '🧹') : null,
				f.unread && f.role !== 'sentitems' && f.role !== 'deleteditems' ? h('span', { class: 'wm-badge' }, String(f.unread)) : null,
				below ? h('span', { class: 'wm-badge wm-folded-unread', title: _('{count} non lus dans les sous-dossiers', { count: below }) }, '+' + below) : null)
			folderDropTarget(link, f)
			ul.appendChild(h('li', { class: 'wm-folder-row' }, link,
				h('button', {
					type: 'button',
					class: 'wm-folder-menu-btn',
					title: _('Actions sur le dossier'),
					'aria-label': _('Actions sur le dossier {name}', { name: f.name }),
					'aria-haspopup': 'menu',
					onclick: (e) => { e.stopPropagation(); openFolderMenu(e.currentTarget, f) },
				}, '⋯')))
			if (isFolded) return
			const children = (byParent[f.id] || []).slice().sort((a, b) => a.name.localeCompare(b.name, locale()))
			children.forEach((c) => addFolder(c, depth + 1))
		}
		top.forEach((f) => addFolder(f, 0))
		navEl.appendChild(ul)
		navEl.appendChild(h('a', { href: '#', class: 'wm-new-folder', onclick: (e) => { e.preventDefault(); createFolder(null) } }, '＋ ' + _('Nouveau dossier')))
		if (shared.accountId === state.accountId) shared.list.forEach((mb) => navEl.appendChild(sharedMailboxNav(mb)))
		const usage = usageGauge()
		if (usage) navEl.appendChild(usage)
		navEl.appendChild(navFooter())
	}

	/** The folders folded in the pane (their ids), kept per account. */
	function foldedFolders() {
		try { return new Set(JSON.parse(localStorage.getItem('webmail.folded.' + state.accountId) || '[]')) } catch (e) { return new Set() }
	}
	function saveFoldedFolders(set) {
		try { localStorage.setItem('webmail.folded.' + state.accountId, JSON.stringify([...set])) } catch (e) { /* not kept */ }
	}

	/** A shared mailbox in the folder pane: its name, its folders (inbox first). */
	function sharedMailboxNav(mb) {
		const box = h('div', { class: 'wm-shared-mailbox', dataset: { mailbox: mb.email } })
		const toggle = h('button', {
			type: 'button',
			class: 'wm-shared-mailbox-title',
			'aria-expanded': String(mb.open),
			title: mb.delegate ? _('Boîte dont vous êtes délégué (les dossiers qu\'on vous a partagés) : {email}', { email: mb.email }) : _('Boîte partagée {email}', { email: mb.email }),
			onclick: () => {
				mb.open = !mb.open
				try { localStorage.setItem('webmail.shared.' + mb.email, mb.open ? '1' : '0') } catch (e) { /* ignore */ }
				if (mb.open && !mb.folders) loadSharedFolders(mb)
				renderNav()
			},
		}, (mb.open ? '▾ ' : '▸ ') + (mb.delegate ? '👥 ' : '📮 ') + mb.name)
		box.appendChild(toggle)
		if (!mb.open) return box
		if (mb.error) {
			box.appendChild(h('div', { class: 'wm-muted wm-shared-error' }, mb.error))
			return box
		}
		if (!mb.folders) {
			box.appendChild(h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading-small' })))
			return box
		}
		const ul = h('ul', { class: 'wm-folders' })
		const byParent = {}
		mb.folders.forEach((f) => { (byParent[f.parentId || ''] = byParent[f.parentId || ''] || []).push(f) })
		const add = (f, depth) => {
			const active = f.id === state.folderId
			ul.appendChild(h('li', { class: 'wm-folder-row' }, h('a', {
				href: '#',
				class: 'wm-folder' + (active ? ' active' : '') + (f.unread ? ' has-unread' : ''),
				style: 'padding-inline-start:' + (12 + depth * 16) + 'px',
				onclick: (e) => { e.preventDefault(); selectFolder(f.id) },
				dataset: { folderId: f.id },
			},
			h('span', { class: 'wm-folder-icon', 'aria-hidden': 'true' }, ROLE_ICON[f.role] || '📁'),
			h('span', { class: 'wm-folder-name' }, f.name),
			f.unread && f.role !== 'sentitems' && f.role !== 'deleteditems' ? h('span', { class: 'wm-badge' }, String(f.unread)) : null)))
			;(byParent[f.id] || []).slice().sort((a, b) => a.name.localeCompare(b.name, locale())).forEach((c) => add(c, depth + 1))
		}
		;(byParent[''] || []).slice().sort((a, b) => {
			const ra = a.role ? ROLE_ORDER.indexOf(a.role) : 99
			const rb = b.role ? ROLE_ORDER.indexOf(b.role) : 99
			return ra !== rb ? ra - rb : a.name.localeCompare(b.name, locale())
		}).forEach((f) => add(f, 0))
		box.appendChild(ul)
		return box
	}

	async function loadShared(accountId) {
		try {
			const r = await api('/accounts/' + accountId + '/mailboxes')
			if (accountId !== state.accountId) return
			shared.accountId = accountId
			shared.list = r.mailboxes.map((m) => {
				let open = true
				try { open = localStorage.getItem('webmail.shared.' + m.email) !== '0' } catch (e) { /* ignore */ }
				return Object.assign({ folders: null, open, error: null }, m)
			})
			shared.list.filter((m) => m.open).forEach(loadSharedFolders)
			if (state.module === 'mail') renderNav()
		} catch (e) { /* no shared mailbox */ }
	}

	async function loadSharedFolders(mb) {
		try {
			mb.folders = (await api('/accounts/' + state.accountId + '/folders', { query: { mailbox: mb.email } })).folders
			mb.error = null
		} catch (e) {
			mb.error = e.message
		}
		if (state.module === 'mail') renderNav()
	}

	// ------------------------------------------------------------------
	// mailbox size
	// ------------------------------------------------------------------

	function formatBytes(n) {
		if (n >= 1024 ** 3) return _('{size} Go', { size: (n / 1024 ** 3).toLocaleString(locale(), { maximumFractionDigits: n >= 10 * 1024 ** 3 ? 0 : 1 }) })
		if (n >= 1024 ** 2) return _('{size} Mo', { size: Math.round(n / 1024 ** 2) })
		return _('{size} Ko', { size: Math.max(1, Math.round(n / 1024)) })
	}

	/** Space used by the mailbox, against its limit when Exchange gives it. */
	function usageGauge() {
		const u = state.usage
		if (!u || typeof u.used !== 'number') return null
		// a click: where the space goes, and how to free some
		const title = _('Espace utilisé par la boîte aux lettres — cliquez pour voir les dossiers les plus lourds et libérer de l\'espace')
		if (!u.limit) {
			return h('button', { type: 'button', class: 'wm-quota', title, onclick: openSpace }, h('span', { class: 'wm-muted' }, _('{size} utilisés', { size: formatBytes(u.used) })))
		}
		const pct = Math.min(100, Math.round((u.used / u.limit) * 100))
		const level = pct >= 90 ? 'full' : (pct >= 75 ? 'high' : 'ok')
		return h('button', { type: 'button', class: 'wm-quota wm-quota-' + level, title, onclick: openSpace },
			h('span', { class: 'wm-quota-bar', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': String(pct), 'aria-label': _('Espace utilisé') },
				h('span', { class: 'wm-quota-fill', style: 'width:' + pct + '%' })),
			h('span', { class: 'wm-quota-text' }, _('{used} sur {limit} ({percent} %)', { used: formatBytes(u.used), limit: formatBytes(u.limit), percent: pct })))
	}

	/**
	 * « Libérer de l'espace »: the heaviest folders, each with its largest
	 * messages one click away; the deleted items and the junk mail emptied.
	 */
	function openSpace() {
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const title = _('Libérer de l\'espace')
		const body = h('div', { class: 'wm-space-body' })
		const render = () => {
			clear(body)
			const u = state.usage || {}
			body.appendChild(h('p', {}, u.limit
				? _('{used} utilisés sur {limit}.', { used: formatBytes(u.used), limit: formatBytes(u.limit) })
				: _('{used} utilisés.', { used: formatBytes(u.used || 0) })))
			const folders = state.folders.filter((f) => f.size > 0).sort((a, b) => b.size - a.size).slice(0, 12)
			const max = folders.length ? folders[0].size : 1
			body.appendChild(h('ul', { class: 'wm-space-list' }, folders.map((f) => {
				const emptyable = (f.role === 'deleteditems' && (f.total > 0 || subFolders(f).length > 0)) || (f.role === 'junkemail' && f.total > 0)
				return h('li', { class: 'wm-space-row', dataset: { role: f.role || '' } },
					h('div', { class: 'wm-space-head' },
						h('span', { class: 'wm-space-name' }, folderName(f.id)),
						h('span', { class: 'wm-muted' }, formatBytes(f.size) + ' · ' + (f.total > 1 ? _('{count} messages', { count: f.total }) : _('{count} message', { count: f.total })))),
					h('div', { class: 'wm-space-bar' }, h('div', { class: 'wm-space-fill', style: 'width:' + Math.max(2, Math.round((f.size / max) * 100)) + '%' })),
					h('div', { class: 'wm-space-actions' },
						f.total > 0 ? h('button', {
							type: 'button',
							class: 'wm-small wm-space-largest',
							onclick: () => {
								close()
								state.sort = 'size-desc'
								try { localStorage.setItem('webmail.sort', state.sort) } catch (ex) { /* not kept */ }
								state.grouped = false
								selectFolder(f.id)
							},
						}, _('Plus gros messages')) : null,
						emptyable ? h('button', {
							type: 'button',
							class: 'wm-small wm-danger wm-delete-action wm-space-empty',
							onclick: async (e) => {
								e.currentTarget.disabled = true
								await emptyFolder(f)
								render()
							},
						}, _('Vider')) : null))
			})))
			body.appendChild(h('p', {}, h('button', { type: 'button', class: 'wm-small wm-space-news', onclick: () => { close(); openNewsletters() } }, '📰 ' + _('Nettoyer les lettres d\'information'))))
			body.appendChild(h('p', { class: 'wm-muted' }, _('Avant de supprimer un message, enregistrez dans Fichiers les pièces jointes à garder ; pour en envoyer de lourdes, préférez un lien de partage Nextcloud.')))
		}
		render()
		overlay.appendChild(h('div', { class: 'wm-modal wm-space-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, title), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		const first = body.querySelector('button')
		if (first) first.focus()
	}

	/**
	 * « Notifications » of the settings, all accounts together: « Résumé du matin », the day
	 * in one notification at the hour chosen.
	 */
	function notifySettingsCard() {
		const digest = h('select', { name: 'digestHour', disabled: true }, h('option', { value: '0' }, _('Désactivé')))
		const now = h('button', { type: 'button', class: 'wm-digest-now' }, _('Recevoir le résumé maintenant'))
		const card = h('fieldset', { class: 'wm-account-card wm-notify-settings' },
			h('legend', {}, _('Notifications')),
			// the new messages and the reminders, account by account (filled with the accounts)
			h('div', { class: 'wm-notify-accounts' }),
			h('p', { class: 'wm-muted' }, _('Pour ne plus recevoir de notification à chaque nouveau message (sur le téléphone aussi), décochez la cloche. Les messages de vos expéditeurs prioritaires (⭐) restent signalés.')),
			h('label', { class: 'wm-field' }, h('span', {}, '☀️ ' + _('Résumé du matin')), digest),
			h('p', { class: 'wm-muted' }, _('Chaque jour à l\'heure choisie, une seule notification de Nextcloud résume votre journée, tous comptes réunis : les réunions, les messages non lus (dont les importants et ceux des expéditeurs prioritaires), les réponses à faire, les tâches et les messages à suivre. Un clic ouvre « Aujourd\'hui ».')),
			h('p', {}, now))
		// « Heures calmes »: no new message told in the bell in this time, nor on the weekend if asked
		const hourSel = (name) => h('select', { name }, Array.from({ length: 24 }, (x, n) => h('option', { value: String(n) }, _('{hour} h', { hour: n }))))
		const qOn = h('input', { type: 'checkbox', name: 'quietOn' })
		const qFrom = hourSel('quietFrom')
		const qTo = hourSel('quietTo')
		const qWeekend = h('input', { type: 'checkbox', name: 'quietWeekend' })
		const qVip = h('input', { type: 'checkbox', name: 'quietVip' })
		const qReminders = h('input', { type: 'checkbox', name: 'quietReminders' })
		const qMore = h('div', { class: 'wm-quiet-more' },
			h('label', { class: 'wm-quiet-range' }, _('De'), ' ', qFrom, ' ', _('à'), ' ', qTo),
			h('label', { class: 'wm-quiet-check' }, qWeekend, ' ', _('Et tout le week-end')),
			h('label', { class: 'wm-quiet-check' }, qVip, ' ', _('Signaler quand même les messages des expéditeurs prioritaires')),
			h('label', { class: 'wm-quiet-check' }, qReminders, ' ', _('Signaler quand même les rappels des réunions et des tâches')))
		const quietInputs = [qOn, qFrom, qTo, qWeekend, qVip, qReminders]
		quietInputs.forEach((i) => { i.disabled = true })
		card.append(
			h('label', { class: 'wm-quiet-check wm-quiet-on' }, qOn, ' ', '🌙 ' + _('Heures calmes')),
			qMore,
			h('p', { class: 'wm-muted' }, _('Pendant ces heures, la cloche de Nextcloud (et son application sur téléphone) ne signale plus les nouveaux messages. Ils vous attendent dans la boîte de réception.')))
		const showQuiet = (q) => {
			qOn.checked = q.on
			qFrom.value = String(q.from)
			qTo.value = String(q.to)
			qWeekend.checked = q.weekend
			qVip.checked = q.vip
			qReminders.checked = q.reminders
			qMore.hidden = !q.on
			quietInputs.forEach((i) => { i.disabled = false })
		}
		const saveQuiet = async () => {
			const quiet = { on: qOn.checked, from: Number(qFrom.value), to: Number(qTo.value), weekend: qWeekend.checked, vip: qVip.checked, reminders: qReminders.checked }
			qMore.hidden = !quiet.on
			quietInputs.forEach((i) => { i.disabled = true })
			try {
				const r = await api('/notify-settings', { method: 'POST', body: { quiet } })
				showQuiet(r.quiet)
				toast(r.quiet.on ? _('Heures calmes de {from} h à {to} h', { from: r.quiet.from, to: r.quiet.to }) : _('Heures calmes désactivées'))
			} catch (e) { quietInputs.forEach((i) => { i.disabled = false }); toast(e.message, true) }
		}
		quietInputs.forEach((i) => i.addEventListener('change', saveQuiet))
		const show = (r) => {
			if (r.quiet) showQuiet(r.quiet)
			clear(digest)
			digest.appendChild(h('option', { value: '0' }, _('Désactivé')))
			r.hours.forEach((n) => digest.appendChild(h('option', { value: String(n), selected: n === r.digestHour }, _('À {hour} h', { hour: n }))))
			digest.disabled = false
		}
		digest.addEventListener('change', async () => {
			digest.disabled = true
			try {
				show(await api('/notify-settings', { method: 'POST', body: { digestHour: Number(digest.value) } }))
				toast(digest.value === '0' ? _('Plus de résumé du matin') : _('Résumé du matin chaque jour à {hour} h', { hour: digest.value }))
			} catch (e) { digest.disabled = false; toast(e.message, true) }
		})
		now.addEventListener('click', async () => {
			now.disabled = true
			try {
				const r = await api('/notify-settings/digest-now', { method: 'POST' })
				toast(r.sent ? _('Résumé envoyé : il est dans les notifications de Nextcloud') : _('Rien à signaler aujourd\'hui : pas de résumé'))
			} catch (e) { toast(e.message, true) } finally { now.disabled = false }
		})
		api('/notify-settings').then(show, (e) => toast(e.message, true))
		return card
	}

	/**
	 * « Lettres d'information »: the mailing lists of the inbox, one row per sender (how many,
	 * how heavy, how often opened); leave one and delete its messages, or keep it.
	 */
	async function openNewsletters() {
		const accountId = state.accountId
		const base = '/accounts/' + accountId + '/newsletters'
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const title = _('Lettres d\'information')
		const body = h('div', { class: 'wm-news-body' }, h('span', { class: 'icon-loading' }))
		overlay.appendChild(h('div', { class: 'wm-modal wm-news-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, title), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		let info
		try {
			info = await api(base)
		} catch (e) { close(); toast(e.message, true); return }
		const count = (n) => n > 1 ? _('{count} messages', { count: n }) : _('{count} message', { count: n })
		const render = () => {
			clear(body)
			const rows = info.senders
			body.appendChild(h('p', {}, rows.length
				? _('Les listes de diffusion de la boîte de réception, celles qui envoient le plus d\'abord. Désabonnez-vous de celles que vous ne lisez plus : leurs messages sont supprimés en même temps.')
				: _('Aucune lettre d\'information dans la boîte de réception.')))
			if (info.scanned >= info.max) body.appendChild(h('p', { class: 'wm-muted' }, _('Parmi les {max} messages les plus récents.', { max: info.max })))
			body.appendChild(h('ul', { class: 'wm-news-list' }, rows.map((r) => {
				const who = r.name && r.name.toLowerCase() !== r.email ? r.name : r.email
				const rate = h('span', { class: 'wm-news-rate' + (r.readRate < 25 ? ' wm-news-unread' : '') }, _('ouverts : {rate} %', { rate: r.readRate }))
				const clean = h('button', {
					type: 'button',
					class: 'wm-small wm-danger wm-delete-action wm-news-clean',
					onclick: async (e) => {
						const question = r.method === 'link'
							? _('Supprimer les {count} de {who} ? La page de désinscription de la liste s\'ouvrira : confirmez-y le désabonnement.', { count: count(r.count), who })
							: _('Se désabonner de {who} et supprimer ses {count} ?', { who, count: count(r.count) })
						if (!window.confirm(question)) return
						const btn = e.currentTarget
						btn.disabled = true
						try {
							const res = await api(base + '/clean', { method: 'POST', body: { email: r.email, itemId: r.itemId } })
							if (res.unsubscribe && res.unsubscribe.method === 'link') window.open(res.unsubscribe.url, '_blank', 'noopener,noreferrer')
							unsubscribed.add(r.email)
							info.senders = info.senders.filter((x) => x !== r)
							if (state.accountId === accountId) removeFromList(res.itemIds)
							listCache.clear()
							loadFolders()
							toast(_('{who} : désabonnement demandé, {count} supprimés', { who, count: count(res.count) }))
							render()
						} catch (ex) {
							btn.disabled = false
							toast(ex.message, true)
						}
					},
				}, _('Se désabonner et tout supprimer'))
				const keep = h('button', {
					type: 'button',
					class: 'wm-small wm-news-keep',
					title: _('Ne plus la proposer ici'),
					onclick: async (e) => {
						e.currentTarget.disabled = true
						try {
							info.kept = (await api(base + '/keep', { method: 'POST', body: { email: r.email, keep: true } })).kept
							info.senders = info.senders.filter((x) => x !== r)
							render()
						} catch (ex) { e.currentTarget.disabled = false; toast(ex.message, true) }
					},
				}, _('Garder'))
				return h('li', { class: 'wm-news-row', dataset: { email: r.email } },
					h('div', { class: 'wm-news-head' },
						h('span', { class: 'wm-news-name', title: r.email }, who),
						h('span', { class: 'wm-muted' }, count(r.count) + ' · ' + formatBytes(r.bytes) + ' · '), rate),
					h('div', { class: 'wm-news-actions' }, clean, keep))
			})))
			if (info.kept.length) {
				body.appendChild(h('details', { class: 'wm-news-kept' },
					h('summary', {}, info.kept.length > 1 ? _('{count} listes gardées', { count: info.kept.length }) : _('{count} liste gardée', { count: info.kept.length })),
					h('ul', {}, info.kept.map((email) => h('li', {}, h('span', {}, email), ' ', h('button', {
						type: 'button',
						class: 'wm-small wm-news-unkeep',
						onclick: async () => {
							try {
								await api(base + '/keep', { method: 'POST', body: { email, keep: false } })
								info = await api(base)
								render()
							} catch (ex) { toast(ex.message, true) }
						},
					}, _('Proposer à nouveau')))))))
			}
		}
		render()
		const first = body.querySelector('button')
		if (first) first.focus()
	}

	/**
	 * « Proposer des créneaux »: a few free slots of the calendar, each a link; the person who
	 * receives the message picks one on a page of Nextcloud, without an account, and the meeting
	 * is then made with their invitation.
	 */
	function proposeSlots(subject, insert) {
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const options = (name, list, chosen) => h('select', { name }, list.map(([v, l]) => h('option', { value: String(v), selected: v === chosen }, l)))
		const title = h('input', { type: 'text', name: 'subject', maxlength: '200', value: subject || _('Rendez-vous') })
		const minutes = options('minutes', [[15, _('15 minutes')], [30, _('30 minutes')], [45, _('45 minutes')], [60, _('1 heure')], [90, _('1 h 30')], [120, _('2 heures')]], 30)
		const days = options('days', [[3, _('Les 3 prochains jours')], [7, _('La semaine qui vient')], [14, _('Les 2 prochaines semaines')]], 7)
		const count = options('count', [[3, '3'], [4, '4'], [5, '5'], [6, '6']], 4)
		const field = (label, input) => h('label', { class: 'wm-field' }, h('span', {}, label), input)
		const submit = h('button', { type: 'submit', class: 'primary' }, _('Insérer les créneaux'))
		const form = h('form', {
			class: 'wm-slots-form',
			onsubmit: async (e) => {
				e.preventDefault()
				submit.disabled = true
				try {
					const r = await api('/accounts/' + state.accountId + '/booking', {
						method: 'POST',
						body: { subject: title.value, minutes: Number(minutes.value), days: Number(days.value), count: Number(count.value), tz: TZ },
					})
					const label = (s) => {
						const a = new Date(s.start)
						const b = new Date(s.end)
						return a.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' }) + ', '
							+ a.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) + ' – ' + b.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
					}
					insert('<p>' + escapeHtml(_('Voici mes disponibilités : cliquez sur le créneau qui vous convient, l\'invitation vous arrive aussitôt.')) + '</p>'
						+ '<ul class="wm-slots">' + r.slots.map((s) => '<li><a href="' + escapeHtml(s.url) + '">' + escapeHtml(label(s)) + '</a></li>').join('') + '</ul>'
						+ '<p><a href="' + escapeHtml(r.url) + '">' + escapeHtml(_('Voir tous les créneaux proposés')) + '</a></p>')
					close()
					toast(_('{count} créneaux insérés : ils restent proposés 14 jours, jusqu\'à ce que l\'un soit choisi', { count: r.slots.length }))
				} catch (err) {
					toast(err.message, true)
					submit.disabled = false
				}
			},
		},
		h('p', { class: 'wm-muted' }, _('Les créneaux libres de votre agenda, en semaine de 9 h à 18 h, à partir de dans 2 heures. Le destinataire en choisit un sans compte Nextcloud : le rendez-vous se crée dans votre agenda et l\'invitation lui est envoyée.')),
		field(_('Objet du rendez-vous'), title),
		field(_('Durée'), minutes),
		field(_('Période'), days),
		field(_('Nombre de créneaux'), count),
		h('div', { class: 'wm-form-actions' }, submit, h('button', { type: 'button', onclick: close }, _('Annuler'))))
		overlay.appendChild(h('div', { class: 'wm-modal wm-slots-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Proposer des créneaux') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, '📅 ' + _('Proposer des créneaux')), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			form))
		document.body.appendChild(overlay)
		title.focus()
	}

	const warnedFull = new Set()
	function warnIfFull() {
		const u = state.usage
		if (!u || !u.limit || u.used / u.limit < 0.9 || warnedFull.has(state.accountId)) return
		warnedFull.add(state.accountId)
		toast(_('Votre boîte aux lettres est presque pleine ({percent} %) : videz les éléments supprimés ou archivez des messages, sinon l\'envoi sera bloqué.', { percent: Math.round((u.used / u.limit) * 100) }), true)
	}

	async function loadSnoozes() {
		const account = state.accountId
		try {
			const r = await api('/accounts/' + account + '/snoozes')
			if (account === state.accountId) state.snoozes = new Map(r.snoozes.map((x) => [x.id, x.until]))
		} catch (e) { /* the messages are shown without their time */ }
	}

	async function loadPinned() {
		const account = state.accountId
		try {
			const r = await api('/accounts/' + account + '/pinned')
			if (account !== state.accountId) return
			const before = [...state.pinned.keys()].join('|')
			state.pinned = new Map(r.messages.map((m) => [m.id, m]))
			if ([...state.pinned.keys()].join('|') !== before && state.module === 'mail') renderList(false)
		} catch (e) { /* the list without its pinned messages on top */ }
	}

	/** « Recherches enregistrées »: kept on the server (the same on every device), with their unread counts. */
	async function loadSavedSearches() {
		const account = state.accountId
		try {
			const r = await api('/accounts/' + account + '/saved-searches')
			if (account !== state.accountId) return
			state.savedSearches = r.searches
			if (state.module === 'mail') renderNav()
			countSavedSearches()
		} catch (e) { /* the pane without them */ }
	}
	async function countSavedSearches() {
		const account = state.accountId
		if (!state.savedSearches.length) { state.searchCounts = {}; return }
		try {
			const r = await api('/accounts/' + account + '/saved-searches/counts')
			if (account !== state.accountId) return
			state.searchCounts = r.counts || {}
			if (state.module === 'mail') renderNav()
		} catch (e) { /* no counters */ }
	}
	/** The search of the list as it is now, to keep. */
	function currentSearch() {
		const f = currentFolder()
		return Object.assign({ q: state.query, folder: (f && f.role) || state.folderId }, state.filters)
	}
	const sameSearch = (s, c) => s.q === c.q && ['unread', 'attachments', 'flagged', 'all'].every((k) => !!s[k] === !!c[k])
		&& (s.since || '') === (c.since || '') && (s.all || s.folder === c.folder)
	async function saveSearch() {
		const c = currentSearch()
		const name = (window.prompt(_('Nom de la recherche'), c.q || '') || '').trim()
		if (!name) return
		try {
			const r = await api('/accounts/' + state.accountId + '/saved-searches', { method: 'POST', body: Object.assign({ name }, c) })
			state.savedSearches = r.searches
			toast(_('Recherche « {name} » enregistrée', { name }))
			renderNav()
			renderList(false)
			countSavedSearches()
		} catch (e) { toast(e.message, true) }
	}
	async function deleteSavedSearch(s) {
		try {
			const r = await api('/accounts/' + state.accountId + '/saved-searches/' + encodeURIComponent(s.id), { method: 'DELETE' })
			state.savedSearches = r.searches
			toast(_('Recherche « {name} » supprimée', { name: s.name }))
			renderNav()
			if (state.module === 'mail' && listEl) renderList(state.loadingList && !state.messages.length)
		} catch (e) { toast(e.message, true) }
	}
	/** A saved search opened: its folder, words and filters, as when it was kept. */
	function openSavedSearch(s) {
		state.unified = false
		state.today = false
		saveListCache()
		const folder = state.folders.find((f) => f.role === s.folder || f.id === s.folder)
		state.folderId = folder ? folder.id : s.folder
		state.query = s.q
		state.filters = { unread: !!s.unread, attachments: !!s.attachments, flagged: !!s.flagged, since: s.since || '', all: !!s.all }
		state.showFilters = filtersOn() > 0 || !!s.all
		state.checked.clear()
		state.selectedId = null
		renderNav()
		renderEmptyDetail()
		setView('list')
		loadMessages(true)
	}

	/**
	 * The menu of a message of the list (right-click): the usual actions with their keys.
	 * On a message among several ticked: the actions on all of them.
	 */
	function messageContextMenu(e, m, li) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const role = folderRole()
		const many = state.checked.has(m.id) && state.checked.size > 1
		const ids = many ? [...state.checked] : [m.id]
		li.classList.add('wm-context')
		const menu = h('div', { class: 'wm-cat-menu wm-more-menu wm-context-menu', role: 'menu', 'aria-label': many ? _('{count} messages sélectionnés', { count: ids.length }) : _('Actions sur le message') })
		const close = () => {
			menu.remove(); li.classList.remove('wm-context')
			document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', keys, true)
			window.removeEventListener('blur', close); listEl.removeEventListener('scroll', close)
		}
		const outside = (ev) => { if (!menu.contains(ev.target)) close() }
		const keys = (ev) => {
			if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); close(); li.focus(); return }
			if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
				ev.preventDefault()
				const list = [...menu.querySelectorAll('[role=menuitem]')]
				const i = list.indexOf(document.activeElement)
				list[(i + (ev.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length].focus()
			}
		}
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', keys, true)
		window.addEventListener('blur', close)
		listEl.addEventListener('scroll', close)
		// (the full message, for the answers: opened first)
		const full = async (then) => {
			if (!state.current || state.current.id !== m.id) await openMessage(m.id)
			if (state.current && state.current.id === m.id) then(state.current)
		}
		const item = (cls, icon, label, key, action, danger) => h('button', {
			type: 'button', role: 'menuitem', class: 'wm-menu-item ' + cls + (danger ? ' wm-danger' : ''),
			onclick: () => { close(); action() },
		}, h('span', { class: 'wm-menu-icon', 'aria-hidden': 'true' }, icon), h('span', { class: 'wm-menu-label' }, label), key ? h('kbd', { class: 'wm-menu-key' }, key) : null)
		const sep = () => h('div', { class: 'wm-menu-sep', role: 'separator' })
		const list = state.messages.filter((x) => ids.includes(x.id))
		const allRead = list.every((x) => x.isRead)
		const allFlagged = list.every((x) => x.flagged)
		const notJunkable = ['sentitems', 'drafts', 'deleteditems'].includes(role)
		const parts = []
		if (many) {
			parts.push(h('div', { class: 'wm-cat-title' }, _('{count} messages sélectionnés', { count: ids.length })))
		} else {
			parts.push(
				item('wm-ctx-reply', '↩', _('Répondre'), 'R', () => full((x) => openCompose('reply', x))),
				item('wm-ctx-reply-all', '↩↩', _('Répondre à tous'), 'A', () => full((x) => openCompose('replyAll', x))),
				item('wm-ctx-forward', '↪', _('Transférer'), 'F', () => full((x) => openCompose('forward', x))),
				sep())
		}
		parts.push(
			item('wm-ctx-read', allRead ? '✉' : '✓', allRead ? _('Marquer comme non lu') : _('Marquer comme lu'), many ? null : 'U', () => setReadMany(ids, !allRead)),
			item('wm-ctx-flag', '⚑', allFlagged ? _('Retirer le suivi') : _('Assurer un suivi'), many ? null : 'S', () => setFlagMany(ids)),
			item('wm-ctx-cat', '🏷', _('Catégoriser…'), null, () => categoryMenu(li, () => state.messages.filter((x) => ids.includes(x.id)))))
		if (!many) {
			const pinned = state.pinned.has(m.id)
			parts.push(item('wm-ctx-pin', '📌', pinned ? _('Désépingler') : _('Épingler en haut du dossier'), null, () => togglePin(m)))
			if (role === 'inbox') parts.push(item('wm-ctx-snooze', '⏰', _('Reporter…'), null, () => snoozeMenu(li, m)))
			if (!['sentitems', 'drafts', 'outbox'].includes(role)) parts.push(item('wm-ctx-reply-later', '⏳', _('Répondre plus tard…'), null, () => replyLaterMenu(li, m)))
			if (hasDeck()) parts.push(item('wm-ctx-deck', '🗂', _('Carte Deck…'), null, () => messageToDeck(m)))
			if (hasProjects()) parts.push(item('wm-ctx-project', '📌', _('Tâche de projet…'), null, () => messageToProject(m)))
		}
		parts.push(sep())
		if (canArchive(role)) parts.push(item('wm-ctx-archive', '🗄', _('Archiver'), 'E', () => archiveMessages(ids)))
		parts.push(item('wm-ctx-move', '📁', _('Déplacer vers…'), null, () => moveMenu(li, ids)))
		if (!many && m.from && m.from.email && !m.from.email.startsWith('/')) {
			parts.push(item('wm-ctx-sender', '👤', _('Tous ses messages…'), null, () => senderMessages(m)))
			parts.push(item('wm-ctx-vip', '⭐', isVip(m.from) ? _('Retirer des prioritaires') : _('Expéditeur prioritaire'), null, () => toggleVip(m.from)))
			if (focusOn()) {
				parts.push(inOther(m)
					? item('wm-ctx-focus', '📥', _('Toujours dans Prioritaires'), null, () => setFocus(m.from, 'priority'))
					: item('wm-ctx-focus', '📰', _('Toujours dans Autres'), null, () => setFocus(m.from, 'other')))
			}
		}
		if (!notJunkable) {
			parts.push(role === 'junkemail'
				? item('wm-ctx-junk', '✔', _('Pas indésirable'), null, () => markJunk(ids, false))
				: item('wm-ctx-junk', '⛔', _('Indésirable'), null, () => markJunk(ids, true)))
		}
		parts.push(item('wm-ctx-delete wm-delete-action', '', role === 'deleteditems' ? _('Supprimer définitivement') : _('Supprimer'), _('Suppr'), () => deleteMessages(ids, role === 'deleteditems'), true))
		menu.append(...parts)
		document.body.appendChild(menu)
		// at the pointer (from the keyboard: under the message), inside the window
		const r = li.getBoundingClientRect()
		const x = e.clientX || r.left + 24
		const y = e.clientY || r.bottom
		menu.style.left = Math.max(8, Math.min(x, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		menu.style.top = Math.max(8, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) + 'px'
		const first = menu.querySelector('[role=menuitem]')
		if (first) first.focus({ preventScroll: true })
	}

	/** « Déplacer vers… »: the folders, found by a few letters. */
	function moveMenu(anchor, ids) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const menu = h('div', { class: 'wm-cat-menu wm-more-menu wm-move-menu', role: 'dialog', 'aria-label': _('Déplacer vers') })
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true) }
		const outside = (e) => { if (!menu.contains(e.target)) close() }
		const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', esc, true)
		const filter = h('input', { type: 'search', class: 'wm-move-filter', placeholder: _('Rechercher un dossier'), 'aria-label': _('Rechercher un dossier') })
		const box = h('div', { class: 'wm-move-list' })
		const fill = () => {
			clear(box)
			const q = fold(filter.value.trim())
			moveTargets().filter((f) => !q || fold(f.name).includes(q)).forEach((f) => box.appendChild(h('button', {
				type: 'button', class: 'wm-menu-item', dataset: { folderId: f.id },
				onclick: () => { close(); moveMessages(ids, f.id) },
			}, h('span', { class: 'wm-menu-icon', 'aria-hidden': 'true' }, ROLE_ICON[f.role] || '📁'), h('span', {}, f.name))))
		}
		filter.addEventListener('input', fill)
		filter.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); const b = box.querySelector('button'); if (b) b.click() } })
		fill()
		menu.append(h('div', { class: 'wm-cat-title' }, ids.length > 1 ? _('Déplacer {count} messages vers', { count: ids.length }) : _('Déplacer vers')), filter, box)
		document.body.appendChild(menu)
		const r = anchor.getBoundingClientRect()
		menu.style.left = Math.max(8, Math.min(r.left + 24, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		menu.style.top = Math.max(8, Math.min(r.bottom, window.innerHeight - menu.offsetHeight - 8)) + 'px'
		filter.focus()
	}

	/** « Épingler » / « Désépingler »: at the top of its folder, whatever the order. */
	async function togglePin(m) {
		const pinned = !state.pinned.has(m.id)
		try {
			await api('/accounts/' + state.accountId + '/pinned', { method: 'POST', body: { itemId: m.id, pinned } })
			if (pinned) state.pinned = new Map([[m.id, Object.assign({}, m, { folderId: m.folderId || state.folderId })]].concat([...state.pinned]))
			else state.pinned.delete(m.id)
			toast(pinned ? _('Message épinglé en haut de « {folder} »', { folder: folderName(m.folderId || state.folderId) }) : _('Message désépinglé'))
			renderList(false)
			if (state.selectedId === m.id) openMessage(m.id)
		} catch (e) { toast(e.message, true) }
	}

	async function loadFolders() {
		loadSnoozes()
		if (!signatureSets.has(state.accountId)) loadSignatures(state.accountId)
		loadPinned()
		loadSavedSearches()
		loadVip()
		try {
			const data = await api('/accounts/' + state.accountId + '/folders')
			state.folders = data.folders
			state.usage = data.usage || null
			folderCache.set(String(state.accountId), { folders: data.folders, usage: state.usage })
			persistTab()
			warnIfFull()
			// switch from the "inbox" alias to the real id so the active state works
			const inbox = state.folders.find((f) => f.role === 'inbox')
			if (state.folderId === 'inbox' && inbox) state.folderId = inbox.id
			if (state.module !== 'mail') return
			renderNav()
			if (!state.loadingList && listEl) renderList(false) // folder name in the search placeholder
		} catch (e) {
			toast(e.message, true)
		}
	}

	async function selectAccount(id) {
		state.unified = false
		state.accountId = id
		state.folderId = 'inbox'
		state.folders = []
		// folders seen before in this tab: shown at once (with the real inbox id,
		// so that its remembered list shows too), then refreshed
		const known = folderCache.get(String(id))
		if (known) {
			state.folders = known.folders
			state.usage = known.usage
			const inbox = known.folders.find((f) => f.role === 'inbox')
			if (inbox) state.folderId = inbox.id
		}
		resetSearch()
		try { localStorage.setItem('webmail.account', String(id)) } catch (e) { /* ignore */ }
		if (currentModule()) {
			activateModule()
			return
		}
		renderNav()
		renderEmptyDetail()
		loadOof(id)
		loadShared(id)
		loadCategories(id)
		loadCleanup(id)
		loadRecurring(id)
		await Promise.all([loadFolders(), loadMessages(true)])
	}

	/** « Envois récurrents » of the account shown (the link in the side pane when there are some). */
	async function loadRecurring(accountId) {
		try {
			const r = await api('/accounts/' + accountId + '/recurring')
			if (accountId !== state.accountId) return
			state.recurring = r.items || []
			if (state.module === 'mail') renderNav()
		} catch (e) { /* not shown */ }
	}

	/** How often, in words: « chaque lundi à 09:00 », « le 5 de chaque mois à 08:30 »… */
	function recurringLabel(e) {
		const day = new Date(2024, 0, e.weekday).toLocaleDateString(locale(), { weekday: 'long' })
		return {
			daily: _('chaque jour à {time}', { time: e.time }),
			weekdays: _('chaque jour ouvré à {time}', { time: e.time }),
			weekly: _('chaque {day} à {time}', { day, time: e.time }),
			monthly: _('le {day} de chaque mois à {time}', { day: e.monthday, time: e.time }),
		}[e.freq] || ''
	}

	/** « Envois récurrents »: each one, its next sending; change, pause, send now, delete. */
	async function openRecurring() {
		const accountId = state.accountId
		state.vipView = false
		state.today = false
		state.filesView = false
		renderNav()
		setView('detail')
		clear(detailEl)
		const list = h('div', { class: 'wm-recurring-body' })
		const box = h('div', { class: 'wm-files wm-recurring-view' },
			h('div', { class: 'wm-today-head' },
				h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Retour'), onclick: () => setView('list') }, '←'),
				h('h2', {}, '🔁 ' + _('Envois récurrents'))),
			list)
		detailEl.appendChild(box)
		const call = async (path, body, done) => {
			try {
				const r = await api('/accounts/' + accountId + '/recurring' + path, { method: 'POST', body })
				if (r.items) state.recurring = r.items
				if (done) toast(done)
				render()
				renderNav()
			} catch (ex) { toast(ex.message, true) }
		}
		const render = () => {
			clear(list)
			list.appendChild(h('p', { class: 'wm-muted' }, _('Pour en créer un : un nouveau message, puis « Répéter l\'envoi » sous le texte.')))
			if (!state.recurring.length) { list.appendChild(h('p', { class: 'wm-empty' }, _('Aucun envoi récurrent'))); return }
			list.appendChild(h('ul', { class: 'wm-recurring-list' }, state.recurring.map((e) => h('li', { class: 'wm-recurring-item' + (e.paused ? ' paused' : ''), dataset: { id: e.id } },
				h('div', { class: 'wm-recurring-head' },
					h('strong', { class: 'wm-recurring-subject' }, e.subject || _('(sans objet)')),
					h('span', { class: 'wm-muted' }, ' · ' + _('à {who}', { who: e.to.concat(e.cc).join(', ') }))),
				h('div', { class: 'wm-recurring-when' }, '🔁 ' + recurringLabel(e) + ' · ' + (e.paused
					? _('en pause')
					: _('prochain envoi : {date}', { date: new Date(e.next).toLocaleString(locale(), { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) }))),
				e.error ? h('div', { class: 'wm-form-error' }, _('Dernier essai en échec : {error}', { error: e.error })) : null,
				h('div', { class: 'wm-recurring-actions' },
					h('button', { type: 'button', class: 'wm-small wm-recurring-edit', onclick: () => openCompose('new', null, {
						to: e.to.join(', '), cc: e.cc.join(', '), bcc: e.bcc.join(', '), subject: e.subject, bodyHtml: e.bodyHtml, recurring: e,
					}) }, '✏️ ' + _('Modifier')),
					h('button', { type: 'button', class: 'wm-small wm-recurring-pause', onclick: () => call('/pause', { rid: e.id, paused: !e.paused }, e.paused ? _('Envois repris') : _('Envois en pause')) },
						e.paused ? '▶ ' + _('Reprendre') : '⏸ ' + _('Mettre en pause')),
					h('button', { type: 'button', class: 'wm-small wm-recurring-send', onclick: () => call('/send', { rid: e.id }, _('Envoyé maintenant (la suite ne change pas)')) }, '✉ ' + _('Envoyer maintenant')),
					h('button', { type: 'button', class: 'wm-small wm-danger wm-delete-action wm-recurring-delete', onclick: () => {
						if (window.confirm(_('Supprimer l\'envoi récurrent « {subject} » ?', { subject: e.subject }))) call('/delete', { rid: e.id }, _('Envoi récurrent supprimé'))
					} }, _('Supprimer')))))))
		}
		render()
	}

	/** « Nettoyage automatique »: folder id -> days, for the account shown. */
	async function loadCleanup(accountId) {
		try {
			const r = await api('/accounts/' + accountId + '/cleanup')
			if (accountId !== state.accountId) return
			state.cleanup = r.rules || {}
			if (state.module === 'mail') renderNav()
		} catch (e) { /* not shown */ }
	}

	/** « Nettoyage automatique… » of a folder: the messages older than some days deleted each night. */
	function cleanupFolder(f) {
		const accountId = state.accountId
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const now = (state.cleanup || {})[f.id] || 0
		const days = h('select', { name: 'cleanupDays' }, [0, 7, 14, 30, 60, 90, 180, 365].map((n) => h('option', { value: String(n), selected: n === now },
			n === 0 ? _('Jamais') : _('Après {count} jours', { count: n }))))
		const permanent = f.role === 'deleteditems'
		const title = _('Nettoyage automatique de « {name} »', { name: folderName(f.id) })
		const save = h('button', { type: 'submit', class: 'primary' }, _('Enregistrer'))
		overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small wm-cleanup-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, '🧹 ' + title), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('form', {
				class: 'wm-cleanup-form',
				onsubmit: async (e) => {
					e.preventDefault()
					save.disabled = true
					try {
						const r = await api('/accounts/' + accountId + '/cleanup', { method: 'POST', body: { folderId: f.id, days: Number(days.value) } })
						if (accountId === state.accountId) state.cleanup = r.rules || {}
						close()
						renderNav()
						toast(days.value === '0'
							? _('Plus de nettoyage automatique pour « {name} »', { name: folderName(f.id) })
							: _('« {name} » : les messages de plus de {count} jours seront supprimés chaque nuit', { name: folderName(f.id), count: days.value }))
					} catch (ex) { save.disabled = false; toast(ex.message, true) }
				},
			},
			h('label', { class: 'wm-field' }, h('span', {}, _('Supprimer les messages')), days),
			h('p', { class: 'wm-muted' }, permanent
				? _('Chaque nuit, les messages plus anciens sont supprimés définitivement. Les messages suivis (⚑) ou épinglés sont gardés.')
				: _('Chaque nuit, les messages plus anciens vont dans « Éléments supprimés » (récupérables de là). Les messages suivis (⚑) ou épinglés sont gardés. Les sous-dossiers ne sont pas concernés.')),
			h('div', { class: 'wm-form-actions' }, h('button', { type: 'button', onclick: close }, _('Annuler')), save))))
		document.body.appendChild(overlay)
		days.focus()
	}

	// ------------------------------------------------------------------
	// automatic replies (out of office)
	// ------------------------------------------------------------------

	/** account id -> automatic reply settings */
	const oofState = {}

	async function loadOof(accountId) {
		try {
			oofState[accountId] = await api('/accounts/' + accountId + '/oof')
			if (accountId === state.accountId && state.module === 'mail') renderNav()
		} catch (e) { /* not shown when Exchange does not answer */ }
	}

	const shortDate = (iso) => new Date(iso).toLocaleString(locale(), { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })

	/** Reminder in the folder pane while automatic replies are on. */
	function oofBanner() {
		const o = oofState[state.accountId]
		if (!o || !o.active) return null
		const account = state.accounts.find((a) => a.id === state.accountId)
		return h('div', { class: 'wm-oof-banner', role: 'status' },
			h('div', {}, '🌴 ' + (o.state === 'Scheduled' && o.end ? _('Réponse automatique activée jusqu\'au {date}', { date: shortDate(o.end) }) : _('Réponse automatique activée'))),
			h('div', {},
				h('a', { href: '#', onclick: (e) => { e.preventDefault(); openOof(account) } }, _('Modifier')), ' · ',
				h('a', {
					href: '#',
					onclick: async (e) => {
						e.preventDefault()
						try {
							oofState[account.id] = await api('/accounts/' + account.id + '/oof', { method: 'POST', body: { state: 'Disabled', audience: o.audience, internal: o.internal, external: o.external } })
							toast(_('Réponse automatique désactivée'))
							renderNav()
						} catch (err) { toast(err.message, true) }
					},
				}, _('Désactiver'))))
	}

	/** Same settings as Outlook's "Automatic replies". */
	async function openOof(account) {
		const overlay = h('div', { class: 'wm-overlay' })
		const onKey = (e) => { if (e.key === 'Escape') close() }
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const body = h('div', { class: 'wm-event-form' }, h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading' })))
		overlay.appendChild(h('div', { class: 'wm-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Réponse automatique') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, _('Réponse automatique – {email}', { email: account.email })),
				h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		let o
		try {
			o = await api('/accounts/' + account.id + '/oof')
		} catch (e) {
			clear(body)
			body.appendChild(h('div', { class: 'wm-form-error' }, e.message))
			return
		}
		const local = (iso, fallbackDays) => {
			const d = iso ? new Date(iso) : new Date(Date.now() + fallbackDays * 86400000)
			if (!iso) d.setHours(fallbackDays ? 18 : 8, 0, 0, 0)
			const p = (n) => String(n).padStart(2, '0')
			return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes())
		}
		const radio = (value, label) => h('label', { class: 'wm-radio' },
			h('input', { type: 'radio', name: 'oofState', value, checked: o.state === value, onchange: sync }), ' ' + label)
		// Exchange keeps an old period when none is set: propose today → in a week instead
		const current = o.state === 'Scheduled' && o.end && new Date(o.end) > new Date()
		const start = h('input', { type: 'datetime-local', name: 'oofStart', value: local(current ? o.start : null, 0) })
		const end = h('input', { type: 'datetime-local', name: 'oofEnd', value: local(current ? o.end : null, 7) })
		const internal = h('textarea', { name: 'oofInternal', rows: '5', placeholder: _('Bonjour, je suis absent jusqu\'au … Pour toute urgence, contactez …') })
		internal.value = o.internal || ''
		const audience = h('select', { name: 'oofAudience' },
			[['None', _('Ne pas répondre aux personnes extérieures')], ['Known', _('Répondre seulement à mes contacts extérieurs')], ['All', _('Répondre à toutes les personnes extérieures')]]
				.map(([v, l]) => h('option', { value: v, selected: o.audience === v }, l)))
		const differs = h('input', { type: 'checkbox', name: 'oofDiffers', checked: !!o.external && o.external !== o.internal, onchange: sync })
		const external = h('textarea', { name: 'oofExternal', rows: '4', placeholder: _('Message pour les personnes extérieures') })
		external.value = o.external && o.external !== o.internal ? o.external : ''
		const period = h('div', { class: 'wm-oof-period' }, h('label', {}, _('Du '), start), h('label', {}, _(' au '), end))
		const externalBox = h('div', {}, h('label', { class: 'wm-radio' }, differs, ' ' + _('Message différent pour l\'extérieur')), external)
		const details = h('div', {}, h('label', { class: 'wm-field wm-field-top' }, h('span', {}, _('Message')), internal),
			h('label', { class: 'wm-field' }, h('span', {}, _('Extérieur')), audience), externalBox)
		function sync() {
			const st = overlay.querySelector('input[name=oofState]:checked').value
			period.hidden = st !== 'Scheduled'
			details.hidden = st === 'Disabled'
			externalBox.hidden = audience.value === 'None'
			external.hidden = !differs.checked
		}
		audience.addEventListener('change', sync)
		// the status of Nextcloud: « En vacances » while the automatic reply is active
		const ncStatus = h('input', { type: 'checkbox', name: 'oofNextcloudStatus', checked: o.nextcloudStatus !== false })
		const ncStatusRow = h('label', { class: 'wm-radio wm-oof-nc-status' }, ncStatus, ' ' + _('Afficher « En vacances » dans mon statut Nextcloud pendant l\'absence'))
		const err = h('div', { class: 'wm-form-error', role: 'alert' })
		const save = h('button', { type: 'submit', class: 'primary' }, _('Enregistrer'))
		clear(body)
		body.appendChild(h('form', {
			class: 'wm-event-form',
			onsubmit: async (e) => {
				e.preventDefault()
				err.textContent = ''
				const st = overlay.querySelector('input[name=oofState]:checked').value
				save.disabled = true
				try {
					oofState[account.id] = await api('/accounts/' + account.id + '/oof', {
						method: 'POST',
						body: {
							state: st,
							audience: audience.value,
							start: st === 'Scheduled' ? new Date(start.value).toISOString() : '',
							end: st === 'Scheduled' ? new Date(end.value).toISOString() : '',
							internal: internal.value,
							external: differs.checked ? external.value : '',
							nextcloudStatus: ncStatus.checked,
						},
					})
					close()
					const r = oofState[account.id]
					toast(r.state === 'Disabled' ? _('Réponse automatique désactivée')
						: r.state === 'Enabled' ? _('Réponse automatique activée')
							: _('Réponse automatique programmée du {start} au {end}', { start: shortDate(r.start), end: shortDate(r.end) }))
					if (account.id === state.accountId) renderNav()
				} catch (ex) {
					err.textContent = ex.message
					save.disabled = false
				}
			},
		},
		h('div', { class: 'wm-oof-states' },
			radio('Disabled', _('Ne pas envoyer de réponse automatique')),
			radio('Enabled', _('Envoyer une réponse automatique')),
			radio('Scheduled', _('Envoyer une réponse automatique pendant une période'))),
		period, details, ncStatusRow, err,
		h('div', { class: 'wm-compose-actions' }, save, h('button', { type: 'button', onclick: close }, _('Annuler')))))
		sync()
	}

	/**
	 * « Classer les pièces jointes dans Fichiers »: sender (address or @domain) → folder; the
	 * messages arriving from now on have their attachments put there by Nextcloud.
	 */
	async function openAutoFile(account, prefillFrom) {
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const base = '/accounts/' + account.id + '/autofile'
		const list = h('ul', { class: 'wm-autofile-list' })
		const show = (rules) => {
			clear(list)
			if (!rules.length) list.appendChild(h('li', { class: 'wm-muted' }, _('Aucune règle : les pièces jointes restent dans les messages.')))
			rules.forEach((r) => list.appendChild(h('li', { dataset: { from: r.from } },
				h('span', {}, r.from), ' → ', h('strong', {}, r.folder), ' ',
				h('button', { type: 'button', class: 'wm-small', 'aria-label': _('Retirer la règle de {from}', { from: r.from }), onclick: async () => {
					try { show((await api(base + '/remove', { method: 'POST', body: { from: r.from } })).rules) } catch (e) { toast(e.message, true) }
				} }, '✕'))))
		}
		const from = h('input', { type: 'text', name: 'autofileFrom', placeholder: _('facturation@fournisseur.fr ou @fournisseur.fr'), value: prefillFrom || '' })
		const folder = h('input', { type: 'text', name: 'autofileFolder', placeholder: '/Documents/Factures' })
		const pick = h('button', { type: 'button', onclick: () => {
			if (!(OC.dialogs && OC.dialogs.filepicker)) return
			OC.dialogs.filepicker(_('Dossier de destination'), (dir) => { if (dir) folder.value = dir }, false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		} }, '📁 ' + _('Choisir'))
		const form = h('form', {
			class: 'wm-event-form',
			onsubmit: async (e) => {
				e.preventDefault()
				try {
					show((await api(base, { method: 'POST', body: { from: from.value, folder: folder.value } })).rules)
					toast(_('Les pièces jointes de {from} iront dans {folder}', { from: from.value.trim().toLowerCase(), folder: folder.value.trim() }))
					from.value = ''
				} catch (ex) { toast(ex.message, true) }
			},
		},
		h('label', { class: 'wm-field' }, h('span', {}, _('Expéditeur')), from),
		h('label', { class: 'wm-field' }, h('span', {}, _('Dossier')), folder, pick),
		h('div', { class: 'wm-compose-actions' }, h('button', { type: 'submit', class: 'primary' }, _('Ajouter'))))
		overlay.appendChild(h('div', { class: 'wm-modal wm-autofile', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Pièces jointes → Fichiers') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, '📂 ' + _('Pièces jointes → Fichiers')), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('div', { class: 'wm-modal-body' },
				h('p', { class: 'wm-muted' }, _('Les pièces jointes des messages qui arrivent de ces expéditeurs sont rangées par Nextcloud dans le dossier choisi (toutes les 10 minutes, même webmail fermé). Les messages déjà reçus ne sont pas concernés.')),
				list, form)))
		document.body.appendChild(overlay)
		try { show((await api(base)).rules) } catch (e) { toast(e.message, true) }
		;(prefillFrom ? folder : from).focus()
	}

	function openRules(account, prefill) {
		if (!window.WebmailRules) { toast(_('Module indisponible'), true); return }
		window.WebmailRules.open(core, account, prefill)
	}

	/** A new rule for the messages of this sender, to be completed. */
	function ruleFromMessage(m) {
		const account = state.accounts.find((a) => a.id === state.accountId)
		const from = m.from && m.from.email && !m.from.email.startsWith('/') ? m.from.email : ''
		openRules(account, {
			name: _('Messages de {sender}', { sender: (m.from && (m.from.name || m.from.email)) || _('cet expéditeur') }),
			conditions: from ? { from: [from] } : { subject: [m.subject || ''] },
			actions: {},
		})
	}

	function selectFolder(id) {
		state.unified = false
		state.today = false
		state.filesView = false
		state.vipView = false
		saveListCache()
		state.folderId = id
		resetSearch()
		state.checked.clear()
		state.selectedId = null
		renderNav()
		renderEmptyDetail()
		setView('list')
		loadMessages(true)
	}

	// ------------------------------------------------------------------
	// message list
	// ------------------------------------------------------------------

	/**
	 * reset: (re)load the folder from the top. A folder already seen is shown
	 * at once from the cache and refreshed in the background. A newer call
	 * (another folder clicked meanwhile) wins over an older one.
	 */
	/**
	 * @param {boolean} reset
	 * @param {number} [count] rows to add (default: a page)
	 */
	async function loadMessages(reset, count) {
		if (state.module !== 'mail') return
		if (!reset && (state.loadingList || !state.hasMore)) return
		const seq = ++listSeq
		let limit = count || PAGE_SIZE
		let firstPage = false
		state.loadingList = true
		if (reset) {
			const cached = !isSearching() && listCache.get(listKey())
			if (cached) {
				state.messages = cached.messages.slice()
				state.total = cached.total
				state.hasMore = cached.hasMore
				limit = Math.min(100, Math.max(PAGE_SIZE, cached.messages.length))
				renderList(false, cached.scrollTop)
			} else {
				state.messages = []
				state.total = 0
				state.hasMore = false
				renderList(true)
				// a folder never seen: its first rows, then the rest of the page
				limit = FIRST_PAGE
				firstPage = true
			}
		}
		try {
			const sentAt = Date.now()
			const data = await api(listEndpoint(), {
				query: listQuery(reset ? 0 : state.messages.length, limit),
			})
			// a newer load (another folder, a search) replaced this one; the folder id
			// itself may change meanwhile ("inbox" becomes its real id)
			if (seq !== listSeq) return
			data.items = withLocalEdits(data.items, sentAt)
			state.messages = reset ? data.items : state.messages.concat(data.items)
			state.total = data.total
			state.hasMore = data.hasMore
		} catch (e) {
			if (seq === listSeq) toast(e.message, true)
		} finally {
			if (seq === listSeq) {
				state.loadingList = false
				if (state.module === 'mail') {
					renderList(false)
					saveListCache()
				}
			}
		}
		if (seq !== listSeq || state.module !== 'mail') return
		if (firstPage && state.hasMore && state.messages.length < PAGE_SIZE) {
			await loadMessages(false, PAGE_SIZE - state.messages.length)
			// (the page completed: the rest is loaded ahead as after a full one)
			if (reset && state.module === 'mail') { prefetchUnreadWhenIdle(); prefetchModulesWhenIdle() }
			return
		}
		if (reset) { prefetchUnreadWhenIdle(); prefetchModulesWhenIdle() }
	}

	/**
	 * The first unread messages of the inbox, loaded while the browser has
	 * nothing else to do (not marked as read): the first click opens at once.
	 * Not on a connection that asks to save data, nor in a hidden tab.
	 */
	function prefetchUnreadWhenIdle() {
		if (folderRole() !== 'inbox' || isSearching() || document.hidden) return
		if (navigator.connection && navigator.connection.saveData) return
		const seq = listSeq
		const accountId = state.accountId
		const ids = state.messages.filter((m) => !m.isRead && !msgCache.has(msgKey(m.id))).slice(0, IDLE_PREFETCH).map((m) => m.id)
		if (!ids.length) return
		const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500))
		// stop when the user moved to another folder or another account
		const current = () => seq === listSeq && accountId === state.accountId && state.module === 'mail'
		const next = (i) => {
			if (i >= ids.length || !current()) return
			idle(() => (current() ? prefetchMessage(ids[i]).catch(() => null).then(() => next(i + 1)) : null), { timeout: 4000 })
		}
		next(0)
	}

	/** account id -> when its calendar, contacts and tasks were last loaded ahead */
	const modulesPrefetched = new Map()
	const MODULES_PREFETCH_EVERY = 10 * 60 * 1000

	/**
	 * The calendar, the contacts and the tasks loaded while the browser has nothing else
	 * to do, one after the other, so that their tab shows at once (then refreshes).
	 * Once per account (again after 10 minutes); not on a connection that asks to save data,
	 * nor in a hidden tab; stops when the account changes.
	 */
	function prefetchModulesWhenIdle() {
		if (folderRole() !== 'inbox' || document.hidden || state.module !== 'mail') return
		if (navigator.connection && navigator.connection.saveData) return
		const accountId = state.accountId
		if (Date.now() - (modulesPrefetched.get(accountId) || 0) < MODULES_PREFETCH_EVERY) return
		modulesPrefetched.set(accountId, Date.now())
		const idle = window.requestIdleCallback || ((fn) => setTimeout(fn, 1500))
		const mods = ['calendar', 'tasks', 'contacts'].map((k) => window.WebmailModules[k]).filter((m) => m && m.prefetch)
		const next = (i) => {
			if (i >= mods.length || accountId !== state.accountId) return
			idle(() => {
				if (accountId !== state.accountId) return
				// (a failure is not shown: the tab loads again when opened)
				Promise.resolve().then(() => mods[i].prefetch(core)).catch(() => null).then(() => next(i + 1))
			}, { timeout: 5000 })
		}
		next(0)
	}

	async function refresh() {
		if (!state.accountId || document.hidden || state.module !== 'mail') return
		if (state.unified) { loadUnified(); return }
		loadFolders()
		if (state.messages.length <= 100 && !state.loadingList) {
			const seq = listSeq
			try {
				const sentAt = Date.now()
				const data = await api(listEndpoint(), {
					query: listQuery(0, Math.max(PAGE_SIZE, state.messages.length)),
				})
				if (seq !== listSeq || state.module !== 'mail') return
				state.messages = withLocalEdits(data.items, sentAt)
				state.total = data.total
				state.hasMore = data.hasMore
				renderList(false)
				saveListCache()
			} catch (e) { /* silent */ }
		}
	}

	/**
	 * @param {boolean} loading show a spinner instead of the messages
	 * @param {number} [scrollTop] scroll position to restore (default: keep the current one)
	 */
	/** « Toutes les boîtes de réception »: the latest messages of every account's inbox, by date. */
	function openUnified() {
		saveListCache()
		state.unified = true
		state.today = false
		state.selectedId = null
		state.checked.clear()
		resetSearch()
		renderNav()
		renderEmptyDetail()
		setView('list')
		renderList(!state.unifiedItems.length)
		loadUnified()
	}

	const UNIFIED_PER_ACCOUNT = 30
	let unifiedSeq = 0
	async function loadUnified() {
		const mine = ++unifiedSeq
		const lists = await Promise.all(state.accounts.map((a) => api('/accounts/' + a.id + '/messages', { query: { folder: 'inbox', offset: 0, limit: UNIFIED_PER_ACCOUNT, q: '' } })
			.then((d) => d.items.map((m) => Object.assign({}, m, { accountId: a.id, accountEmail: a.email })))
			.catch((e) => { toast(_('{email} : {error}', { email: a.email, error: e.message }), true); return [] })))
		if (mine !== unifiedSeq || !state.unified) return
		state.unifiedItems = lists.flat().sort((x, y) => String(y.date).localeCompare(String(x.date)))
		renderList(false)
	}

	/**
	 * « Aujourd'hui »: the meetings of the day (joined in one click), the tasks due or late,
	 * the messages followed up whose date has come, those put aside that come back today:
	 * all the accounts together, in the reading pane.
	 */
	let todaySeq = 0
	async function openToday() {
		const mine = ++todaySeq
		state.today = true
		state.filesView = false
		state.vipView = false
		renderNav()
		setView('detail')
		clear(detailEl)
		detailEl.appendChild(h('div', { class: 'wm-today' },
			h('h2', {}, '☀️ ' + _('Aujourd\'hui')),
			h('div', { class: 'wm-loading' }, _('Chargement…'))))
		let data
		try {
			data = await api('/today', { query: { tz: TZ } })
		} catch (e) {
			if (mine === todaySeq) { clear(detailEl); detailEl.appendChild(h('div', { class: 'wm-empty' }, e.message)) }
			return
		}
		if (mine !== todaySeq || !state.today) return
		renderToday(data)
	}

	function renderToday(data) {
		const time = (iso) => new Date(iso).toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
		const day = (ymd) => new Date(ymd + 'T12:00:00').toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })
		const many = state.accounts.length > 1
		const who = (x) => many ? h('span', { class: 'wm-today-account' }, x.account) : null
		const sender = (from) => from ? (from.name || from.email || '') : ''
		const go = async (accountId, then) => {
			state.today = false
			if (accountId !== state.accountId) await selectAccount(accountId)
			then()
		}
		const section = (cls, title, items, row, empty) => h('section', { class: 'wm-today-section ' + cls },
			h('h3', {}, title, items.length ? h('span', { class: 'wm-today-count' }, String(items.length)) : null),
			items.length ? h('ul', {}, items.map(row)) : h('p', { class: 'wm-muted' }, empty))
		const now = Date.now()
		const meetings = section('wm-today-meetings', '📅 ' + _('Réunions'), data.meetings, (m) => h('li', { class: 'wm-today-item' + (m.over ? ' over' : '') + (!m.allDay && Date.parse(m.start) <= now && !m.over ? ' now' : '') },
			h('button', {
				type: 'button',
				class: 'wm-today-open',
				onclick: () => go(m.accountId, () => {
					selectModule('calendar')
					const cal = window.WebmailModules.calendar
					if (cal && cal.openLinked) cal.openLinked(core, m.id)
				}),
			},
			h('span', { class: 'wm-today-when' }, m.allDay ? _('Journée') : time(m.start) + ' – ' + time(m.end)),
			h('span', { class: 'wm-today-subject' }, m.subject || _('(sans titre)')),
			m.location && !/^https?:\/\//i.test(m.location) ? h('span', { class: 'wm-muted' }, m.location) : null,
			who(m)),
			m.join && !m.over ? h('a', { class: 'button primary wm-today-join', href: m.join, target: '_blank', rel: 'noopener noreferrer' }, '🎥 ' + _('Rejoindre')) : null),
		_('Aucune réunion aujourd\'hui'))
		const tasks = section('wm-today-tasks', '✅ ' + _('Tâches à faire'), data.tasks, (t) => h('li', { class: 'wm-today-item' + (t.late ? ' late' : '') },
			h('button', {
				type: 'button',
				class: 'wm-today-open',
				onclick: () => go(t.accountId, () => {
					selectModule('tasks')
					const tk = window.WebmailModules.tasks
					if (tk && tk.openLinked) tk.openLinked(core, t.id)
				}),
			},
			h('span', { class: 'wm-today-when' }, t.late ? _('En retard ({date})', { date: day(t.due) }) : _('Aujourd\'hui')),
			h('span', { class: 'wm-today-subject' }, t.subject || _('(sans titre)')),
			who(t))),
		_('Aucune tâche pour aujourd\'hui'))
		const message = (kind) => (m) => h('li', { class: 'wm-today-item' + (m.late ? ' late' : '') },
			h('button', {
				type: 'button',
				class: 'wm-today-open',
				onclick: () => go(m.accountId, () => openMessage(m.id)),
			},
			h('span', { class: 'wm-today-when' }, kind === 'snoozed' ? _('Revient à {time}', { time: time(m.until) }) : m.late ? _('En retard ({date})', { date: day(m.due) }) : _('Aujourd\'hui')),
			h('span', { class: 'wm-today-subject' }, m.subject || _('(sans objet)')),
			h('span', { class: 'wm-muted' }, sender(m.from)),
			who(m)))
		const flagged = section('wm-today-flagged', '🚩 ' + _('Messages à suivre'), data.flagged, message('flagged'), _('Aucun suivi arrivé à échéance'))
		const snoozed = section('wm-today-snoozed', '⏰ ' + _('Messages reportés qui reviennent'), data.snoozed, message('snoozed'), _('Aucun message reporté ne revient aujourd\'hui'))
		const toReply = section('wm-today-to-reply', '⏳ ' + _('À répondre'), data.toReply || [], (m) => h('li', { class: 'wm-today-item' + (Date.parse(m.until) <= now ? ' late' : '') },
			h('button', { type: 'button', class: 'wm-today-open', onclick: () => go(m.accountId, () => openMessage(m.id)) },
				h('span', { class: 'wm-today-when' }, Date.parse(m.until) <= now ? _('En retard') : snoozeLabel(m.until)),
				h('span', { class: 'wm-today-subject' }, m.subject || _('(sans objet)')),
				h('span', { class: 'wm-muted' }, sender(m.from)),
				who(m)),
			h('button', { type: 'button', class: 'wm-small wm-today-done', title: _('Ne plus me le rappeler'), 'aria-label': _('Ne plus me le rappeler'), onclick: async (e) => {
				const li = e.currentTarget.closest('li')
				try { await api('/accounts/' + m.accountId + '/reply-later/remove', { method: 'POST', body: { itemId: m.id } }); li.remove() } catch (err) { toast(err.message, true) }
			} }, '✓')), _('Aucun message à répondre'))
		const date = new Date(data.date + 'T12:00:00').toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' })
		clear(detailEl)
		detailEl.appendChild(h('div', { class: 'wm-today' },
			h('div', { class: 'wm-today-head' },
				h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Retour'), onclick: () => { state.today = false; renderNav(); setView('list') } }, '←'),
				h('h2', {}, '☀️ ' + _('Aujourd\'hui'), h('span', { class: 'wm-today-date' }, date)),
				h('button', { type: 'button', class: 'wm-icon-btn wm-today-refresh', title: _('Actualiser'), 'aria-label': _('Actualiser'), onclick: () => openToday() }, '⟳')),
			data.failed && data.failed.length ? h('p', { class: 'wm-search-info wm-muted' }, _('Non consultés : {books}', { books: data.failed.join(', ') })) : null,
			h('div', { class: 'wm-today-grid' }, meetings, tasks, toReply, flagged, snoozed)))
	}

	// ------------------------------------------------------------------
	// « Pièces jointes »: every file received, found by name, kind, sender
	// ------------------------------------------------------------------

	let filesSeq = 0
	const FILE_KINDS = () => [
		['', _('Tous les types')], ['pdf', 'PDF'], ['image', _('Images')], ['document', _('Documents')],
		['sheet', _('Tableurs')], ['presentation', _('Présentations')], ['archive', _('Archives (.zip…)')], ['other', _('Autres')],
	]
	const KIND_ICON = { pdf: '📕', image: '🖼', document: '📄', sheet: '📊', presentation: '📽', archive: '🗜', other: '📎' }

	function openFiles() {
		state.filesView = true
		state.today = false
		state.vipView = false
		const view = { q: '', kind: '', rows: [], next: 0, hasMore: false, loading: false, checked: new Set() }
		renderNav()
		setView('detail')
		clear(detailEl)
		const search = h('input', { type: 'search', class: 'wm-files-search', placeholder: _('Nom du fichier, expéditeur, objet…'), 'aria-label': _('Rechercher une pièce jointe') })
		const kind = h('select', { class: 'wm-files-kind', 'aria-label': _('Type de fichier') }, FILE_KINDS().map(([v, l]) => h('option', { value: v }, l)))
		const count = h('span', { class: 'wm-muted wm-files-count' })
		const saveBtn = h('button', { type: 'button', class: 'primary wm-files-save', disabled: true, onclick: () => saveAttachments(view.rows.filter((r) => view.checked.has(r.id))) })
		const zipBtn = h('a', { class: 'button wm-files-zip', download: '' })
		const body = h('tbody')
		const more = h('button', { type: 'button', class: 'wm-files-more', hidden: true, onclick: () => load(false) }, _('Afficher plus'))
		const actions = () => {
			const n = view.checked.size
			saveBtn.disabled = !n
			saveBtn.textContent = '☁️ ' + (n ? _('Enregistrer dans Fichiers ({count})', { count: n }) : _('Enregistrer dans Fichiers'))
			zipBtn.hidden = n < 2
			const qs = new URLSearchParams({ name: _('Pièces jointes') })
			view.rows.filter((r) => view.checked.has(r.id)).forEach((r) => qs.append('ids[]', r.id))
			zipBtn.href = OC.generateUrl('/apps/webmail/api/accounts/' + state.accountId + '/attachments/zip') + '?' + qs
			zipBtn.textContent = '⬇︎ ' + _('Télécharger (.zip)')
		}
		const row = (r) => {
			const tick = h('input', { type: 'checkbox', class: 'wm-files-check', 'aria-label': _('Sélectionner {name}', { name: r.name }), checked: view.checked.has(r.id),
				onchange: (e) => { if (e.target.checked) view.checked.add(r.id); else view.checked.delete(r.id); actions() } })
			const from = r.from ? (r.from.name || r.from.email || '') : ''
			return h('tr', { class: 'wm-files-row', dataset: { kind: r.kind } },
				h('td', {}, tick),
				h('td', { class: 'wm-files-name' },
					h('span', { 'aria-hidden': 'true' }, (KIND_ICON[r.kind] || '📎') + ' '),
					h('a', { href: attachmentUrl(r), download: r.name, title: _('Télécharger') }, r.name),
					previewKind(r) ? h('button', { type: 'button', class: 'wm-small wm-files-preview', title: _('Aperçu'), onclick: () => openPreview([r], 0) }, '👁') : null),
				h('td', { class: 'wm-muted' }, formatBytes(r.size)),
				h('td', {}, from),
				h('td', { class: 'wm-muted' }, r.date ? new Date(r.date).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' }) : ''),
				h('td', {}, h('button', { type: 'button', class: 'wm-link-btn wm-files-open', title: _('Ouvrir le message'), onclick: () => openMessage(r.messageId) }, r.subject || _('(sans objet)'))))
		}
		const show = () => {
			clear(body)
			if (!view.rows.length && !view.loading) body.appendChild(h('tr', {}, h('td', { colspan: '6', class: 'wm-muted' }, _('Aucune pièce jointe trouvée'))))
			view.rows.forEach((r) => body.appendChild(row(r)))
			if (view.loading) body.appendChild(h('tr', {}, h('td', { colspan: '6' }, h('span', { class: 'icon-loading-small' }))))
			count.textContent = view.rows.length ? (view.rows.length > 1 ? _('{count} fichiers', { count: view.rows.length }) : _('1 fichier')) : ''
			more.hidden = !view.hasMore || view.loading
			actions()
		}
		const load = async (reset) => {
			const mine = reset ? ++filesSeq : filesSeq
			if (reset) { view.rows = []; view.next = 0; view.checked.clear() }
			view.loading = true
			show()
			try {
				// (a kind seldom found: a few pages read at once)
				let got = 0
				do {
					const r = await api('/accounts/' + state.accountId + '/files', { query: { q: view.q, kind: view.kind, offset: view.next } })
					if (mine !== filesSeq || !state.filesView) return
					view.rows = view.rows.concat(r.files)
					got += r.files.length
					view.next = r.next
					view.hasMore = r.hasMore
				} while (view.hasMore && got < 15)
			} catch (e) {
				if (mine === filesSeq) toast(e.message, true)
			} finally {
				if (mine === filesSeq) { view.loading = false; show() }
			}
		}
		let timer = null
		search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { view.q = search.value.trim(); load(true) }, SEARCH_DELAY) })
		kind.addEventListener('change', () => { view.kind = kind.value; load(true) })
		detailEl.appendChild(h('div', { class: 'wm-files' },
			h('div', { class: 'wm-today-head' },
				h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Retour'), onclick: () => { state.filesView = false; renderNav(); setView('list') } }, '←'),
				h('h2', {}, '📎 ' + _('Pièces jointes')),
				count),
			h('p', { class: 'wm-muted' }, _('Les fichiers reçus dans tous les dossiers (hors éléments envoyés, supprimés et indésirables), les plus récents d\'abord.')),
			h('div', { class: 'wm-files-bar' }, search, kind, saveBtn, zipBtn),
			h('table', { class: 'wm-files-table' },
				h('thead', {}, h('tr', {}, h('th', {}), h('th', {}, _('Fichier')), h('th', {}, _('Taille')), h('th', {}, _('De')), h('th', {}, _('Date')), h('th', {}, _('Message')))),
				body),
			more))
		load(true)
		search.focus()
	}

	/** The message as a PDF in a folder of Files (its attachments beside it, when asked). */
	function saveMessagePdf(m) {
		const files = (m.attachments || []).filter((a) => !a.isInline && !a.isItem)
		const doSave = async (dir) => {
			const withFiles = files.length > 0 && window.confirm(files.length > 1
				? _('Enregistrer aussi ses {count} pièces jointes dans le même dossier ?', { count: files.length })
				: _('Enregistrer aussi sa pièce jointe dans le même dossier ?'))
			try {
				const r = await api('/accounts/' + state.accountId + '/message/pdf', { method: 'POST', body: { itemId: m.id, path: dir, attachments: withFiles } })
				toast(r.attachments.length > 1
					? _('{path} enregistré, avec {count} pièces jointes', { path: r.path, count: r.attachments.length })
					: r.attachments.length ? _('{path} enregistré, avec sa pièce jointe', { path: r.path }) : _('Enregistré dans {path}', { path: r.path }))
			} catch (e) { toast(e.message, true) }
		}
		if (OC.dialogs && typeof OC.dialogs.filepicker === 'function') {
			OC.dialogs.filepicker(_('Choisir le dossier de destination'), (dir) => doSave(dir || '/'), false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		} else {
			doSave('/' + _('Courriers'))
		}
	}

	// ------------------------------------------------------------------
	// « Expéditeurs prioritaires »: a star, their own view, a notification even with the bell off
	// ------------------------------------------------------------------

	let vipSeq = 0
	const isVip = (from) => !!(from && from.email && state.vip.has(String(from.email).toLowerCase()))
	async function loadVip() {
		const account = state.accountId
		try {
			const r = await api('/accounts/' + account + '/vip')
			if (account !== state.accountId) return
			const before = [...state.vip].join('|')
			state.vip = new Set(r.vip)
			if ([...state.vip].join('|') !== before && state.module === 'mail') { renderNav(); if (listEl && !state.loadingList) renderList(false) }
		} catch (e) { /* no star */ }
	}
	/** The two tabs over the inbox, with the unread messages of each (of those loaded). */
	function focusTabs() {
		const unread = { priority: 0, other: 0 }
		state.messages.forEach((m) => { if (!m.isRead) unread[inOther(m) && !state.pinned.has(m.id) ? 'other' : 'priority']++ })
		const tab = (key, label) => h('button', {
			type: 'button',
			role: 'tab',
			class: 'wm-focus-tab' + (state.focusTab === key ? ' active' : ''),
			dataset: { tab: key },
			'aria-selected': state.focusTab === key ? 'true' : 'false',
			onclick: () => {
				if (state.focusTab === key) return
				state.focusTab = key
				state.checked.clear()
				renderList(false, 0)
			},
		}, label, unread[key] ? h('span', { class: 'wm-focus-count' }, String(unread[key])) : null)
		return h('div', { class: 'wm-focus-tabs', role: 'tablist', 'aria-label': _('Boîte de réception triée') },
			tab('priority', _('Prioritaires')), tab('other', _('Autres')))
	}

	/** A sender always in one tab (where: priority, other). */
	async function setFocus(from, where) {
		const email = String(from.email || '').toLowerCase()
		try {
			await api('/accounts/' + state.accountId + '/focus', { method: 'POST', body: { email, where } })
			state.messages.forEach((m) => { if (m.from && String(m.from.email || '').toLowerCase() === email) m.other = where === 'other' })
			toast(where === 'other'
				? _('Les messages de {name} iront dans « Autres »', { name: from.name || from.email })
				: _('Les messages de {name} resteront dans « Prioritaires »', { name: from.name || from.email }))
			if (listEl && !state.loadingList) renderList(false)
			saveListCache()
		} catch (e) { toast(e.message, true) }
	}

	async function toggleVip(from) {
		const vip = !isVip(from)
		try {
			const r = await api('/accounts/' + state.accountId + '/vip', { method: 'POST', body: { email: from.email, vip } })
			state.vip = new Set(r.vip)
			toast(vip
				? _('{name} est un expéditeur prioritaire : ses messages sont mis en avant, et annoncés même si les notifications sont coupées', { name: from.name || from.email })
				: _('{name} n\'est plus un expéditeur prioritaire', { name: from.name || from.email }))
			renderNav()
			if (listEl && !state.loadingList) renderList(false)
			if (state.current && state.current.from && String(state.current.from.email).toLowerCase() === String(from.email).toLowerCase()) renderMessage()
			if (state.vipView) openVip()
		} catch (e) { toast(e.message, true) }
	}
	/** « ⭐ Prioritaires »: the messages of the priority senders in the inbox. */
	async function openVip() {
		const mine = ++vipSeq
		state.vipView = true
		state.today = false
		state.filesView = false
		renderNav()
		setView('detail')
		clear(detailEl)
		const box = h('div', { class: 'wm-files wm-vip-view' },
			h('div', { class: 'wm-today-head' },
				h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Retour'), onclick: () => { state.vipView = false; renderNav(); setView('list') } }, '←'),
				h('h2', {}, '⭐ ' + _('Prioritaires'))),
			h('div', { class: 'wm-loading' }, _('Chargement…')))
		detailEl.appendChild(box)
		let r
		try { r = await api('/accounts/' + state.accountId + '/vip/messages') } catch (e) { box.lastChild.textContent = e.message; return }
		if (mine !== vipSeq || !state.vipView) return
		box.lastChild.remove()
		box.appendChild(h('p', { class: 'wm-muted' }, _('Les messages de vos expéditeurs prioritaires dans la boîte de réception : {names}.', { names: r.vip.join(', ') })))
		if (!r.messages.length) { box.appendChild(h('p', { class: 'wm-muted' }, _('Aucun message de vos expéditeurs prioritaires'))); return }
		box.appendChild(h('ul', { class: 'wm-vip-list' }, r.messages.map((m) => h('li', { class: 'wm-today-item' + (m.isRead ? '' : ' unread') },
			h('button', { type: 'button', class: 'wm-today-open wm-vip-open', onclick: () => openMessage(m.id) },
				h('span', { class: 'wm-today-when' }, m.date ? new Date(m.date).toLocaleDateString(locale(), { day: 'numeric', month: 'short' }) : ''),
				h('span', { class: 'wm-today-subject' }, m.subject || _('(sans objet)')),
				h('span', { class: 'wm-muted' }, personShort(m.from)))))))
	}

	/**
	 * « Sans réponse »: the messages sent some days ago that nobody answered (found in their
	 * conversation), to send a reminder or to let go.
	 */
	let noReplySeq = 0
	let statsSeq = 0
	let statsDays = 30
	/** a time in minutes, as people say it: « 25 min », « 3 h 10 », « 2 j » */
	function spanLabel(min) {
		if (min < 60) return _('{count} min', { count: Math.max(1, min) })
		if (min < 48 * 60) {
			const hh = Math.floor(min / 60)
			const mm = min % 60
			return mm ? _('{hours} h {minutes}', { hours: hh, minutes: String(mm).padStart(2, '0') }) : _('{hours} h', { hours: hh })
		}
		return _('{count} j', { count: Math.round(min / 1440) })
	}

	/** « Statistiques »: what the mailbox received and sent over a period. */
	async function openStats(fresh) {
		const mine = ++statsSeq
		const accountId = state.accountId
		state.vipView = false
		state.today = false
		state.filesView = false
		renderNav()
		setView('detail')
		clear(detailEl)
		let days = statsDays
		const period = h('select', { name: 'statsDays', 'aria-label': _('Période'), onchange: (e) => { statsDays = days = parseInt(e.target.value, 10); load() } })
		const body = h('div', { class: 'wm-stats-body' })
		const box = h('div', { class: 'wm-files wm-stats-view' },
			h('div', { class: 'wm-today-head' },
				h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Retour'), onclick: () => setView('list') }, '←'),
				h('h2', {}, '📊 ' + _('Statistiques'))),
			h('div', { class: 'wm-stats-period' },
				h('label', {}, _('Période'), ' ', period),
				h('button', { type: 'button', class: 'wm-small wm-stats-refresh', title: _('Recompter'), onclick: () => load(true) }, '⟳ ' + _('Recompter'))),
			body)
		detailEl.appendChild(box)
		const tile = (cls, value, label) => h('div', { class: 'wm-stats-tile ' + cls }, h('strong', {}, value), h('span', {}, label))
		const bars = (cls, values, labels, title) => {
			const max = Math.max(1, ...values)
			return h('div', { class: 'wm-stats-bars ' + cls, role: 'img', 'aria-label': title },
				values.map((v, i) => h('div', { class: 'wm-stats-bar', title: labels[i] + ' : ' + v },
					h('span', { class: 'wm-stats-fill', style: 'height:' + Math.round(v / max * 100) + '%' }),
					h('small', {}, labels[i].length <= 3 || i % Math.ceil(values.length / 12) === 0 ? labels[i] : ''))))
		}
		const load = async (again) => {
			clear(body)
			body.appendChild(h('div', { class: 'wm-loading' }, _('Comptage des messages…')))
			let r
			try { r = await api('/accounts/' + accountId + '/stats', { query: { days, fresh: again || fresh ? 1 : undefined } }) } catch (e) { clear(body); body.appendChild(h('p', { class: 'wm-form-error' }, e.message)); return }
			fresh = false
			if (mine !== statsSeq || !box.isConnected) return
			if (!period.options.length) {
				r.choices.forEach((n) => period.appendChild(h('option', { value: String(n), selected: n === r.days }, _('{count} derniers jours', { count: n }))))
			}
			clear(body)
			body.appendChild(h('div', { class: 'wm-stats-tiles' },
				tile('wm-stats-received', String(r.received), _('reçus')),
				tile('wm-stats-sent', String(r.sent), _('envoyés')),
				tile('wm-stats-unread', String(r.unread), _('encore non lus')),
				tile('wm-stats-reply', r.replyMedian === null ? '—' : spanLabel(r.replyMedian),
					r.replied ? _('pour répondre (médiane de {count} réponses)', { count: r.replied }) : _('pour répondre'))))
			const dayLabel = (d) => new Date(d + 'T12:00:00').toLocaleDateString(locale(), r.days > 7 ? { day: 'numeric', month: 'numeric' } : { weekday: 'short' })
			body.appendChild(h('h3', {}, _('Messages reçus par jour')))
			body.appendChild(bars('wm-stats-days', r.perDay.map((d) => d.received), r.perDay.map((d) => dayLabel(d.date)), _('Messages reçus par jour')))
			body.appendChild(h('h3', {}, _('Messages envoyés par jour')))
			body.appendChild(bars('wm-stats-days wm-stats-out', r.perDay.map((d) => d.sent), r.perDay.map((d) => dayLabel(d.date)), _('Messages envoyés par jour')))
			const weekNames = [1, 2, 3, 4, 5, 6, 7].map((n) => new Date(2024, 0, n).toLocaleDateString(locale(), { weekday: 'short' }))
			body.appendChild(h('div', { class: 'wm-stats-pair' },
				h('div', {}, h('h3', {}, _('À quelle heure arrivent-ils ?')),
					bars('wm-stats-hours', r.hours, r.hours.map((v, i) => String(i)), _('À quelle heure arrivent-ils ?'))),
				h('div', {}, h('h3', {}, _('Quel jour ?')),
					bars('wm-stats-weekdays', r.weekdays, weekNames, _('Quel jour ?')))))
			const people = (list, cls, empty, row) => list.length
				? h('ol', { class: 'wm-stats-people ' + cls }, list.map(row))
				: h('p', { class: 'wm-muted' }, empty)
			body.appendChild(h('div', { class: 'wm-stats-pair' },
				h('div', {}, h('h3', {}, _('Qui vous écrit le plus')),
					people(r.topSenders, 'wm-stats-senders', _('Aucun message reçu sur la période.'), (p) => h('li', { dataset: { email: p.email } },
						h('a', { href: '#', onclick: (e) => { e.preventDefault(); senderMessages({ from: { name: p.name, email: p.email }, folderId: (state.folders.find((f) => f.role === 'inbox') || {}).id }) } }, p.name || p.email),
						h('span', { class: 'wm-muted' }, String(p.count))))),
				h('div', {}, h('h3', {}, _('À qui vous écrivez le plus')),
					people(r.topRecipients, 'wm-stats-recipients', _('Aucun message envoyé sur la période.'), (p) => h('li', {},
						h('span', {}, p.name), h('span', { class: 'wm-muted' }, String(p.count)))))))
			body.appendChild(h('p', { class: 'wm-muted' }, r.partial
				? _('Comptés sur les {count} derniers messages de la boîte de réception et des éléments envoyés : la période en compte davantage.', { count: 1500 })
				: _('Messages de la boîte de réception et des éléments envoyés (ceux déjà rangés ailleurs ne sont pas comptés). Le délai de réponse va du dernier message reçu de la conversation à votre réponse.')))
		}
		load()
	}
	function noReplyDays() {
		let v = 3
		try { v = parseInt(localStorage.getItem('webmail.noReplyDays') || '3', 10) } catch (e) { /* default */ }
		return [1, 2, 3, 5, 7, 14].includes(v) ? v : 3
	}
	async function openNoReply() {
		const mine = ++noReplySeq
		const accountId = state.accountId
		state.vipView = false
		state.today = false
		state.filesView = false
		renderNav()
		setView('detail')
		clear(detailEl)
		const days = h('select', { name: 'noReplyDays', 'aria-label': _('Envoyés depuis au moins') })
		const list = h('div', { class: 'wm-noreply-body' }, h('div', { class: 'wm-loading' }, _('Chargement…')))
		const box = h('div', { class: 'wm-files wm-noreply-view' },
			h('div', { class: 'wm-today-head' },
				h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Retour'), onclick: () => setView('list') }, '←'),
				h('h2', {}, '📭 ' + _('Sans réponse'))),
			h('label', { class: 'wm-noreply-days' }, _('Envoyés depuis au moins'), ' ', days),
			list)
		detailEl.appendChild(box)
		const load = async () => {
			clear(list)
			list.appendChild(h('div', { class: 'wm-loading' }, _('Recherche des réponses…')))
			let r
			try { r = await api('/accounts/' + accountId + '/no-reply', { query: { days: noReplyDays() } }) } catch (e) { clear(list); list.appendChild(h('p', { class: 'wm-form-error' }, e.message)); return }
			if (mine !== noReplySeq || !box.isConnected) return
			if (!days.options.length) {
				r.choices.forEach((n) => days.appendChild(h('option', { value: String(n), selected: n === r.days }, n > 1 ? _('{count} jours', { count: n }) : _('{count} jour', { count: n }))))
			}
			clear(list)
			list.appendChild(h('p', { class: 'wm-muted' }, _('Vos messages des 30 derniers jours restés sans réponse, le dernier de chaque conversation. Une réponse rangée dans n\'importe quel dossier compte.')))
			if (!r.messages.length) { list.appendChild(h('p', { class: 'wm-empty' }, _('Tout le monde vous a répondu 🎉'))); return }
			list.appendChild(h('ul', { class: 'wm-noreply-list' }, r.messages.map((m) => {
				const li = h('li', { class: 'wm-today-item wm-noreply-item', dataset: { id: m.id } },
					h('button', { type: 'button', class: 'wm-today-open wm-noreply-open', onclick: () => openMessage(m.id) },
						h('span', { class: 'wm-today-when' }, m.age > 1 ? _('il y a {count} jours', { count: m.age }) : _('il y a {count} jour', { count: m.age })),
						h('span', { class: 'wm-today-subject' }, m.subject || _('(sans objet)')),
						h('span', { class: 'wm-muted' }, _('à {who}', { who: m.displayTo }))),
					h('div', { class: 'wm-noreply-actions' },
						h('button', { type: 'button', class: 'wm-small primary wm-noreply-remind', onclick: () => remind(m) }, '↩ ' + _('Relancer')),
						h('button', { type: 'button', class: 'wm-small wm-noreply-ignore', onclick: async (e) => {
							e.currentTarget.disabled = true
							try {
								await api('/accounts/' + accountId + '/no-reply/ignore', { method: 'POST', body: { itemId: m.id } })
								li.remove()
								toast(_('Retiré de « Sans réponse »'))
							} catch (ex) { e.currentTarget.disabled = false; toast(ex.message, true) }
						} }, _('Ignorer'))))
				return li
			})))
		}
		// « Relancer »: a new message to the same people, its subject and a first line ready
		const remind = async (m) => {
			let full
			try { full = await api('/accounts/' + accountId + '/message', { query: { itemId: m.id } }) } catch (e) { toast(e.message, true); return }
			const list = (people) => (people || []).map((p) => personLabel(p)).join(', ')
			const subject = /^(re|tr|fw|fwd)\s?:/i.test(full.subject || '') ? full.subject : _('RE : ') + (full.subject || '')
			const when = full.date ? new Date(full.date).toLocaleDateString(locale(), { day: 'numeric', month: 'long' }) : ''
			openCompose('new', null, {
				to: list(full.to),
				cc: list(full.cc),
				subject,
				body: _('Bonjour,\n\nJe me permets de revenir vers vous au sujet de mon message du {date}.\n', { date: when }),
			})
		}
		days.addEventListener('change', () => {
			try { localStorage.setItem('webmail.noReplyDays', days.value) } catch (e) { /* not kept */ }
			load()
		})
		load()
	}

	/** Several attachments to Nextcloud Files, in the folder chosen once. */
	function saveAttachments(list) {
		if (!list.length) return
		const doSave = async (dir) => {
			let done = 0
			for (const a of list) {
				try {
					await api('/accounts/' + state.accountId + '/attachment/save', { method: 'POST', body: { attachmentId: a.id, path: dir } })
					done++
				} catch (e) { toast(a.name + ' : ' + e.message, true) }
			}
			if (done) toast(done > 1 ? _('{count} fichiers enregistrés dans {path}', { count: done, path: dir }) : _('Enregistré dans {path}', { path: dir }))
		}
		if (OC.dialogs && typeof OC.dialogs.filepicker === 'function') {
			OC.dialogs.filepicker(_('Choisir le dossier de destination'), (dir) => doSave(dir || '/'), false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		} else {
			doSave('/' + _('Pièces jointes'))
		}
	}

	/** A message of the unified list: its account and inbox, the message open. */
	async function openFromUnified(m) {
		await selectAccount(m.accountId)
		openMessage(m.id)
	}

	function renderUnifiedList(loading) {
		clear(listEl)
		listEl.appendChild(h('div', { class: 'wm-list-header wm-unified-header' },
			h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Menu'), onclick: () => setView('nav') }, '☰'),
			h('h2', { class: 'wm-unified-title' }, _('Toutes les boîtes de réception')),
			h('button', { type: 'button', class: 'wm-icon-btn', title: _('Actualiser'), 'aria-label': _('Actualiser'), onclick: () => loadUnified() }, '⟳')))
		if (loading) {
			listEl.appendChild(h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading' })))
			return
		}
		if (!state.unifiedItems.length) {
			listEl.appendChild(h('div', { class: 'wm-empty' }, _('Aucun message')))
			return
		}
		const period = dayPeriods()
		let last = null
		const ul = h('ul', { class: 'wm-messages wm-unified-list', role: 'list' })
		const closed = collapsedPeriods()
		const counts = countBy(state.unifiedItems, (m) => period(m.date))
		state.unifiedItems.forEach((m) => {
			const p = period(m.date)
			if (p !== last) { last = p; ul.appendChild(periodRow(p, counts.get(p))) }
			ul.appendChild(h('li', {
				hidden: closed.has(p),
				class: 'wm-message' + (m.isRead ? '' : ' unread'),
				tabindex: '0',
				dataset: { id: m.id, account: String(m.accountId) },
				onclick: () => openFromUnified(m),
				onkeydown: (e) => { if (e.key === 'Enter') openFromUnified(m) },
			},
			h('div', { class: 'wm-message-line1' },
				h('span', { class: 'wm-message-from' }, personShort(m.from) || _('(expéditeur inconnu)')),
				h('span', { class: 'wm-message-account', title: m.accountEmail }, m.accountEmail.split('@')[1] || m.accountEmail),
				h('span', { class: 'wm-message-date' }, formatDate(m.date))),
			h('div', { class: 'wm-message-line2' },
				m.importance === 'High' ? h('span', { class: 'wm-important', title: _('Importance haute') }, '❗') : null,
				h('span', { class: 'wm-message-subject' }, m.subject || _('(sans objet)')),
				m.hasAttachments ? h('span', { class: 'wm-attach-icon', title: _('Pièce jointe') }, '📎') : null),
			m.preview ? h('div', { class: 'wm-message-preview' }, m.preview) : null))
		})
		listEl.appendChild(ul)
	}

	// ------------------------------------------------------------------
	// headings of the list (« Aujourd'hui », « Hier »…) folded by a click
	// ------------------------------------------------------------------
	const COLLAPSED_KEY = 'webmail.collapsedPeriods'

	/** The headings folded in this browser (by their text, the same in every folder). */
	function collapsedPeriods() {
		try {
			const v = JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')
			return new Set(Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [])
		} catch (e) { return new Set() }
	}

	function toggleCollapsed(label) {
		const set = collapsedPeriods()
		if (set.has(label)) set.delete(label)
		else set.add(label)
		try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set])) } catch (e) { /* not kept */ }
		renderList(false, listEl.scrollTop)
		const again = [...listEl.querySelectorAll('.wm-period-toggle')].find((b) => b.dataset.label === label)
		if (again) again.focus()
	}

	/** @return {Map<string, number>} how many of the list for each key */
	function countBy(list, key) {
		const out = new Map()
		list.forEach((x) => { const k = key(x); out.set(k, (out.get(k) || 0) + 1) })
		return out
	}

	/** A heading of the list: a click folds or unfolds its messages (their number shown when folded). */
	function periodRow(label, count) {
		const closed = collapsedPeriods().has(label)
		return h('li', { class: 'wm-list-period' + (closed ? ' wm-collapsed' : ''), role: 'presentation' },
			h('button', {
				type: 'button',
				class: 'wm-period-toggle',
				'aria-expanded': closed ? 'false' : 'true',
				title: closed ? _('Afficher ces messages') : _('Masquer ces messages'),
				dataset: { label },
				onclick: (e) => { e.stopPropagation(); toggleCollapsed(label) },
			}, label, closed && count ? h('span', { class: 'wm-period-count' }, ' · ' + (count > 1 ? _('{count} messages', { count }) : _('{count} message', { count }))) : null))
	}

	function renderList(loading, scrollTop) {
		if (state.unified) { renderUnifiedList(loading); return }
		const keepScroll = scrollTop !== undefined ? scrollTop : listEl.scrollTop
		// a refresh must not disturb someone typing a search
		const typing = document.activeElement && document.activeElement.classList.contains('wm-search') && listEl.contains(document.activeElement)
			? document.activeElement : null
		if (listObserver) { listObserver.disconnect(); listObserver = null }
		clear(listEl)
		const f = currentFolder()
		// the recent searches, offered by the browser under the field
		const recentList = h('datalist', { id: 'wm-recent-searches' }, recentSearches().map((q) => h('option', { value: q })))
		const searchInput = h('input', {
			type: 'search',
			class: 'wm-search',
			list: 'wm-recent-searches',
			placeholder: state.filters.all ? _('Rechercher dans tous les dossiers') : _('Rechercher dans {folder}', { folder: f ? f.name : _('le dossier') }),
			value: typing ? typing.value : state.query,
			'aria-label': _('Rechercher'),
		})
		// results while typing: after a short pause, from 2 characters (or the whole folder again when emptied)
		searchInput.addEventListener('input', (e) => {
			clearTimeout(searchTimer)
			if (e.isComposing) return
			searchTimer = setTimeout(() => {
				const v = searchInput.value.trim()
				if (v === state.query || (v.length > 0 && v.length < SEARCH_MIN)) return
				state.query = v
				loadMessages(true)
			}, SEARCH_DELAY)
		})
		const form = h('form', {
			class: 'wm-list-header',
			onsubmit: (e) => { e.preventDefault(); clearTimeout(searchTimer); state.query = searchInput.value.trim(); rememberSearch(state.query); loadMessages(true) },
		},
		h('button', { type: 'button', class: 'wm-back wm-mobile-only', 'aria-label': _('Dossiers'), onclick: () => setView('nav') }, '☰'),
		searchInput,
		recentList,
		h('button', {
			type: 'button',
			class: 'wm-icon-btn wm-filter-toggle' + (state.showFilters || filtersOn() ? ' active' : ''),
			title: _('Filtres'),
			'aria-label': _('Filtres'),
			'aria-expanded': state.showFilters ? 'true' : 'false',
			onclick: () => { state.showFilters = !state.showFilters; renderList(state.loadingList && !state.messages.length) },
		}, '⏷' + (filtersOn() ? ' ' + filtersOn() : '')),
		state.grouped ? null : h('select', {
			class: 'wm-sort' + (state.sort !== 'date-desc' ? ' active' : ''),
			title: _('Trier par'),
			'aria-label': _('Trier par'),
			onchange: (e) => {
				state.sort = e.target.value
				try { localStorage.setItem('webmail.sort', state.sort) } catch (ex) { /* not kept */ }
				state.checked.clear()
				loadMessages(true)
			},
		}, SORTS.map(([v, label]) => h('option', { value: v, selected: v === state.sort }, label()))),
		h('button', {
			type: 'button',
			class: 'wm-icon-btn wm-group-toggle' + (state.grouped ? ' active' : ''),
			title: state.grouped ? _('Afficher chaque message') : _('Regrouper par conversation'),
			'aria-label': _('Regrouper par conversation'),
			'aria-pressed': state.grouped ? 'true' : 'false',
			onclick: () => {
				state.grouped = !state.grouped
				try { localStorage.setItem('webmail.grouped', state.grouped ? '1' : '0') } catch (e) { /* ignore */ }
				state.checked.clear()
				loadMessages(true)
			},
		}, '🗨'),
		h('button', { type: 'button', class: 'wm-icon-btn', title: _('Actualiser'), 'aria-label': _('Actualiser'), onclick: () => { loadFolders(); loadMessages(true) } }, '⟳'),
		)
		listEl.appendChild(form)
		if (state.showFilters || filtersOn()) listEl.appendChild(filterBar(searchInput))
		bulkBarEl = h('div', { class: 'wm-bulk-slot' })
		listEl.appendChild(bulkBarEl)
		renderBulkBar()
		if (typing) {
			const caret = typing.selectionStart
			searchInput.focus()
			try { searchInput.setSelectionRange(caret, caret) } catch (e) { /* ignore */ }
		}

		if (isSearching()) {
			const folder = f ? f.name : _('le dossier')
			const all = state.filters.all
			const what = /^category:"[^"]*"$/.test(state.query)
				? (all ? _('Catégorie « {name} » dans tous les dossiers', { name: state.query.slice(10, -1) }) : _('Catégorie « {name} » dans {folder}', { name: state.query.slice(10, -1), folder }))
				: state.query
					? (all ? _('Résultats pour « {query} » dans tous les dossiers', { query: state.query }) : _('Résultats pour « {query} » dans {folder}', { query: state.query, folder }))
					: (all ? _('Messages filtrés dans tous les dossiers') : _('Messages filtrés dans {folder}', { folder }))
			listEl.appendChild(h('div', { class: 'wm-search-info' },
				what + (state.loadingList ? '' : ' (' + state.total + ') '),
				h('a', { href: '#', onclick: (e) => { e.preventDefault(); resetSearch(); renderNav(); loadMessages(true) } }, _('effacer')),
				state.unified || state.savedSearches.some((s) => sameSearch(s, currentSearch())) ? null : h('button', {
					type: 'button',
					class: 'wm-save-search',
					title: _('Retrouver cette recherche dans le volet de gauche'),
					onclick: () => saveSearch(),
				}, '☆ ' + _('Enregistrer'))))
		}

		if (loading) {
			listEl.appendChild(h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading' })))
			return
		}
		if (state.messages.length === 0) {
			listEl.appendChild(h('div', { class: 'wm-empty' }, isSearching() ? _('Aucun résultat') : _('Aucun message')))
			return
		}

		const showRecipients = folderRole() === 'sentitems' || folderRole() === 'drafts'
		// conversations: one row each, opened on their newest message (no ticks nor drag and drop)
		const conv = grouped()
		const ul = h('ul', { class: 'wm-messages' + (conv ? ' wm-conversations' : ''), role: 'list' })
		// « Aujourd'hui », « Hier », « Cette semaine »…: a heading where the period changes
		// (only in date order; sorted otherwise, the size where the date usually is)
		const byDate = conv || sortField()[0] === 'date'
		const bySize = !conv && sortField()[0] === 'size'
		const period = dayPeriods()
		let lastPeriod = null
		// the pinned messages of this folder first (not in a search, nor by conversation)
		const pinnedHere = conv || isSearching() ? [] : [...state.pinned.values()]
			.filter((p) => p.folderId === state.folderId)
			.map((p) => state.messages.find((x) => x.id === p.id) || p)
		const pinnedIds = new Set(pinnedHere.map((p) => p.id))
		let rows = pinnedHere.concat(state.messages.filter((m) => !pinnedIds.has(m.id)))
		// « Prioritaires / Autres »: the tab's messages only (the pinned ones are in « Prioritaires »)
		const focus = focusOn()
		if (focus) {
			listEl.appendChild(focusTabs())
			rows = rows.filter((m) => (state.focusTab === 'other') === (inOther(m) && !pinnedIds.has(m.id)))
			if (!rows.length && !state.hasMore && !state.loadingList) {
				listEl.appendChild(h('p', { class: 'wm-empty wm-focus-empty' }, state.focusTab === 'other'
					? _('Aucune lettre d\'information ni notification automatique.')
					: _('Rien de prioritaire : les autres messages sont dans « Autres ».')))
			}
		}
		// the heading of each row (null: none), then how many under each: shown on a folded heading
		const headings = []
		rows.forEach((m) => {
			const prev = headings.length ? headings[headings.length - 1] : null
			headings.push(pinnedIds.has(m.id) ? '📌 ' + _('Épinglés') : (byDate ? period(m.date) : (pinnedHere.length && (prev === '📌 ' + _('Épinglés') || prev === _('Autres messages')) ? _('Autres messages') : null)))
		})
		const counts = countBy(headings.filter(Boolean), (x) => x)
		const closed = collapsedPeriods()
		rows.forEach((m, i) => {
			const pin = pinnedIds.has(m.id)
			const p = headings[i]
			if (p && p !== lastPeriod) {
				lastPeriod = p
				ul.appendChild(periodRow(p, counts.get(p)))
			}
			const who = showRecipients ? _('À : {names}', { names: m.displayTo || '' }) : (personShort(m.from) || _('(expéditeur inconnu)'))
			const li = h('li', {
				hidden: !!(p && closed.has(p)),
				class: 'wm-message' + (m.isRead ? '' : ' unread') + (m.id === state.selectedId ? ' selected' : '') + (state.checked.has(m.id) ? ' checked' : '') + (pin ? ' wm-pinned' : ''),
				tabindex: '0',
				draggable: conv ? 'false' : 'true',
				dataset: { id: m.id },
				// right-click (or the menu key): the usual actions on it, or on the messages ticked
				oncontextmenu: conv ? null : (e) => { e.preventDefault(); messageContextMenu(e, m, e.currentTarget) },
				onclick: (e) => {
					// (the end of a swipe is not a click)
					if (e.currentTarget.dataset.swiped) return
					// Ctrl/Cmd+click: tick; Shift+click: tick a range; click: open
					if (!conv && (e.ctrlKey || e.metaKey)) toggleChecked(m.id)
					else if (!conv && e.shiftKey) checkRange(m.id)
					else openMessage(m.id)
				},
				ondragstart: (e) => {
					const ids = state.checked.has(m.id) ? [...state.checked] : [m.id]
					e.dataTransfer.setData('application/x-webmail-ids', JSON.stringify(ids))
					e.dataTransfer.effectAllowed = 'move'
					// the image shown under the pointer, kept until the drag ends
					dragGhost = h('div', { class: 'wm-drag-ghost' }, ids.length > 1 ? _('{count} messages', { count: ids.length }) : (m.subject || _('(sans objet)')))
					document.body.appendChild(dragGhost)
					e.dataTransfer.setDragImage(dragGhost, 10, 10)
					root.classList.add('wm-dragging')
				},
				ondragend: () => {
					root.classList.remove('wm-dragging')
					if (dragGhost) { dragGhost.remove(); dragGhost = null }
				},
				onkeydown: (e) => { if (e.key === 'Enter') openMessage(m.id) },
				// hovering a message for a moment loads it in advance
				onmouseenter: () => { clearTimeout(hoverTimer); hoverTimer = setTimeout(() => prefetchMessage(m.id), 150) },
				onmouseleave: () => clearTimeout(hoverTimer),
			},
			conv ? null : h('input', {
				type: 'checkbox',
				class: 'wm-check',
				checked: state.checked.has(m.id),
				'aria-label': _('Sélectionner « {subject} »', { subject: m.subject || _('(sans objet)') }),
				onclick: (e) => { e.stopPropagation(); if (e.shiftKey) { e.preventDefault(); checkRange(m.id) } else toggleChecked(m.id) },
			}),
			h('div', { class: 'wm-message-line1' },
				h('span', { class: 'wm-message-from' }, isVip(m.from) && !showRecipients ? h('span', { class: 'wm-vip-star', title: _('Expéditeur prioritaire') }, '⭐ ') : null, who),
				conv && m.count > 1 ? h('span', { class: 'wm-thread-count', title: !m.unreadCount ? _('{count} messages', { count: m.count }) : m.unreadCount > 1 ? _('{count} messages, dont {unread} non lus', { count: m.count, unread: m.unreadCount }) : _('{count} messages, dont {unread} non lu', { count: m.count, unread: m.unreadCount }) }, String(m.count)) : null,
				m.folderId && state.filters.all ? h('span', { class: 'wm-message-folder' }, folderName(m.folderId)) : null,
				h('span', { class: 'wm-message-date' }, bySize && m.size ? formatSize(m.size) : formatDate(m.date))),
			h('div', { class: 'wm-message-line2' },
				m.importance === 'High' ? h('span', { class: 'wm-important', title: _('Importance haute') }, '❗') : null,
				h('span', { class: 'wm-message-subject' }, m.subject || _('(sans objet)')),
				categoryPills(m.categories),
				m.hasAttachments ? h('span', { class: 'wm-attach-icon', title: _('Pièce jointe') }, '📎') : null,
				state.snoozes.has(m.id) ? h('span', { class: 'wm-snooze-due', title: _('Revient dans la boîte de réception') }, '⏰ ' + snoozeLabel(state.snoozes.get(m.id))) : null,
				flagDueBadge(m),
				h('button', {
					class: 'wm-flag' + (m.flagged ? ' on' : ''),
					title: m.flagged ? _('Retirer le suivi') : _('Assurer un suivi'),
					'aria-label': _('Suivi'),
					onclick: (e) => { e.stopPropagation(); toggleFlag(m) },
				}, '⚑')),
			m.preview ? h('div', { class: 'wm-message-preview' }, m.preview) : null,
			)
			if (!conv) swipeable(li, m)
			ul.appendChild(li)
		})
		listEl.appendChild(ul)

		if (state.hasMore) {
			// the next page loads by itself when the end of the list comes into view
			const more = h('div', { class: 'wm-center wm-list-more' },
				h('button', { onclick: () => loadMessages(false) }, _('Charger plus ({loaded} / {total})', { loaded: state.messages.length, total: state.total })))
			listEl.appendChild(more)
			if ('IntersectionObserver' in window) {
				listObserver = new IntersectionObserver((entries) => {
					if (entries.some((e) => e.isIntersecting)) loadMessages(false)
				}, { root: listEl, rootMargin: '400px' })
				listObserver.observe(more)
			}
		}
		listEl.scrollTop = keepScroll
	}

	// ------------------------------------------------------------------
	// several messages at once: ticks, grouped actions, drag and drop
	// ------------------------------------------------------------------

	let bulkBarEl = null
	let dragGhost = null
	let checkAnchor = null

	function toggleChecked(id) {
		if (state.checked.has(id)) state.checked.delete(id); else state.checked.add(id)
		checkAnchor = id
		refreshChecks()
	}

	/** Shift+click: everything between the last ticked message and this one. */
	function checkRange(id) {
		const ids = state.messages.map((m) => m.id)
		const a = ids.indexOf(checkAnchor !== null ? checkAnchor : (state.selectedId || id))
		const b = ids.indexOf(id)
		if (a < 0 || b < 0) { toggleChecked(id); return }
		ids.slice(Math.min(a, b), Math.max(a, b) + 1).forEach((x) => state.checked.add(x))
		checkAnchor = id
		refreshChecks()
	}

	function clearChecked() {
		state.checked.clear()
		checkAnchor = null
		refreshChecks()
	}

	/** Ticks and the action bar, without redrawing the list. */
	function refreshChecks() {
		listEl.querySelectorAll('.wm-message').forEach((li) => {
			const on = state.checked.has(li.dataset.id)
			li.classList.toggle('checked', on)
			const box = li.querySelector('.wm-check')
			if (box) box.checked = on
		})
		listEl.classList.toggle('wm-has-checked', state.checked.size > 0)
		renderBulkBar()
	}

	function renderBulkBar() {
		if (!bulkBarEl) return
		clear(bulkBarEl)
		// ticks of messages no longer listed are dropped
		const listed = new Set(state.messages.map((m) => m.id))
		;[...state.checked].forEach((id) => { if (!listed.has(id)) state.checked.delete(id) })
		listEl.classList.toggle('wm-has-checked', state.checked.size > 0)
		if (!state.checked.size) return
		const ids = () => [...state.checked]
		const role = folderRole()
		const move = h('select', {
			class: 'wm-move',
			name: 'bulkMove',
			'aria-label': _('Déplacer les messages sélectionnés vers'),
			onchange: (e) => { if (e.target.value) moveMessages(ids(), e.target.value) },
		}, h('option', { value: '' }, _('Déplacer vers…')),
		moveTargets().map((f) => h('option', { value: f.id }, f.name)))
		const allTicked = state.checked.size === state.messages.length
		bulkBarEl.appendChild(h('div', { class: 'wm-bulk', role: 'toolbar', 'aria-label': _('Messages sélectionnés') },
			h('strong', {}, state.checked.size > 1 ? _('{count} sélectionnés', { count: state.checked.size }) : _('{count} sélectionné', { count: state.checked.size })),
			h('button', {
				type: 'button',
				class: 'wm-small',
				onclick: () => {
					if (allTicked) state.checked.clear(); else state.messages.forEach((m) => state.checked.add(m.id))
					refreshChecks()
				},
			}, allTicked ? _('Tout désélectionner') : _('Tout sélectionner')),
			h('button', { type: 'button', class: 'wm-small', onclick: () => setReadMany(ids(), true) }, _('Lu')),
			h('button', { type: 'button', class: 'wm-small', onclick: () => setReadMany(ids(), false) }, _('Non lu')),
			h('button', { type: 'button', class: 'wm-small', onclick: () => setFlagMany(ids()) }, '⚑ ' + _('Suivi')),
			move,
			h('button', {
				type: 'button',
				class: 'wm-small wm-forward-attach',
				title: _('Transférer les messages sélectionnés en pièces jointes (.eml)'),
				onclick: () => forwardAsAttachment(state.messages.filter((x) => state.checked.has(x.id))),
			}, '↪ ' + _('Transférer')),
			canArchive(role) ? h('button', { type: 'button', class: 'wm-small wm-archive-btn', onclick: () => archiveMessages(ids()) }, '🗄 ' + _('Archiver')) : null,
			h('button', { type: 'button', class: 'wm-small wm-danger wm-delete-action', onclick: () => deleteMessages(ids(), role === 'deleteditems') },
				role === 'deleteditems' ? _('Supprimer définitivement') : _('Supprimer')),
			junkButton(null, role, ids),
			h('button', {
				type: 'button',
				class: 'wm-small wm-cat-btn',
				onclick: (e) => categoryMenu(e.currentTarget, () => state.messages.filter((x) => state.checked.has(x.id))),
			}, '🏷 ' + _('Catégoriser')),
			h('button', { type: 'button', class: 'wm-small wm-icon-btn', 'aria-label': _('Annuler la sélection'), title: _('Annuler la sélection (Échap)'), onclick: clearChecked }, '✕')))
	}

	// ------------------------------------------------------------------
	// Outlook categories: names and colours of the mailbox, those of messages
	// ------------------------------------------------------------------

	const categories = { accountId: null, list: [], colors: [], colorNames: [] }

	async function loadCategories(accountId) {
		try {
			const r = await api('/accounts/' + accountId + '/categories')
			if (accountId !== state.accountId) return
			Object.assign(categories, { accountId, list: r.categories, colors: r.colors, colorNames: r.colorNames })
			// the pills already shown get their colours
			listEl.querySelectorAll('.wm-cat').forEach((el) => paintCategory(el, el.dataset.name))
			detailEl.querySelectorAll('.wm-cat').forEach((el) => paintCategory(el, el.dataset.name))
		} catch (e) { /* no colours: grey pills */ }
	}

	function categoryColor(name) {
		const c = categories.list.find((x) => x.name.toLowerCase() === String(name).toLowerCase())
		return c ? c.color : null
	}

	function paintCategory(el, name) {
		const color = categoryColor(name)
		el.style.setProperty('--cat', color || 'var(--color-background-darker)')
		el.classList.toggle('dark', !!color && isDark(color))
	}

	function isDark(hex) {
		const n = parseInt(hex.slice(1), 16)
		return ((n >> 16) * 299 + ((n >> 8) & 255) * 587 + (n & 255) * 114) / 1000 < 140
	}

	/** Coloured pills; in the message header, a click shows every message of that category. */
	function categoryPills(names, clickable) {
		if (!names || !names.length) return null
		return h('span', { class: 'wm-cats' }, names.map((n) => {
			const pill = h(clickable ? 'button' : 'span', {
				class: 'wm-cat',
				title: clickable ? _('Tous les messages de la catégorie « {name} »', { name: n }) : _('Catégorie {name}', { name: n }),
				dataset: { name: n },
				onclick: clickable ? () => searchCategory(n) : null,
			}, n)
			if (clickable) pill.type = 'button'
			paintCategory(pill, n)
			return pill
		}))
	}

	function searchCategory(name) {
		state.query = 'category:"' + name.replace(/"/g, '') + '"'
		state.filters.all = true
		setView('list')
		loadMessages(true)
	}

	/** The categories of these messages become: each one had them, with or without `name`. */
	async function assignCategory(messages, name, on) {
		const groups = new Map()
		messages.forEach((m) => {
			const cur = (m.categories || []).filter((c) => c.toLowerCase() !== name.toLowerCase())
			const next = on ? cur.concat(name) : cur
			const key = JSON.stringify(next)
			if (!groups.has(key)) groups.set(key, { next, items: [] })
			groups.get(key).items.push(m)
		})
		const before = messages.map((m) => [m, m.categories || []])
		const apply = (m, cats) => {
			m.categories = cats
			updateListItem(m.id, { categories: cats })
			if (state.current && state.current.id === m.id) {
				state.current.categories = cats
				const box = detailEl.querySelector('.wm-header-cats')
				if (box) { clear(box); const p = categoryPills(cats, true); if (p) box.appendChild(p) }
			}
		}
		groups.forEach((g) => g.items.forEach((m) => apply(m, g.next)))
		try {
			for (const g of groups.values()) {
				await api('/accounts/' + state.accountId + '/categories/assign', { method: 'POST', body: { itemIds: g.items.map((m) => m.id), categories: g.next } })
			}
		} catch (e) {
			before.forEach(([m, cats]) => apply(m, cats))
			toast(e.message, true)
		}
	}

	/** The menu of the 🏷 button: tick the categories, or make a new one. */
	function categoryMenu(anchor, getMessages) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const menu = h('div', { class: 'wm-cat-menu', role: 'dialog', 'aria-label': _('Catégories') })
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true) }
		const outside = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close() }
		const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', esc, true)
		function fill() {
			clear(menu)
			const messages = getMessages()
			if (!messages.length) { close(); return }
			const known = categories.list.map((c) => c.name)
			messages.forEach((m) => (m.categories || []).forEach((c) => { if (!known.some((k) => k.toLowerCase() === c.toLowerCase())) known.push(c) }))
			const list = h('div', { class: 'wm-cat-list' })
			known.forEach((name) => {
				const has = messages.filter((m) => (m.categories || []).some((c) => c.toLowerCase() === name.toLowerCase())).length
				const box = h('input', { type: 'checkbox', checked: has === messages.length, onchange: () => assignCategory(messages, name, box.checked) })
				box.indeterminate = has > 0 && has < messages.length
				const dot = h('span', { class: 'wm-cat-dot' })
				paintCategory(dot, name)
				list.appendChild(h('label', { class: 'wm-cat-choice' }, box, dot, ' ' + name))
			})
			if (!known.length) list.appendChild(h('p', { class: 'wm-muted' }, _('Aucune catégorie pour l\'instant')))
			const name = h('input', { type: 'text', name: 'newCategory', placeholder: _('Nouvelle catégorie'), maxlength: '255' })
			const color = h('select', { name: 'newCategoryColor', 'aria-label': _('Couleur') },
				categories.colorNames.map((l, i) => h('option', { value: String(i), selected: i === 7 }, l)))
			const err = h('div', { class: 'wm-form-error' })
			menu.append(h('div', { class: 'wm-cat-title' }, _('Catégories')), list,
				h('form', {
					class: 'wm-cat-new',
					onsubmit: async (e) => {
						e.preventDefault()
						const n = name.value.trim()
						if (!n) return
						err.textContent = ''
						try {
							const r = await api('/accounts/' + state.accountId + '/categories', { method: 'POST', body: { name: n, color: parseInt(color.value, 10) } })
							categories.list = r.categories
							await assignCategory(getMessages(), n, true)
							fill()
						} catch (ex) { err.textContent = ex.message }
					},
				}, name, color, h('button', { type: 'submit', class: 'primary' }, _('Créer')), err))
		}
		fill()
		document.body.appendChild(menu)
		const r = anchor.getBoundingClientRect()
		menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px'
		menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		const first = menu.querySelector('input')
		if (first) first.focus()
	}

	/** Read / unread for several messages, at once on screen. */
	/**
	 * On a touch screen, a message swiped in the list: to the left, to « Éléments supprimés »
	 * (with « Annuler »); to the right, read / unread. Past a third of the width, the action is
	 * armed (stronger colour); let go before, nothing happens. A vertical move scrolls as usual.
	 */
	function swipeable(li, m) {
		let x0 = null
		let y0 = 0
		let dx = 0
		let decided = false
		let swiping = false
		const armed = () => Math.abs(dx) > li.offsetWidth * 0.35
		// the message as it is now (a refresh of the list may have replaced the one this row was drawn from)
		const current = () => state.messages.find((x) => x.id === m.id) || m
		const reset = () => {
			li.style.transform = ''
			li.classList.remove('wm-swiping', 'wm-swipe-left', 'wm-swipe-right', 'wm-swipe-armed')
			delete li.dataset.swipe
		}
		li.addEventListener('touchstart', (e) => {
			if (e.touches.length !== 1) { x0 = null; return }
			x0 = e.touches[0].clientX
			y0 = e.touches[0].clientY
			dx = 0
			decided = false
			swiping = false
		}, { passive: true })
		li.addEventListener('touchmove', (e) => {
			if (x0 === null) return
			const mx = e.touches[0].clientX - x0
			const my = e.touches[0].clientY - y0
			if (!decided) {
				if (Math.abs(mx) < 10 && Math.abs(my) < 10) return
				decided = true
				swiping = Math.abs(mx) > Math.abs(my) * 1.5
			}
			if (!swiping) return
			e.preventDefault()
			dx = mx
			li.classList.add('wm-swiping')
			li.style.transform = 'translateX(' + dx + 'px)'
			li.classList.toggle('wm-swipe-left', dx < 0)
			li.classList.toggle('wm-swipe-right', dx > 0)
			li.classList.toggle('wm-swipe-armed', armed())
			li.dataset.swipe = dx < 0 ? '🗑 ' + _('Supprimer') : (current().isRead ? '● ' + _('Non lu') : '✓ ' + _('Lu'))
		}, { passive: false })
		const end = () => {
			if (x0 === null) return
			x0 = null
			if (!swiping) return
			const go = armed()
			reset()
			li.dataset.swiped = '1'
			setTimeout(() => { delete li.dataset.swiped }, 400)
			if (!go) return
			if (dx < 0) deleteMessages([m.id], folderRole() === 'deleteditems')
			else setReadMany([m.id], !current().isRead)
		}
		li.addEventListener('touchend', end)
		li.addEventListener('touchcancel', () => { x0 = null; reset() })
	}

	async function setReadMany(ids, value) {
		const changed = state.messages.filter((m) => ids.includes(m.id) && m.isRead !== value)
		changed.forEach((m) => updateListItem(m.id, { isRead: value }))
		const f = currentFolder()
		if (f) { f.unread = Math.max(0, f.unread + (value ? -changed.length : changed.length)); renderNav() }
		clearChecked()
		try {
			await api('/accounts/' + state.accountId + '/flags', { method: 'POST', body: { itemIds: ids, flag: 'read', value } })
			toast(ids.length > 1
				? (value ? _('{count} messages marqués comme lus', { count: ids.length }) : _('{count} messages marqués comme non lus', { count: ids.length }))
				: (value ? _('{count} message marqué comme lu', { count: ids.length }) : _('{count} message marqué comme non lu', { count: ids.length })))
		} catch (e) {
			changed.forEach((m) => updateListItem(m.id, { isRead: !value }))
			toast(e.message, true)
		}
		loadFolders()
	}

	/** Follow-up flag: on for all, or off if all already have it. */
	async function setFlagMany(ids) {
		const items = state.messages.filter((m) => ids.includes(m.id))
		const value = !items.every((m) => m.flagged)
		const before = items.map((m) => [m.id, { flagged: !!m.flagged, flagDue: m.flagDue || null }])
		items.forEach((m) => updateListItem(m.id, value ? { flagged: true } : { flagged: false, flagDue: null }))
		clearChecked()
		try {
			await api('/accounts/' + state.accountId + '/flags', { method: 'POST', body: { itemIds: ids, flag: 'flagged', value } })
		} catch (e) {
			before.forEach(([id, v]) => updateListItem(id, v))
			toast(e.message, true)
		}
	}

	/**
	 * .eml files (Outlook, Thunderbird, another mailbox…) put into a folder.
	 * @param {Array<File>} files from the computer
	 */
	async function importEml(folder, files) {
		const emls = Array.from(files || []).filter((f) => /\.eml$/i.test(f.name) || f.type === 'message/rfc822')
		if (!emls.length) { toast(_('Choisissez des messages enregistrés en .eml'), true); return }
		const fd = new FormData()
		fd.append('folderId', folder.id)
		emls.forEach((f) => fd.append('files[]', f, f.name))
		toast(_('Import dans « {folder} »…', { folder: folder.name }))
		try {
			const r = await api('/accounts/' + state.accountId + '/import', { method: 'POST', body: fd })
			const parts = []
			if (r.imported) parts.push(r.imported > 1 ? _('{count} messages importés dans « {folder} »', { count: r.imported, folder: folder.name }) : _('{count} message importé dans « {folder} »', { count: r.imported, folder: folder.name }))
			r.failed.forEach((f) => parts.push(_('{name} : {error}', { name: f.name, error: f.error })))
			toast(parts.join(_(' ; ')), r.failed.length > 0 && !r.imported)
			listCache.delete(state.accountId + '|' + folder.id)
			if (folder.id === state.folderId) loadMessages(true)
			loadFolders()
		} catch (e) { toast(e.message, true) }
	}

	/** Every message of a folder read, at once on screen, in one request to Exchange. */
	async function markFolderRead(folder) {
		const before = folder.unread
		folder.unread = 0
		if (folder.id === state.folderId) state.messages.forEach((m) => { if (!m.isRead) updateListItem(m.id, { isRead: true }) })
		listCache.delete(state.accountId + '|' + folder.id)
		renderNav()
		try {
			await api('/accounts/' + state.accountId + '/folders/read', { method: 'POST', body: { folderId: folder.id } })
			toast(_('Tous les messages de « {folder} » sont lus', { folder: folder.name }))
			saveListCache()
		} catch (e) {
			folder.unread = before
			toast(e.message, true)
			if (folder.id === state.folderId) loadMessages(true)
			renderNav()
		}
	}

	function pickEml(folder) {
		const input = h('input', { type: 'file', multiple: true, accept: '.eml,message/rfc822', hidden: true, class: 'wm-eml-input' })
		input.addEventListener('change', () => { const list = Array.from(input.files); input.remove(); importEml(folder, list) })
		document.body.appendChild(input)
		input.click()
	}

	/** Folders accept messages dropped on them, and .eml files from the computer. */
	function folderDropTarget(el, folder) {
		const hasFiles = (e) => e.dataTransfer.types.includes('Files')
		el.addEventListener('dragover', (e) => {
			if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; el.classList.add('wm-drop-target'); return }
			if (folder.id === state.folderId || !e.dataTransfer.types.includes('application/x-webmail-ids')) return
			e.preventDefault()
			e.dataTransfer.dropEffect = 'move'
			el.classList.add('wm-drop-target')
		})
		el.addEventListener('dragleave', () => el.classList.remove('wm-drop-target'))
		el.addEventListener('drop', (e) => {
			el.classList.remove('wm-drop-target')
			root.classList.remove('wm-dragging')
			if (e.dataTransfer.files && e.dataTransfer.files.length) { e.preventDefault(); importEml(folder, e.dataTransfer.files); return }
			let ids = []
			try { ids = JSON.parse(e.dataTransfer.getData('application/x-webmail-ids')) } catch (err) { return }
			if (!Array.isArray(ids) || !ids.length || folder.id === state.folderId) return
			e.preventDefault()
			ids.forEach((id) => state.checked.delete(id))
			moveMessages(ids, folder.id, folder.name)
		})
	}

	// ------------------------------------------------------------------
	// managing folders: create, rename, move, delete
	// ------------------------------------------------------------------

	const FIXED_ROLES = ['inbox', 'drafts', 'sentitems', 'deleteditems', 'junkemail', 'outbox']

	/** « Favoris »: folders pinned at the top of the pane, in the order chosen (kept per account in this browser). */
	const favKey = () => 'webmail.favorites.' + state.accountId
	function favorites() {
		try {
			const v = JSON.parse(localStorage.getItem(favKey()) || '[]')
			return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []
		} catch (e) { return [] }
	}
	function setFavorite(f, on) {
		const list = favorites().filter((id) => id !== f.id)
		if (on) list.push(f.id)
		try { localStorage.setItem(favKey(), JSON.stringify(list)) } catch (e) { /* not kept */ }
		toast(on ? _('« {name} » ajouté aux favoris', { name: f.name }) : _('« {name} » retiré des favoris', { name: f.name }))
		renderNav()
	}

	/**
	 * « Éléments supprimés » emptied for good, or « Courrier indésirable » put in
	 * « Éléments supprimés », after a confirmation.
	 * @return {Promise<boolean>} emptied
	 */
	async function emptyFolder(f) {
		const deleted = f.role === 'deleteditems'
		const folders = deleted ? subFolders(f).length : 0
		if (!window.confirm(deleted
			? (folders
				? _('Supprimer définitivement les {count} éléments supprimés et les {folders} dossiers qu\'ils contiennent ? Ils ne pourront pas être récupérés ici.', { count: f.total, folders })
				: _('Supprimer définitivement les {count} éléments supprimés ? Ils ne pourront pas être récupérés ici.', { count: f.total }))
			: _('Mettre les {count} messages indésirables dans les éléments supprimés ?', { count: f.total }))) return false
		try {
			await api('/accounts/' + state.accountId + '/folders/empty', { method: 'POST', body: { role: f.role } })
			toast(deleted ? _('Éléments supprimés vidés') : _('Courrier indésirable vidé'))
			listCache.delete(state.accountId + '|' + f.id)
			if (f.id === state.folderId) loadMessages(true)
			await loadFolders()
			return true
		} catch (err) {
			toast(err.message, true)
			return false
		}
	}

	/** @param {Element|{x: number, y: number}} anchor the « ⋯ » button, or where the folder was right-clicked */
	function openFolderMenu(anchor, f) {
		document.querySelectorAll('.wm-folder-menu').forEach((m) => m.remove())
		const fixed = FIXED_ROLES.includes(f.role)
		const item = (label, action, danger) => h('button', {
			type: 'button',
			role: 'menuitem',
			class: 'wm-folder-menu-item' + (danger ? ' wm-danger wm-delete-action' : ''),
			onclick: () => { close(); action() },
		}, label)
		const menu = h('div', { class: 'wm-folder-menu', role: 'menu', 'aria-label': _('Dossier {name}', { name: f.name }) },
			favorites().includes(f.id)
				? item('☆ ' + _('Retirer des favoris'), () => setFavorite(f, false))
				: item('★ ' + _('Ajouter aux favoris'), () => setFavorite(f, true)),
			item('＋ ' + _('Nouveau sous-dossier'), () => createFolder(f)),
			f.unread ? item('✓ ' + _('Tout marquer comme lu'), () => markFolderRead(f)) : null,
			f.role === 'deleteditems' && (f.total > 0 || subFolders(f).length > 0) ? item(_('Vider les éléments supprimés'), () => emptyFolder(f), true) : null,
			f.role === 'junkemail' && f.total > 0 ? item(_('Vider le courrier indésirable'), () => emptyFolder(f), true) : null,
			item('📥 ' + _('Importer des messages (.eml)…'), () => pickEml(f)),
			f.total > 0 ? item('📦 ' + _('Exporter (.zip)…'), () => exportFolder(f)) : null,
			['drafts', 'outbox'].includes(f.role) ? null : item('🧹 ' + _('Nettoyage automatique…'), () => cleanupFolder(f)),
			fixed ? null : item('✏️ ' + _('Renommer'), () => renameFolder(f)),
			fixed ? null : item('↪ ' + _('Déplacer…'), () => moveFolder(f)),
			fixed ? null : item(_('Supprimer'), () => deleteFolder(f), true))
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', onKey, true) }
		const outside = (e) => { if (!menu.contains(e.target)) close() }
		const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', onKey, true)
		const r = anchor instanceof Element ? anchor.getBoundingClientRect() : { bottom: anchor.y, right: anchor.x + 210 }
		document.body.appendChild(menu)
		menu.style.top = Math.max(8, Math.min(r.bottom + 2, window.innerHeight - menu.offsetHeight - 8)) + 'px'
		menu.style.left = Math.max(8, Math.min(r.right - 210, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		const first = menu.querySelector('button')
		if (first) first.focus()
	}

	/**
	 * « Exporter le dossier »: its messages as .eml files (Outlook, Thunderbird…) in one .zip,
	 * downloaded or put into Files.
	 */
	function exportFolder(f) {
		const MAX = 2000
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const name = folderName(f.id)
		const title = _('Exporter « {name} »', { name })
		const accountId = state.accountId
		const status = h('p', { class: 'wm-export-status', role: 'status' })
		const down = h('button', { type: 'button', class: 'primary wm-export-download' }, '⬇︎ ' + _('Télécharger (.zip)'))
		const toFiles = h('button', { type: 'button', class: 'wm-export-files' }, '📁 ' + _('Enregistrer dans Fichiers…'))
		const busy = (on) => {
			down.disabled = on
			toFiles.disabled = on
			clear(status)
			if (on) status.append(h('span', { class: 'icon-loading-small' }), ' ', _('Préparation du fichier .zip… Cela peut prendre un moment pour un gros dossier.'))
		}
		const fileName = (r) => {
			const m = /filename\*=UTF-8''([^;]+)/.exec(r.headers.get('Content-Disposition') || '')
			return m ? decodeURIComponent(m[1]) : name + '.zip'
		}
		down.addEventListener('click', async () => {
			busy(true)
			try {
				const r = await fetch(url('/accounts/' + accountId + '/folder/export') + '?' + new URLSearchParams({ folderId: f.id, name }), { headers: { requesttoken: OC.requestToken }, credentials: 'same-origin' })
				if (!r.ok) {
					let message = _('L\'export a échoué')
					try { message = (await r.json()).message || message } catch (e) { /* not JSON */ }
					throw new Error(message)
				}
				const blob = await r.blob()
				const a = h('a', { href: URL.createObjectURL(blob), download: fileName(r) })
				document.body.appendChild(a)
				a.click()
				a.remove()
				setTimeout(() => URL.revokeObjectURL(a.href), 60000)
				const count = Number(r.headers.get('X-Webmail-Count') || 0)
				close()
				toast(count > 1 ? _('{count} messages exportés', { count }) : _('{count} message exporté', { count }))
			} catch (e) { busy(false); toast(e.message, true) }
		})
		const save = async (dir) => {
			busy(true)
			try {
				const r = await api('/accounts/' + accountId + '/folder/export', { method: 'POST', body: { folderId: f.id, path: dir, name } })
				close()
				toast(_('{count} messages enregistrés dans {path}', { count: r.count, path: r.path }) + (r.truncated ? ' ' + _('(les {max} plus récents)', { max: r.max }) : ''))
			} catch (e) { busy(false); toast(e.message, true) }
		}
		toFiles.addEventListener('click', () => {
			if (OC.dialogs && typeof OC.dialogs.filepicker === 'function') {
				OC.dialogs.filepicker(_('Choisir le dossier de destination'), (dir) => save(dir || '/'), false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
			} else {
				save('/' + _('Courriers'))
			}
		})
		overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small wm-export-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, title), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('div', { class: 'wm-export-body' },
				h('p', {}, (f.total > 1 ? _('{count} messages', { count: f.total }) : _('{count} message', { count: f.total })) + (f.size ? ' · ' + formatBytes(f.size) : '')),
				h('p', { class: 'wm-muted' }, _('Un fichier .zip avec un fichier .eml par message, que lisent Outlook, Thunderbird et la plupart des logiciels de messagerie. Les messages restent dans le dossier, et ses sous-dossiers ne sont pas inclus.')),
				f.total > MAX ? h('p', { class: 'wm-warning' }, _('Les {max} messages les plus récents seulement.', { max: MAX })) : null,
				status,
				h('div', { class: 'wm-form-actions' }, toFiles, down))))
		document.body.appendChild(overlay)
		down.focus()
	}

	/**
	 * Small dialog: a name to type, or a choice in a list.
	 * @return {Promise<string|null>} null when cancelled
	 */
	function askFolder({ title, label, value = '', choices = null, confirmLabel }) {
		return new Promise((resolve) => {
			const overlay = h('div', { class: 'wm-overlay' })
			const done = (v) => { overlay.remove(); document.removeEventListener('keydown', onKey); resolve(v) }
			const onKey = (e) => { if (e.key === 'Escape') done(null) }
			document.addEventListener('keydown', onKey)
			overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) done(null) })
			const field = choices
				? h('select', { name: 'folderChoice' }, choices.map(([v, l]) => h('option', { value: v }, l)))
				: h('input', { type: 'text', name: 'folderName', value, maxlength: '255', required: true })
			overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
				h('div', { class: 'wm-modal-header' }, h('h2', {}, title), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: () => done(null) }, '✕')),
				h('form', {
					class: 'wm-event-form',
					onsubmit: (e) => { e.preventDefault(); const v = field.value.trim ? field.value.trim() : field.value; if (choices || v) done(v) },
				},
				h('label', { class: 'wm-field' }, h('span', {}, label), field),
				h('div', { class: 'wm-compose-actions' }, h('button', { type: 'submit', class: 'primary' }, confirmLabel), h('button', { type: 'button', onclick: () => done(null) }, _('Annuler'))))))
			document.body.appendChild(overlay)
			field.focus()
			if (field.select) field.select()
		})
	}

	/**
	 * « Tous ses messages »: the messages of one sender in the folder shown,
	 * to see them, or to mark as read, move or delete them all at once.
	 */
	/**
	 * « Fiche » of a correspondent: who they are (Contacts), the latest messages from them and what
	 * they sent attached, the meetings to come with them; to write, see all, mark priority.
	 */
	async function personCard(person) {
		const email = String(person.email || '').toLowerCase()
		if (!email) return
		const accountId = state.accountId
		const name = person.name && person.name !== person.email ? person.name : ''
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const who = h('div', { class: 'wm-person-who' })
		const section = (cls, title) => {
			const list = h('ul', { class: 'wm-person-list' }, h('li', { class: 'wm-muted' }, _('Chargement…')))
			return [h('section', { class: 'wm-person-section ' + cls }, h('h3', {}, title), list), list]
		}
		const [recentBox, recentList] = section('wm-person-recent', _('Derniers messages reçus'))
		const [filesBox, filesList] = section('wm-person-files', _('Pièces jointes reçues'))
		const [meetBox, meetList] = section('wm-person-meetings', _('Réunions à venir avec cette personne'))
		const vipBtn = h('button', { type: 'button', class: 'wm-small wm-person-vip' })
		const showVip = () => { vipBtn.textContent = isVip(person) ? '⭐ ' + _('Prioritaire') : '☆ ' + _('Rendre prioritaire') }
		showVip()
		vipBtn.addEventListener('click', async () => { await toggleVip(person); showVip() })
		const actions = h('div', { class: 'wm-person-actions' },
			h('button', { type: 'button', class: 'primary wm-small wm-person-write', onclick: () => { close(); openCompose('new', null, { to: personLabel(person) }) } }, '✉ ' + _('Écrire')),
			h('button', { type: 'button', class: 'wm-small wm-person-all', onclick: () => { close(); senderMessages({ from: person, folderId: (state.folders.find((f) => f.role === 'inbox') || {}).id }) } }, '📂 ' + _('Tous ses messages')),
			vipBtn)
		const title = name || email
		overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small wm-person-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Fiche de {name}', { name: title }) },
			h('div', { class: 'wm-modal-header' },
				h('h2', {}, h('span', { class: 'wm-person-avatar', 'aria-hidden': 'true' }, (title.trim()[0] || '?').toUpperCase()), ' ', title),
				h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('div', { class: 'wm-person-body' }, who, actions, recentBox, filesBox, meetBox)))
		document.body.appendChild(overlay)
		const empty = (list, text) => { clear(list); list.appendChild(h('li', { class: 'wm-muted' }, text)) }
		const fail = (list, e) => { clear(list); list.appendChild(h('li', { class: 'wm-form-error' }, e.message)) }
		const openFound = (msg) => { close(); openMessage(msg.id) }
		const day = (d) => d ? new Date(d).toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' }) : ''

		// who: from the address books
		who.appendChild(h('div', { class: 'wm-person-email' }, h('a', { href: 'mailto:' + email, onclick: (e) => { e.preventDefault(); close(); openCompose('new', null, { to: personLabel(person) }) } }, email)))
		api('/accounts/' + accountId + '/contacts', { query: { q: email, book: 'contacts', offset: 0, limit: 20 } }).then((r) => {
			const c = (r.items || []).find((x) => [x.email].concat(x.emails || []).filter(Boolean).some((e) => e.toLowerCase() === email))
			if (!overlay.isConnected) return
			if (!c) {
				who.appendChild(h('button', { type: 'button', class: 'wm-small wm-person-add', onclick: (e) => addSenderToContacts(person, e.currentTarget) }, '👤＋ ' + _('Ajouter à mes contacts')))
				return
			}
			const job = [c.jobTitle, c.company].filter(Boolean).join(' · ')
			if (job) who.appendChild(h('div', { class: 'wm-person-job' }, '🏢 ' + job))
			if (c.phone) who.appendChild(h('div', { class: 'wm-person-phone' }, '📞 ', h('a', { href: 'tel:' + c.phone.replace(/\s+/g, '') }, c.phone)))
		}, () => {})

		// the latest messages from them (every folder), and those with files
		api('/accounts/' + accountId + '/messages', { query: { folder: 'inbox', offset: 0, limit: 30, q: 'from:' + email, scope: 'all' } }).then((r) => {
			if (!overlay.isConnected) return
			const items = (r.items || []).filter((x) => x.from && String(x.from.email || '').toLowerCase() === email)
			const row = (msg, withClip) => h('li', {}, h('a', { href: '#', onclick: (e) => { e.preventDefault(); openFound(msg) } },
				h('span', { class: 'wm-muted' }, day(msg.date)), ' ', (withClip && msg.hasAttachments ? '📎 ' : '') + (msg.subject || _('(sans objet)'))))
			clear(recentList)
			if (!items.length) empty(recentList, _('Aucun message reçu de cette personne.'))
			else items.slice(0, 6).forEach((msg) => recentList.appendChild(row(msg, true)))
			const withFiles = items.filter((x) => x.hasAttachments)
			clear(filesList)
			if (!withFiles.length) empty(filesList, _('Aucune pièce jointe.'))
			else withFiles.slice(0, 5).forEach((msg) => filesList.appendChild(row(msg, false)))
		}, (e) => { fail(recentList, e); fail(filesList, e) })

		// the meetings to come (60 days): organised by them, or where they are invited (by their name)
		const from = new Date()
		const to = new Date(Date.now() + 60 * 86400000)
		api('/accounts/' + accountId + '/calendar/events', { query: { start: from.toISOString(), end: to.toISOString(), tz: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', calendar: 'calendar' } }).then((r) => {
			if (!overlay.isConnected) return
			const names = [name, email].filter(Boolean).map((x) => x.toLowerCase())
			const invited = (ev) => (ev.displayTo + ';' + ev.displayCc).toLowerCase().split(/\s*;\s*/).some((x) => x && names.includes(x))
			const found = (r.events || []).filter((ev) => !ev.isCancelled && ((ev.organizer && String(ev.organizer.email || '').toLowerCase() === email) || invited(ev)))
				.sort((a, b) => String(a.start).localeCompare(String(b.start)))
			clear(meetList)
			if (!found.length) { empty(meetList, _('Aucune réunion prévue dans les 60 jours.')); return }
			found.slice(0, 5).forEach((ev) => meetList.appendChild(h('li', {},
				h('span', { class: 'wm-muted' }, new Date(ev.start).toLocaleString(locale(), ev.allDay ? { weekday: 'short', day: 'numeric', month: 'short' } : { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })),
				' ', ev.subject || _('(sans objet)'), ev.location ? h('span', { class: 'wm-muted' }, ' · ' + ev.location) : null)))
		}, (e) => fail(meetList, e))
	}

	async function senderMessages(m) {
		const email = m.from && m.from.email
		if (!email) return
		// the folder of the message (a search may show it from another one)
		const folderId = m.folderId || state.folderId
		const base = '/accounts/' + state.accountId + '/sender'
		const who = m.from.name && m.from.name !== email ? m.from.name + ' <' + email + '>' : email
		// (the address in angle brackets: put in after the translation, which would strip it)
		const title = _('Messages de {who}').replace('{who}', who)
		const body = h('div', { class: 'wm-sender-body' }, h('span', { class: 'icon-loading' }))
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small wm-sender-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, title), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		let info
		try {
			info = await api(base, { query: { folderId, email } })
		} catch (e) { close(); toast(e.message, true); return }
		const folder = folderName(folderId)
		const apply = async (action, target, done) => {
			try {
				const r = await api(base, { method: 'POST', body: { folderId, email, action, target: target || '' } })
				close()
				if (action !== 'read') removeFromList(r.itemIds)
				else r.itemIds.forEach((id) => updateListItem(id, { isRead: true }))
				toast(done(r.count))
				listCache.delete(state.accountId + '|' + folderId)
				if (target) listCache.delete(state.accountId + '|' + target)
				loadFolders()
			} catch (e) { toast(e.message, true) }
		}
		clear(body)
		const n = info.count
		body.appendChild(h('p', {}, n > 1 ? _('{count} messages de cet expéditeur dans « {folder} ».', { count: n, folder }) : _('{count} message de cet expéditeur dans « {folder} ».', { count: n, folder })))
		if (n >= info.max) body.appendChild(h('p', { class: 'wm-muted' }, _('Les {max} plus récents seulement : recommencez pour les suivants.', { max: info.max })))
		const targets = state.folders.filter((f) => f.id !== folderId && f.role !== 'drafts' && f.role !== 'outbox')
		const target = h('select', { name: 'senderTarget', 'aria-label': _('Dossier de destination') }, targets.map((f) => h('option', { value: f.id, selected: f.role === 'archive' }, folderName(f.id))))
		body.appendChild(h('div', { class: 'wm-sender-actions' },
			h('button', { type: 'button', class: 'wm-sender-show', onclick: () => { close(); resetSearch(); state.query = info.query; loadMessages(true) } }, '🔍 ' + _('Les afficher')),
			h('button', { type: 'button', class: 'wm-sender-read', onclick: () => apply('read', '', (c) => c > 1 ? _('{count} messages marqués comme lus', { count: c }) : _('{count} message marqué comme lu', { count: c })) }, '✓ ' + _('Tout marquer comme lu')),
			h('div', { class: 'wm-sender-move' }, target,
				h('button', { type: 'button', class: 'wm-sender-move-btn', onclick: () => apply('move', target.value, (c) => c > 1 ? _('{count} messages déplacés dans « {folder} »', { count: c, folder: folderName(target.value) }) : _('{count} message déplacé dans « {folder} »', { count: c, folder: folderName(target.value) })) }, _('Tout déplacer'))),
			h('button', {
				type: 'button',
				class: 'wm-danger wm-delete-action wm-sender-delete',
				onclick: () => {
					if (!window.confirm((n > 1 ? _('Mettre les {count} messages de {who} à la corbeille ?', { count: n }) : _('Mettre le message de {who} à la corbeille ?')).replace('{who}', who))) return
					apply('delete', '', (c) => c > 1 ? _('{count} messages mis à la corbeille', { count: c }) : _('{count} message mis à la corbeille', { count: c }))
				},
			}, _('Tout supprimer'))))
		const first = body.querySelector('button')
		if (first) first.focus()
	}

	async function folderAction(path, body, message) {
		try {
			const r = await api('/accounts/' + state.accountId + '/folders' + path, { method: 'POST', body })
			toast(message)
			await loadFolders()
			return r
		} catch (e) {
			toast(e.message, true)
			return null
		}
	}

	async function createFolder(parent) {
		const name = await askFolder({ title: parent ? _('Nouveau dossier dans « {name} »', { name: parent.name }) : _('Nouveau dossier'), label: _('Nom'), confirmLabel: _('Créer') })
		if (name) await folderAction('', { name, parentId: parent ? parent.id : '' }, _('Dossier « {name} » créé', { name }))
	}

	async function renameFolder(f) {
		const name = await askFolder({ title: _('Renommer « {name} »', { name: f.name }), label: _('Nouveau nom'), value: f.name, confirmLabel: _('Renommer') })
		if (name && name !== f.name) await folderAction('/rename', { folderId: f.id, name }, _('Dossier renommé en « {name} »', { name }))
	}

	async function moveFolder(f) {
		// not into itself nor into one of its own sub-folders
		const inside = new Set([f.id])
		let grew = true
		while (grew) {
			grew = false
			state.folders.forEach((x) => { if (x.parentId && inside.has(x.parentId) && !inside.has(x.id)) { inside.add(x.id); grew = true } })
		}
		const choices = [['', _('(en haut de la boîte aux lettres)')]].concat(state.folders.filter((x) => !inside.has(x.id) && x.id !== f.parentId).map((x) => [x.id, x.name]))
		const target = await askFolder({ title: _('Déplacer « {name} »', { name: f.name }), label: _('Dans'), choices, confirmLabel: _('Déplacer') })
		if (target === null) return
		await folderAction('/move', { folderId: f.id, parentId: target }, target
			? _('Dossier « {name} » déplacé dans « {target} »', { name: f.name, target: folderName(target) })
			: _('Dossier « {name} » déplacé en haut de la boîte aux lettres', { name: f.name }))
	}

	async function deleteFolder(f) {
		// already in « Éléments supprimés »: for good
		const permanent = inDeletedItems(f)
		if (!window.confirm(permanent
			? _('Supprimer définitivement le dossier « {name} » et tout son contenu ? Il ne pourra pas être récupéré ici.', { name: f.name })
			: _('Supprimer le dossier « {name} » et tout son contenu ? Il sera placé dans « Éléments supprimés ».', { name: f.name }))) return
		const wasOpen = state.folderId === f.id
		if (await folderAction('/delete', { folderId: f.id, permanent }, permanent
			? _('Dossier « {name} » supprimé définitivement', { name: f.name })
			: _('Dossier « {name} » placé dans les éléments supprimés', { name: f.name })) && wasOpen) {
			const inbox = state.folders.find((x) => x.role === 'inbox')
			if (inbox) selectFolder(inbox.id)
		}
	}

	/** All the folders under $f (at any depth). */
	function subFolders(f) {
		const out = []
		const walk = (id) => state.folders.forEach((x) => { if (x.parentId === id) { out.push(x); walk(x.id) } })
		walk(f.id)
		return out
	}
	/** A folder somewhere under « Éléments supprimés ». */
	function inDeletedItems(f) {
		for (let p = state.folders.find((x) => x.id === f.parentId); p; p = state.folders.find((x) => x.id === p.parentId)) {
			if (p.role === 'deleteditems') return true
		}
		return false
	}

	function folderName(id) {
		const f = state.folders.find((x) => x.id === id) || sharedFolders().find((x) => x.id === id)
		return f ? f.name : ''
	}

	/** Filters under the search field: unread, attachments, flagged, period, all folders. */
	function filterBar(searchInput) {
		const f = state.filters
		const apply = () => {
			// keep the words typed but not yet searched
			state.query = searchInput.value.trim()
			loadMessages(true)
		}
		const chip = (key, label) => h('button', {
			type: 'button',
			class: 'wm-chip' + (f[key] ? ' on' : ''),
			'aria-pressed': f[key] ? 'true' : 'false',
			dataset: { filter: key },
			onclick: () => { f[key] = !f[key]; apply() },
		}, label)
		const period = h('select', { class: 'wm-chip-select', name: 'since', 'aria-label': _('Période'), onchange: (e) => { f.since = e.target.value; apply() } },
			[['', _('Toute période')], ['7', _('7 derniers jours')], ['30', _('30 derniers jours')], ['365', _('12 derniers mois')]]
				.map(([v, l]) => h('option', { value: v, selected: f.since === v }, l)))
		const all = h('label', { class: 'wm-chip-check' },
			h('input', { type: 'checkbox', name: 'allFolders', checked: f.all, onchange: (e) => { f.all = e.target.checked; if (isSearching() || searchInput.value.trim()) apply() } }),
			' ' + _('Tous les dossiers'))
		return h('div', { class: 'wm-filters', role: 'group', 'aria-label': _('Filtres') },
			chip('unread', _('Non lus')), chip('attachments', '📎 ' + _('Pièces jointes')), chip('flagged', '⚑ ' + _('Suivis')), period, all)
	}

	function listItemEl(id) {
		return [...listEl.querySelectorAll('.wm-message')].find((li) => li.dataset.id === id) || null
	}

	/** Update one message of the list in place (no full redraw: no flicker, scroll kept). */
	/** « Demain », « En retard »… next to the flag of a message in the list. */
	function flagDueBadge(m) {
		if (!m.flagged || !m.flagDue) return null
		return h('span', { class: 'wm-flag-due' + (m.flagDue < ymdLocal(new Date()) ? ' late' : ''), title: _('Échéance du suivi') }, flagDueLabel(m.flagDue))
	}

	function updateListItem(id, changes) {
		const m = state.messages.find((x) => x.id === id)
		if (!m) return
		Object.assign(m, changes)
		noteEdit(id, changes)
		const li = listItemEl(id)
		if (!li) return
		li.classList.toggle('unread', !m.isRead)
		if ('categories' in changes) {
			const old = li.querySelector('.wm-cats')
			const pills = categoryPills(m.categories)
			if (old) old.replaceWith(pills || h('span', { class: 'wm-cats' }))
			else if (pills) li.querySelector('.wm-message-subject').after(pills)
		}
		const flag = li.querySelector('.wm-flag')
		if (flag) {
			flag.classList.toggle('on', !!m.flagged)
			flag.title = m.flagged ? _('Retirer le suivi') : _('Assurer un suivi')
			const old = li.querySelector('.wm-flag-due')
			if (old) old.remove()
			const badge = flagDueBadge(m)
			if (badge) flag.before(badge)
		}
		saveListCache()
	}

	function markSelected(id) {
		listEl.querySelectorAll('.wm-message.selected').forEach((li) => li.classList.remove('selected'))
		const li = id ? listItemEl(id) : null
		if (li) {
			li.classList.add('selected')
			li.scrollIntoView({ block: 'nearest' })
		}
	}

	/** Applied at once, undone if Exchange refuses. */
	/** Y-m-d of a local date. */
	function ymdLocal(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') }

	/** « En retard », « Aujourd'hui », « Demain », « ven. 20 nov. »: when a flagged message is due. */
	function flagDueLabel(due) {
		if (!due) return ''
		const now = new Date()
		const today = ymdLocal(now)
		if (due < today) return _('En retard')
		if (due === today) return _('Aujourd\'hui')
		if (due === ymdLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1))) return _('Demain')
		return new Date(due + 'T12:00').toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })
	}

	function flagButtonText(m) {
		if (!m.flagged) return '⚑ ' + _('Suivi')
		return '⚑ ' + _('Suivi') + (m.flagDue ? ' : ' + flagDueLabel(m.flagDue) : ' ✓')
	}

	/** The choices of Outlook's flag menu: today, tomorrow, this week (Friday), next week (its Friday). */
	function flagChoices() {
		const now = new Date()
		const day = (n) => ymdLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() + n))
		const wd = now.getDay() // 0 = Sunday
		const toNextMonday = ((8 - wd) % 7) || 7
		return [
			['today', _('Aujourd\'hui'), day(0)],
			['tomorrow', _('Demain'), day(1)],
			// « this week » only while there is some of it left before Friday
			wd >= 1 && wd <= 3 ? ['week', _('Cette semaine'), day(5 - wd)] : null,
			['nextweek', _('La semaine prochaine'), day(toNextMonday + 4)],
			['nodate', _('Sans date'), ''],
		].filter(Boolean)
	}

	async function toggleFlag(m) {
		return setFlag(m, !m.flagged, '')
	}

	/** Flag (with a due date, or '' for none) or unflag a message, at once on screen. */
	async function setFlag(m, value, due) {
		const before = { flagged: !!m.flagged, flagDue: m.flagDue || null }
		const after = { flagged: value, flagDue: value && due ? due : null }
		const apply = (v) => {
			updateListItem(m.id, v)
			const cached = msgCache.get(msgKey(m.id))
			if (cached) Object.assign(cached, v)
			if (state.current && state.current.id === m.id) {
				Object.assign(state.current, v)
				const btn = detailEl.querySelector('.wm-flag-btn')
				if (btn) { btn.classList.toggle('on', !!v.flagged); btn.textContent = flagButtonText(state.current) }
			}
		}
		apply(after)
		try {
			await api('/accounts/' + state.accountId + '/flags', { method: 'POST', body: { itemIds: [m.id], flag: 'flagged', value, due: after.flagDue || '' } })
		} catch (e) {
			apply(before)
			toast(e.message, true)
		}
	}

	/** Outlook's flag menu: a due date for the follow-up, or none, or no more follow-up. */
	function flagMenu(anchor, m) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const menu = h('div', { class: 'wm-cat-menu wm-flag-menu', role: 'menu', 'aria-label': _('Échéance du suivi') })
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true); if (anchor.isConnected) anchor.focus() }
		const outside = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close() }
		const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', esc, true)
		const pick = (due) => { close(); setFlag(m, true, due) }
		menu.appendChild(h('div', { class: 'wm-cat-title' }, _('Assurer un suivi')))
		flagChoices().forEach(([key, label, due]) => menu.appendChild(h('button', {
			type: 'button',
			role: 'menuitem',
			class: 'wm-flag-choice' + (m.flagged && (m.flagDue || '') === due ? ' current' : ''),
			dataset: { choice: key },
			onclick: () => pick(due),
		}, h('span', {}, label), due ? h('span', { class: 'wm-muted' }, new Date(due + 'T12:00').toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' })) : null)))
		const date = h('input', { type: 'date', name: 'flagDue', 'aria-label': _('Date personnalisée'), min: ymdLocal(new Date()) })
		if (m.flagDue) date.value = m.flagDue
		menu.appendChild(h('form', {
			class: 'wm-flag-custom',
			onsubmit: (e) => { e.preventDefault(); if (date.value) pick(date.value) },
		}, date, h('button', { type: 'submit', class: 'primary' }, _('OK'))))
		if (m.flagged) {
			menu.appendChild(h('button', { type: 'button', role: 'menuitem', class: 'wm-flag-choice', dataset: { choice: 'clear' }, onclick: () => { close(); setFlag(m, false, '') } }, '✕ ' + _('Retirer le suivi')))
		}
		document.body.appendChild(menu)
		const r = anchor.getBoundingClientRect()
		menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px'
		menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		const first = menu.querySelector('button')
		if (first) first.focus()
	}

	// ------------------------------------------------------------------
	// message detail
	// ------------------------------------------------------------------

	function renderEmptyDetail() {
		state.current = null
		clear(detailEl)
		detailEl.appendChild(h('div', { class: 'wm-empty wm-empty-detail' }, h('div', { class: 'wm-empty-icon' }, '✉️'), _('Sélectionnez un message')))
	}

	let hoverTimer = null

	/**
	 * Whether a message of this folder shows its remote images at once: inbox,
	 * sent items and the other folders by default, never the junk mail by default.
	 */
	function imagesWanted(folderId) {
		const f = state.folders.find((x) => x.id === folderId || x.role === folderId)
		const role = f ? f.role : folderId
		const key = role === 'inbox' || role === 'sentitems' || role === 'junkemail' ? role : 'other'
		return !!state.imageFolders[key]
	}

	/** The folder of a message of the list (a search in all folders: its own). */
	const folderOfMessage = (id) => {
		const m = state.messages.find((x) => x.id === id)
		return (m && m.folderId) || state.folderId
	}

	/** Load a message in advance, without marking it as read. */
	function prefetchMessage(id) {
		const key = msgKey(id)
		if (msgCache.has(key)) return Promise.resolve(msgCache.get(key))
		if (!msgPending.has(key)) {
			const p = api('/accounts/' + state.accountId + '/message', { query: { itemId: id, remote: imagesWanted(folderOfMessage(id)) ? 1 : 0, markRead: 0 } })
				.then((msg) => { cacheMessage(msg); return msg })
				.finally(() => msgPending.delete(key))
			p.catch(() => { /* prefetch is best effort */ })
			msgPending.set(key, p)
		}
		return msgPending.get(key)
	}

	/** Load the next and previous messages while this one is read. */
	function prefetchAround(id) {
		const i = state.messages.findIndex((m) => m.id === id)
		if (i < 0) return
		// the next two (reading down the list), then the previous one
		const ids = [state.messages[i + 1], state.messages[i + 2], state.messages[i - 1]].filter(Boolean).map((m) => m.id)
		setTimeout(() => ids.reduce((p, next) => p.then(() => (state.selectedId === id ? prefetchMessage(next) : null)).catch(() => null), Promise.resolve()), 300)
	}

	function markReadLocally(id) {
		const item = state.messages.find((m) => m.id === id)
		if (item && !item.isRead) {
			const f = currentFolder()
			if (f && f.unread > 0) { f.unread--; renderNav() }
		}
		updateListItem(id, { isRead: true })
	}

	async function openMessage(id, remote) {
		if (state.today) { state.today = false; todaySeq++; renderNav() }
		if (state.filesView) { state.filesView = false; filesSeq++; renderNav() }
		if (state.vipView) { state.vipView = false; vipSeq++; renderNav() }
		// a result opened: the search was useful, kept among the recent ones
		if (state.query) rememberSearch(state.query)
		state.selectedId = id
		markSelected(id)
		setView('detail')
		const key = msgKey(id)
		// the remote images at once, as chosen for the folder of the message
		const auto = !remote && imagesWanted(folderOfMessage(id))
		let msg = !remote ? msgCache.get(key) : null
		let fromCache = !!msg
		if (!msg && !remote && msgPending.has(key)) {
			try { msg = await msgPending.get(key); fromCache = true } catch (e) { msg = null }
			if (state.selectedId !== id) return
		}
		// loaded before without its images (choice changed, or another folder): again with them
		if (msg && auto && msg.hasRemoteContent && !msg.remoteShown) {
			msgCache.delete(key)
			msg = null
			fromCache = false
		}
		if (!msg) {
			clear(detailEl)
			detailEl.appendChild(h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading' })))
			try {
				msg = await api('/accounts/' + state.accountId + '/message', { query: { itemId: id, remote: remote || auto ? 1 : 0 } })
				if (!remote) cacheMessage(msg)
			} catch (e) {
				if (state.selectedId !== id) return
				clear(detailEl)
				detailEl.appendChild(h('div', { class: 'wm-empty' }, e.message))
				return
			}
			if (state.selectedId !== id) return
		}
		if (fromCache && !msg.isRead) {
			// loaded in advance: mark it as read now that it is opened
			api('/accounts/' + state.accountId + '/flags', { method: 'POST', body: { itemIds: [id], flag: 'read', value: true } })
				.catch((e) => toast(e.message, true))
		}
		if (state.module !== 'mail') return
		const own = state.folders.find((f) => f.id === msg.folderId)
		if ((own ? own.role : folderRole()) === 'drafts') {
			// a draft opens in the editor, to be finished and sent
			state.current = null
			openCompose('draft', msg)
			return
		}
		msg.isRead = true
		state.current = Object.assign({}, msg, { remoteAllowed: !!remote || !!msg.remoteShown })
		markReadLocally(id)
		renderMessage()
		detailEl.scrollTop = 0
		if (!remote) prefetchAround(id)
	}

	/** Open the next (+1) or previous (-1) message of the list. */
	function openRelative(step) {
		if (!state.messages.length) return
		const i = state.messages.findIndex((m) => m.id === state.selectedId)
		let j = i < 0 ? 0 : i + step
		// the messages under a folded heading are passed over
		const folded = (k) => { const li = state.messages[k] && listItemEl(state.messages[k].id); return !!(li && li.hidden) }
		while (j >= 0 && j < state.messages.length && folded(j)) j += step < 0 ? -1 : 1
		if (j >= state.messages.length) {
			if (state.hasMore) loadMessages(false)
			return
		}
		if (j >= 0) openMessage(state.messages[j].id)
	}

	/** Lists left during this session (sender addresses): their other messages say so. */
	const unsubscribed = new Set()

	/**
	 * « Se désabonner »: a mailing list's message (List-Unsubscribe) can be left in one click,
	 * the way the list asks (done by the server), or on its page.
	 */
	function unsubscribeBanner(m, senderEmail) {
		const how = m.unsubscribe
		const banner = h('div', { class: 'wm-info wm-unsub-banner' })
		const done = () => {
			clear(banner)
			banner.appendChild(document.createTextNode('✓ ' + _('Désabonnement demandé. Il peut falloir quelques jours pour ne plus rien recevoir.')))
		}
		if (senderEmail && unsubscribed.has(senderEmail)) {
			done()
			return banner
		}
		const go = async (e) => {
			if (how.method === 'link') {
				// the list's own page: it asks for a confirmation there
				window.open(how.url, '_blank', 'noopener,noreferrer')
				return
			}
			const question = how.method === 'mailto'
				? _('Se désabonner de cette liste de diffusion ? Un message de désinscription sera envoyé de votre part à {to}.', { to: how.to })
				: _('Se désabonner de cette liste de diffusion ? La demande sera envoyée directement à son site.')
			if (!window.confirm(question)) return
			const btn = e.currentTarget
			btn.disabled = true
			try {
				await api('/accounts/' + state.accountId + '/message/unsubscribe', { method: 'POST', body: { itemId: m.id } })
				if (senderEmail) unsubscribed.add(senderEmail)
				toast(_('Désabonnement demandé'))
				done()
			} catch (ex) {
				btn.disabled = false
				toast(ex.message, true)
			}
		}
		banner.append(
			_('Ce message vient d\'une liste de diffusion.') + ' ',
			how.method === 'link'
				? h('button', { class: 'wm-unsub', title: _('Ouvre la page de désinscription de la liste'), onclick: go }, _('Se désabonner') + ' ↗')
				: h('button', { class: 'wm-unsub', onclick: go }, _('Se désabonner')))
		return banner
	}

	/**
	 * « ⋯ Plus » of a message: the actions used less often, by kind, each one named.
	 * (Their classes are those of the former buttons.)
	 */
	function messageMoreMenu(anchor, m, role) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const menu = h('div', { class: 'wm-cat-menu wm-more-menu', role: 'menu', 'aria-label': _('Plus d\'actions') })
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true) }
		const outside = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close() }
		const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(); if (anchor.isConnected) anchor.focus() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', esc, true)
		// (the focus back on « Plus » before the action: a dialog opened by it gives it back there)
		const item = (cls, icon, label, action, title) => h('button', {
			type: 'button', role: 'menuitem', class: 'wm-menu-item ' + cls, title: title || '',
			onclick: () => { close(); if (anchor.isConnected) anchor.focus(); action() },
		}, h('span', { class: 'wm-menu-icon', 'aria-hidden': 'true' }, icon), h('span', {}, label))
		const section = (title, ...items) => {
			const list = items.filter(Boolean)
			if (list.length) menu.append(h('div', { class: 'wm-cat-title' }, title), ...list)
		}
		section(_('Transférer'),
			item('wm-forward-attach', '📎', _('Transférer en pièce jointe'), () => forwardAsAttachment([m]), _('Transférer en pièce jointe (.eml)')))
		section(_('Créer à partir du message'),
			item('wm-note-btn', '📝', _('Une note'), () => messageToNote(m), _('Garder ce message comme note (Nextcloud Notes)')),
			hasDeck() ? item('wm-deck-btn', '🗂', _('Une carte Deck…'), () => messageToDeck(m), _('Créer une carte dans un tableau de Nextcloud Deck')) : null,
			hasProjects() ? item('wm-project-btn', '📌', _('Une tâche de projet…'), () => messageToProject(m), _('Créer une tâche dans un projet de Gestion de projets, avec les pièces jointes')) : null,
			window.WebmailModules.tasks ? item('wm-task-from-msg', '✅', _('Une tâche'), () => taskFromMessage(m)) : null,
			window.WebmailModules.calendar ? item('wm-event-from-msg', '📅', _('Un événement'), () => eventFromMessage(m)) : null,
			item('wm-rule-from-msg', '📋', _('Une règle…'), () => ruleFromMessage(m), _('Créer une règle pour les messages de cet expéditeur')))
		const eml = h('a', {
			role: 'menuitem',
			class: 'button wm-menu-item wm-eml-btn',
			href: OC.generateUrl('/apps/webmail/api/accounts/' + state.accountId + '/message/eml') + '?' + new URLSearchParams({ itemId: m.id }),
			download: '',
			title: _('Télécharger le message (.eml, pour Outlook, Thunderbird…)'),
			onclick: () => setTimeout(close, 0),
		}, h('span', { class: 'wm-menu-icon', 'aria-hidden': 'true' }, '⬇\uFE0E'), h('span', {}, _('Télécharger (.eml)')))
		const pdfLink = h('a', {
			role: 'menuitem',
			class: 'button wm-menu-item wm-pdf-btn',
			href: OC.generateUrl('/apps/webmail/api/accounts/' + state.accountId + '/message/pdf') + '?' + new URLSearchParams({ itemId: m.id }),
			download: '',
			title: _('Télécharger le message en PDF'),
			onclick: () => setTimeout(close, 0),
		}, h('span', { class: 'wm-menu-icon', 'aria-hidden': 'true' }, '⬇\uFE0E'), h('span', {}, _('Télécharger en PDF')))
		section(_('Envoyer, garder'),
			item('wm-pdf-save-btn', '📄', _('Enregistrer en PDF dans Fichiers'), () => saveMessagePdf(m), _('Le message en PDF (en-tête, texte, liste des pièces jointes) dans un dossier de Fichiers')),
			pdfLink,
			item('wm-matrix-send-btn', '💬', _('Envoyer sur Matrix'), () => sendToMatrix(mailSummaryForMatrix(m)), _('Envoyer sur Matrix (Element) : un résumé du message dans un salon')),
			item('wm-eml-save-btn', '☁️', _('Enregistrer dans Fichiers'), () => saveMessageToFiles(m), _('Enregistrer le message dans Fichiers (.eml)')),
			eml)
		section(_('Expéditeur et conversation'),
			m.from && m.from.email && !m.from.email.startsWith('/')
				? item('wm-sender-btn', '👤', _('Tous ses messages…'), () => senderMessages(m), _('Les messages de cet expéditeur dans ce dossier : les afficher, les marquer comme lus, les déplacer ou les supprimer d\'un coup'))
				: null,
			m.conversationId && role !== 'deleteditems' && role !== 'sentitems' && role !== 'drafts'
				? item('wm-ignore-btn', '🔇', _('Ignorer la conversation'), () => ignoreConversation(m), _('Ignorer la conversation : ses messages, et ceux qui arriveront, vont dans les éléments supprimés'))
				: null)
		const ai = state.assistant
		if (ai && (ai.summary || ai.reply || ai.translate)) {
			section(_('Assistant'),
				ai.summary ? item('wm-ai-summary', '✨', _('Résumer'), () => assistantRun(m, 'summary'), _('Un résumé du message par l\'Assistant de Nextcloud')) : null,
				ai.reply ? item('wm-ai-reply', '✨', _('Proposer une réponse'), () => assistantRun(m, 'reply'), _('Un brouillon de réponse par l\'Assistant de Nextcloud, à relire')) : null,
				ai.translate ? item('wm-ai-translate', '✨', _('Traduire'), () => assistantRun(m, 'translate'), _('Le message traduit par l\'Assistant de Nextcloud')) : null)
		}
		section(_('Détails'),
			item('wm-headers-btn', '🧾', _('En-têtes Internet'), () => showHeaders(m), _('En-têtes Internet : expéditeur réel, serveurs traversés, contrôles SPF, DKIM et DMARC')))
		document.body.appendChild(menu)
		const r = anchor.getBoundingClientRect()
		menu.style.top = Math.max(8, Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8)) + 'px'
		menu.style.left = Math.max(8, Math.min(r.right - menu.offsetWidth, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		const first = menu.querySelector('[role=menuitem]')
		if (first) first.focus()
	}

	function renderMessage() {
		const m = state.current
		// loaded after a switch to the calendar or the contacts: not shown over them
		if (!m || state.module !== 'mail') return
		clear(detailEl)
		const own = state.folders.find((f) => f.id === m.folderId)
		const role = own ? own.role : folderRole()

		const moveSelect = h('select', {
			class: 'wm-move',
			'aria-label': _('Déplacer vers'),
			onchange: (e) => { if (e.target.value) moveMessages([m.id], e.target.value) },
		},
		h('option', { value: '' }, _('Déplacer vers…')),
		moveTargets().map((f) => h('option', { value: f.id }, f.name)))

		// the buttons above the message, by use: answer · put away · follow up · the rest in « Plus »
		const group = (label, ...items) => h('div', { class: 'wm-tb-group', role: 'group', 'aria-label': label }, ...items)
		const pinned = state.pinned.has(m.id)
		const toolbar = h('div', { class: 'wm-toolbar wm-message-toolbar' },
			h('button', { class: 'wm-back wm-mobile-only', onclick: () => setView('list'), 'aria-label': _('Retour') }, '←'),
			group(_('Répondre'),
				h('button', { class: 'primary wm-reply-btn', onclick: () => openCompose('reply', m) }, '↩ ' + _('Répondre')),
				h('button', { class: 'wm-reply-all-btn', onclick: () => openCompose('replyAll', m) }, '↩↩ ' + _('Répondre à tous')),
				h('button', { class: 'wm-forward-btn', onclick: () => openCompose('forward', m) }, '↪ ' + _('Transférer'))),
			h('button', { class: 'wm-print-btn', onclick: () => printMessage(m) }, '🖨 ' + _('Imprimer')),
			h('button', { class: 'wm-window-btn', title: _('Ouvrir dans une fenêtre séparée (pour l\'avoir sous les yeux en lisant ou en écrivant d\'autres messages)'), onclick: () => openMessageWindow(m) }, '⧉ ' + _('Fenêtre')),
			h('button', { class: 'wm-more-btn', title: _('Plus d\'actions : créer une note, une tâche, un événement, une règle ; envoyer, enregistrer…'), 'aria-haspopup': 'menu', onclick: (e) => messageMoreMenu(e.currentTarget, m, role) }, '⋯ ' + _('Plus')),
			h('div', { class: 'wm-tb-break', 'aria-hidden': 'true' }),
			group(_('Ranger'),
				moveSelect,
				canArchive(role) ? h('button', { class: 'wm-archive-btn', title: _('Archiver (E) : dans le dossier « Archives »'), onclick: () => archiveMessages([m.id]) }, '🗄 ' + _('Archiver')) : null,
				h('button', { class: 'wm-danger wm-delete-action wm-delete-btn', title: role === 'deleteditems' ? _('Supprimer définitivement') : _('Supprimer'), onclick: () => deleteMessages([m.id], role === 'deleteditems') }, role === 'deleteditems' ? _('Supprimer définitivement') : _('Supprimer')),
				junkButton([m.id], role)),
			group(_('Suivre'),
				h('button', { class: 'wm-unread-btn', title: _('Marquer comme non lu'), 'aria-label': _('Marquer comme non lu'), onclick: () => markUnread(m) }, '✉'),
				h('span', { class: 'wm-split' },
					h('button', { class: m.flagged ? 'wm-flag-btn on' : 'wm-flag-btn', onclick: () => toggleFlag(m) }, flagButtonText(m)),
					h('button', { class: 'wm-flag-menu-btn', title: _('Échéance du suivi'), 'aria-label': _('Échéance du suivi'), 'aria-haspopup': 'menu', onclick: (e) => flagMenu(e.currentTarget, m) }, '▾')),
				// (the folder shown: a message back from « Reportés » may still be remembered there)
				role === 'inbox' || folderRole() === 'inbox' || state.snoozes.has(m.id)
					? h('button', { class: 'wm-snooze-btn', title: _('Ne plus voir ce message jusqu\'à l\'heure choisie : il revient alors dans la boîte de réception, non lu'), 'aria-label': _('Reporter'), 'aria-haspopup': 'menu', onclick: (e) => snoozeMenu(e.currentTarget, m) }, '⏰')
					: null,
				role !== 'sentitems' && role !== 'drafts' && role !== 'outbox'
					? h('button', { class: 'wm-reply-later-btn', title: _('Répondre plus tard : un rappel à l\'heure choisie, s\'il n\'a toujours pas de réponse'), 'aria-label': _('Répondre plus tard'), 'aria-haspopup': 'menu', onclick: (e) => replyLaterMenu(e.currentTarget, m) }, '⏳')
					: null,
				h('button', { class: 'wm-cat-btn', title: _('Catégoriser'), 'aria-label': _('Catégoriser'), onclick: (e) => categoryMenu(e.currentTarget, () => [m]) }, '🏷'),
				h('button', {
					class: 'wm-pin-btn' + (pinned ? ' on' : ''),
					title: pinned ? _('Désépingler : le message reprend sa place dans la liste') : _('Épingler en haut du dossier, quel que soit le tri'),
					'aria-label': pinned ? _('Désépingler') : _('Épingler'),
					'aria-pressed': pinned ? 'true' : 'false',
					onclick: () => togglePin(m),
				}, '📌')))
		detailEl.appendChild(toolbar)

		const recipients = (label, list) => list && list.length
			? h('div', { class: 'wm-header-line' }, h('span', { class: 'wm-header-label' }, label), list.map(personLabel).join(', '))
			: null

		detailEl.appendChild(h('header', { class: 'wm-message-header' },
			h('h2', { class: 'wm-subject' }, m.subject || _('(sans objet)')),
			h('div', { class: 'wm-header-cats' }, categoryPills(m.categories, true)),
			h('div', { class: 'wm-header-line' }, h('span', { class: 'wm-header-label' }, _('De')),
				m.from && /@/.test(m.from.email || '')
					? h('button', { type: 'button', class: 'wm-sender-name', title: _('Fiche de {name}', { name: m.from.name || m.from.email }), onclick: () => personCard(m.from) }, personLabel(m.from))
					: h('strong', {}, personLabel(m.from)),
				m.security && m.security.external ? h('span', { class: 'wm-external-tag', title: _('Ce message vient de l\'extérieur de votre organisation : prudence avec les liens, les pièces jointes et les demandes inhabituelles') }, _('Externe')) : null,
				m.from && /@/.test(m.from.email || '') ? h('button', {
					type: 'button',
					class: 'wm-small wm-add-contact',
					title: _('Ajouter {email} à mes contacts', { email: m.from.email }),
					'aria-label': _('Ajouter {email} à mes contacts', { email: m.from.email }),
					onclick: (e) => addSenderToContacts(m.from, e.currentTarget),
				}, '👤＋') : null,
				m.from && /@/.test(m.from.email || '') ? h('button', {
					type: 'button',
					class: 'wm-small wm-vip-btn' + (isVip(m.from) ? ' on' : ''),
					title: isVip(m.from) ? _('Ne plus mettre en avant les messages de {email}', { email: m.from.email }) : _('Mettre en avant les messages de {email} (expéditeur prioritaire)', { email: m.from.email }),
					'aria-pressed': isVip(m.from) ? 'true' : 'false',
					onclick: () => toggleVip(m.from),
				}, isVip(m.from) ? '⭐' : '☆') : null),
			recipients(_('À'), m.to),
			recipients('Cc', m.cc),
			recipients(_('Cci'), m.bcc),
			h('div', { class: 'wm-header-line wm-muted' }, formatDate(m.date, true)),
		))

		const warning = securityBanner(m)
		if (warning) detailEl.appendChild(warning)

		// the other messages of the conversation (the replies sent included)
		const thread = h('section', { class: 'wm-thread', hidden: true, 'aria-label': _('Conversation') })
		detailEl.appendChild(thread)
		if (m.conversationId) loadThread(m, thread)

		if (m.meeting) {
			detailEl.appendChild(meetingBanner(m))
		}

		if (state.snoozes.has(m.id)) {
			detailEl.appendChild(h('div', { class: 'wm-snooze-banner' },
				'⏰ ' + _('Reporté : revient dans la boîte de réception {date}', { date: snoozeLabel(state.snoozes.get(m.id)) }) + ' ',
				h('button', { class: 'wm-unsnooze-btn', onclick: () => unsnooze(m) }, _('Remettre dans la boîte de réception maintenant'))))
		}

		const senderEmail = (m.from && m.from.email && !m.from.email.startsWith('/') ? m.from.email : '').toLowerCase()
		const senderDomain = senderEmail.includes('@') ? senderEmail.slice(senderEmail.lastIndexOf('@')) : ''
		if (m.hasRemoteContent && !m.remoteAllowed && !m.remoteTrusted) {
			// « always for this sender »: their next messages show their images at once (as in Outlook)
			const trust = (entry) => async () => {
				try {
					await api('/trusted-images', { method: 'POST', body: { entry } })
					msgCache.clear()
					toast(_('Les images de {who} s\'afficheront désormais directement', { who: entry }))
					openMessage(m.id)
				} catch (e) { toast(e.message, true) }
			}
			detailEl.appendChild(h('div', { class: 'wm-remote-banner' },
				_('Les images distantes ont été bloquées pour protéger votre vie privée.') + ' ',
				h('button', { onclick: () => openMessage(m.id, true) }, _('Afficher les images')),
				senderEmail ? h('button', { class: 'wm-trust-sender', onclick: trust(senderEmail) }, _('Toujours pour {who}', { who: senderEmail })) : null,
				senderDomain ? h('button', { class: 'wm-trust-domain', title: _('Tous les expéditeurs de ce domaine'), onclick: trust(senderDomain) }, _('Toujours pour {who}', { who: senderDomain })) : null))
		}
		if (m.remoteTrusted) {
			detailEl.appendChild(h('div', { class: 'wm-info wm-trusted-banner' },
				_('Images affichées : {who} fait partie de vos expéditeurs de confiance.', { who: senderEmail }) + ' ',
				h('button', { class: 'wm-small', onclick: () => openAccountSettings() }, _('Gérer'))))
		}

		if (m.unsubscribe) detailEl.appendChild(unsubscribeBanner(m, senderEmail))

		if (m.attachments && m.attachments.length) {
			const list = h('ul', { class: 'wm-attachments' })
			const previewable = m.attachments.filter((a) => previewKind(a))
			m.attachments.forEach((a) => {
				const kind = previewKind(a)
				const open = kind ? () => openPreview(previewable, previewable.indexOf(a)) : null
				list.appendChild(h('li', { class: 'wm-attachment' + (kind === 'image' ? ' wm-attachment-image' : '') },
					kind === 'image'
						? h('button', { type: 'button', class: 'wm-attachment-thumb', title: _('Aperçu de {name}', { name: a.name }), onclick: open },
							h('img', { src: attachmentUrl(a, true), alt: '', loading: 'lazy' }))
						: null,
					h('a', { href: attachmentUrl(a), class: 'wm-attachment-name', title: _('Télécharger'), download: a.name }, '📎 ' + a.name),
					h('span', { class: 'wm-muted' }, ' ' + formatSize(a.size) + ' '),
					kind ? h('button', { class: 'wm-small wm-preview-btn', onclick: open }, '👁 ' + _('Aperçu')) : null,
					h('button', { class: 'wm-small', onclick: () => saveAttachment(a) }, _('Enregistrer dans Fichiers')),
					!a.isItem && window.WebmailModules.calendar && (/\.ics$/i.test(a.name || '') || /text\/calendar/i.test(a.contentType || ''))
						? h('button', { class: 'wm-small wm-ics-add', title: _('Les événements de ce fichier dans votre agenda Exchange'), onclick: (e) => addIcsToCalendar(a, e.currentTarget) }, '📅 ' + _('Ajouter à mon agenda'))
						: null,
					a.isItem ? null : h('button', { class: 'wm-small wm-open-nc', title: _('Une copie dans Fichiers, ouverte avec l\'éditeur ou le visionneur de Nextcloud'), onclick: (e) => openInNextcloud(a, e.currentTarget) }, '↗ ' + _('Ouvrir dans Nextcloud'))))
			})
			detailEl.appendChild(list)
			// from now on, those of this sender put into a folder of Files by themselves
			const sender = m.from && m.from.email && !m.from.email.startsWith('/') ? m.from.email : ''
			if (sender && m.attachments.some((a) => !a.isItem && !a.isInline)) {
				const account = state.accounts.find((a) => a.id === state.accountId)
				detailEl.appendChild(h('button', { class: 'wm-small wm-autofile-from', title: _('Les prochaines pièces jointes de {from} rangées dans un dossier de Fichiers', { from: sender }), onclick: () => openAutoFile(account, sender) },
					'📂 ' + _('Ranger celles de cet expéditeur…')))
			}
			if (m.attachments.length > 1) {
				// every attachment (an attached e-mail as an .eml) in one .zip, named after the subject
				const zipQuery = new URLSearchParams({ name: m.subject || _('Pièces jointes') })
				m.attachments.forEach((a) => zipQuery.append('ids[]', a.id))
				detailEl.appendChild(h('div', { class: 'wm-attachments-all' },
					h('a', {
						class: 'button wm-small wm-zip-btn',
						href: OC.generateUrl('/apps/webmail/api/accounts/' + state.accountId + '/attachments/zip') + '?' + zipQuery,
						download: '',
						title: _('Toutes les pièces jointes dans un fichier .zip'),
					}, '⬇\uFE0E ' + _('Tout télécharger (.zip)')),
					m.attachments.filter((a) => !a.isItem).length > 1
						? h('button', { class: 'wm-small', onclick: () => saveAllAttachments(m.attachments.filter((a) => !a.isItem)) }, '💾 ' + _('Tout enregistrer dans Fichiers'))
						: null))
			}
		}

		detailEl.appendChild(bodyFrame(m.body))
		if (role !== 'drafts' && role !== 'outbox') detailEl.appendChild(quickReply(m))
	}

	/**
	 * A few lines under the message, sent without the full form (with the signature,
	 * the delay to undo, and the question about a forgotten attachment, as the form does).
	 * « Plus d'options » opens the full form with what was typed.
	 */
	/** message → what was typed in its quick reply, not sent yet */
	const quickTexts = new Map()

	/**
	 * The fields of a reply template or a quick reply, filled in: {prénom}, {nom}, {destinataire},
	 * {objet}, {date du message}, {aujourd'hui}, {mon nom}. A field not known stays as it is
	 * (to be seen and filled by hand). In HTML, the values are escaped.
	 */
	function fillTemplateFields(text, ctx, html) {
		const person = ctx.person || null
		const label = person ? String(person.name || '').replace(/^"|"$/g, '').trim() : ''
		let first = ''
		let last = ''
		if (label && !label.includes('@')) {
			const words = label.split(/\s+/)
			first = words.length > 1 ? words.slice(0, -1).join(' ') : words[0]
			last = words.length > 1 ? words[words.length - 1] : ''
		} else if (person && person.email) {
			// « jean.dupont@… »: Jean / Dupont
			const parts = person.email.split('@')[0].split(/[._-]+/).filter((x) => /^[a-zà-ÿ]{2,}$/i.test(x))
			const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1).toLowerCase()
			if (parts.length >= 2) { first = cap(parts[0]); last = cap(parts[parts.length - 1]) }
		}
		const day = (d) => d ? new Date(d).toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' }) : ''
		const values = {
			'prénom': first,
			'nom': last,
			'destinataire': label && !label.includes('@') ? label : [first, last].filter(Boolean).join(' '),
			'objet': (ctx.subject || '').replace(/^((re|tr|fw|fwd)\s?:\s*)+/i, ''),
			'date du message': day(ctx.date),
			'aujourd\'hui': day(new Date()),
			'mon nom': ctx.me || '',
		}
		return text.replace(/\{\s*(prénom|prenom|nom|destinataire|objet|date du message|aujourd(?:'|’|&#39;|&apos;|&#x27;)hui|mon nom)\s*\}/gi, (all, key) => {
			const k = key.toLowerCase().replace('prenom', 'prénom').replace(/aujourd.*hui/, 'aujourd\'hui')
			const v = values[k]
			if (!v) return all
			return html ? escapeHtml(v) : v
		})
	}

	/** the user's name, as Nextcloud knows it */
	function myName() {
		try { return (OC.getCurrentUser && OC.getCurrentUser().displayName) || '' } catch (e) { return '' }
	}

	/** « Réponses rapides »: the user's list (kept by the server), the default ones in their language */
	function quickReplyList() {
		let list = []
		try { list = JSON.parse(root.dataset.wmQuickReplies || '[]') } catch (e) { /* the defaults */ }
		const defaults = {
			'Merci, bien reçu.': _('Merci, bien reçu.'),
			'Merci, je regarde et je reviens vers vous rapidement.': _('Merci, je regarde et je reviens vers vous rapidement.'),
			'C\'est noté, merci.': _('C\'est noté, merci.'),
			'OK pour moi.': _('OK pour moi.'),
		}
		return (Array.isArray(list) ? list : []).map((t) => defaults[t] || t)
	}

	function quickReply(m) {
		const sender = (m.replyTo && m.replyTo[0]) || m.from
		const me = ((state.accounts.find((a) => a.id === state.accountId) || {}).email || '').toLowerCase()
		const others = [m.from].concat(m.to || [], m.cc || []).filter((p) => p && p.email && p.email.toLowerCase() !== me)
		const text = h('textarea', {
			name: 'quickReply',
			class: 'wm-quick-text',
			rows: '1',
			placeholder: _('Répondre à {name}…', { name: personShort(sender) || _('l\'expéditeur') }),
			'aria-label': _('Réponse rapide'),
		})
		const all = others.length > 1 ? h('input', { type: 'checkbox', name: 'quickReplyAll' }) : null
		const send = h('button', { type: 'submit', class: 'primary', title: _('Envoyer (Ctrl+Entrée)') }, _('Envoyer'))
		let archiveAfter = false
		const sendArchive = canArchiveMessage(m)
			? h('button', { type: 'button', class: 'wm-send-archive', title: _('Envoyer, puis ranger le message d\'origine dans les archives'), onclick: () => { archiveAfter = true; box.requestSubmit() } }, '🗄 ' + _('Envoyer et archiver'))
			: null
		send.addEventListener('click', () => { archiveAfter = false })
		const box = h('form', {
			class: 'wm-quick-reply',
			onsubmit: async (e) => {
				e.preventDefault()
				const andArchive = archiveAfter
				archiveAfter = false
				const typed = text.value.trim()
				if (!typed) { text.focus(); return }
				const probe = h('div', {}, typed)
				if (mentionsAttachment(probe) && !window.confirm(_('Le message parle d\'une pièce jointe, mais aucun fichier n\'est joint. Envoyer quand même ?'))) return
				const mode = all && all.checked ? 'replyAll' : 'reply'
				const account = state.accounts.find((a) => a.id === state.accountId)
				// from the shared mailbox the message is in, as the full form does
				const mailboxes = shared.accountId === state.accountId ? shared.list : []
				const fromMailbox = mailboxes.find((mb) => (mb.folders || []).some((f) => f.id === m.folderId))
				const html = '<div>' + escapeHtml(typed).replace(/\n/g, '<br>') + '</div>' + signatureBlock(account, defaultSignature(account, 'reply'))
				const fd = new FormData()
				Object.entries({
					mode, to: '', cc: '', bcc: '',
					subject: /^(re|tr|fw|fwd)\s?:/i.test(m.subject || '') ? m.subject : _('RE : ') + (m.subject || ''),
					bodyHtml: html, importance: 'Normal', referenceId: m.id, draftId: '', from: fromMailbox ? fromMailbox.email : '',
				}).forEach(([k, v]) => fd.append(k, v))
				text.value = ''
				quickTexts.delete(msgKey(m.id))
				box.classList.remove('open')
				const delay = undoDelay()
				if (delay && !await undoCountdown(delay)) {
					text.value = typed
					box.classList.add('open')
					if (box.isConnected) text.focus()
					toast(_('Envoi annulé'))
					return
				}
				send.disabled = true
				try {
					const accountId = state.accountId
					await api('/accounts/' + accountId + '/send', { method: 'POST', body: fd })
					threadCache.clear()
					rememberRecipients(personLabel(sender))
					const archived = andArchive && await archiveAnswered(accountId, m.id)
					toast(archived ? _('Message envoyé, et celui d\'origine archivé') : _('Message envoyé'))
					if (archived && state.current && state.current.id === m.id) { state.selectedId = null; renderEmptyDetail() }
					if (folderRole() === 'sentitems') setTimeout(() => loadMessages(true), 1500)
				} catch (err) {
					toast(err.message, true)
					// nothing lost: the text is put back (in the message shown, if it is still this one)
					text.value = typed
					box.classList.add('open')
				} finally {
					send.disabled = false
				}
			},
		},
		text,
		h('div', { class: 'wm-quick-actions' },
			send,
			sendArchive,
			all ? h('label', { class: 'wm-radio' }, all, ' ' + _('Répondre à tous')) : null,
			h('button', {
				type: 'button',
				class: 'wm-quick-more',
				onclick: () => { quickTexts.delete(msgKey(m.id)); openCompose(all && all.checked ? 'replyAll' : 'reply', m, { body: text.value }) },
			}, _('Plus d\'options…'))))
		text.addEventListener('focus', () => box.classList.add('open'))
		text.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); box.requestSubmit() }
		})
		// « Réponses rapides »: one click puts it in the reply, to change or send
		const chips = quickReplyList()
		if (chips.length) {
			box.prepend(h('div', { class: 'wm-quick-chips', role: 'group', 'aria-label': _('Réponses rapides') }, chips.map((t) => h('button', {
				type: 'button',
				class: 'wm-quick-chip',
				title: _('Mettre ce texte dans la réponse (à modifier avant d\'envoyer si besoin)'),
				onclick: () => {
					const current = text.value.trim()
					const filled = fillTemplateFields(t, { person: sender, subject: m.subject, date: m.date, me: myName() }, false)
					text.value = current ? current + '\n' + filled : filled
					quickTexts.set(msgKey(m.id), text.value)
					box.classList.add('open')
					text.focus()
					text.setSelectionRange(text.value.length, text.value.length)
				},
			}, t))))
		}
		// what was typed survives a redraw of the message (images shown, flag…)
		const kept = quickTexts.get(msgKey(m.id))
		if (kept) { text.value = kept; box.classList.add('open') }
		text.addEventListener('input', () => { if (text.value) quickTexts.set(msgKey(m.id), text.value); else quickTexts.delete(msgKey(m.id)) })
		return box
	}

	const threadCache = new Map()

	/**
	 * The conversation of a message: every message of it, oldest first, the
	 * one read marked; another one opens in place (its text below it).
	 */
	async function loadThread(m, box) {
		let items = threadCache.get(m.conversationId)
		if (!items) {
			try {
				items = (await api('/accounts/' + state.accountId + '/conversation', { query: { conversationId: m.conversationId } })).items
			} catch (e) { return } // no conversation: the message alone, as before
			threadCache.set(m.conversationId, items)
			setTimeout(() => threadCache.delete(m.conversationId), 60000)
		}
		if (!box.isConnected || !state.current || state.current.id !== m.id || items.length < 2) return
		const others = items.filter((x) => x.id !== m.id).length
		const list = h('ol', { class: 'wm-thread-list' })
		const toggle = h('button', {
			type: 'button',
			class: 'wm-thread-toggle',
			'aria-expanded': 'false',
			onclick: () => {
				const open = list.hidden
				list.hidden = !open
				toggle.setAttribute('aria-expanded', String(open))
				toggle.textContent = (open ? '▾ ' : '▸ ') + _('Conversation : {count} messages', { count: items.length })
				try { localStorage.setItem('webmail.threadOpen', open ? '1' : '0') } catch (e) { /* ignore */ }
			},
		}, '▸ ' + _('Conversation : {count} messages', { count: items.length }))
		items.forEach((x) => {
			const own = state.folders.find((f) => f.id === x.folderId)
			const isThis = x.id === m.id
			const body = h('div', { class: 'wm-thread-body', hidden: true })
			const row = h('li', { class: 'wm-thread-item' + (isThis ? ' current' : '') + (x.isRead ? '' : ' unread'), dataset: { id: x.id } },
				h('button', {
					type: 'button',
					class: 'wm-thread-head',
					disabled: isThis,
					'aria-expanded': 'false',
					onclick: async (e) => {
						const btn = e.currentTarget
						if (!body.hidden) { body.hidden = true; btn.setAttribute('aria-expanded', 'false'); return }
						body.hidden = false
						btn.setAttribute('aria-expanded', 'true')
						if (body.dataset.loaded) return
						body.appendChild(h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading-small' })))
						try {
							const full = await api('/accounts/' + state.accountId + '/message', { query: { itemId: x.id } })
							x.isRead = true
							row.classList.remove('unread')
							markReadLocally(x.id)
							clear(body)
							body.dataset.loaded = '1'
							body.append(
								h('div', { class: 'wm-thread-actions' },
									h('button', { type: 'button', class: 'wm-small', onclick: () => openMessage(x.id) }, _('Ouvrir ce message')),
									h('button', { type: 'button', class: 'wm-small', onclick: () => openCompose('reply', full) }, '↩ ' + _('Répondre'))),
								bodyFrame(full.body))
						} catch (err) {
							clear(body)
							body.appendChild(h('div', { class: 'wm-form-error' }, err.message))
						}
					},
				},
				h('span', { class: 'wm-thread-from' }, personShort(x.from) || x.displayTo || _('(expéditeur inconnu)')),
				(() => {
					const tags = [own && own.id !== m.folderId ? own.name : null, isThis ? _('ce message') : null].filter(Boolean)
					return tags.length ? h('span', { class: 'wm-thread-folder' }, tags.join(' · ')) : h('span')
				})(),
				h('span', { class: 'wm-thread-date' }, formatDate(x.date)),
				h('span', { class: 'wm-thread-preview' }, x.preview || '')),
				body)
			list.appendChild(row)
		})
		let open = false
		try { open = localStorage.getItem('webmail.threadOpen') === '1' } catch (e) { /* ignore */ }
		list.hidden = !open
		toggle.setAttribute('aria-expanded', String(open))
		toggle.textContent = (open ? '▾ ' : '▸ ') + _('Conversation : {count} messages', { count: items.length })
		toggle.title = others > 1
			? _('{count} autres messages de cette conversation, réponses envoyées comprises', { count: others })
			: _('{count} autre message de cette conversation, réponses envoyées comprises', { count: others })
		clear(box)
		box.append(toggle, list)
		box.hidden = false
	}

	/**
	 * A mailto: address (RFC 6068) as what a new message is filled with:
	 * « mailto:a@x.fr,b@x.fr?cc=c@x.fr&subject=Devis&body=Bonjour ».
	 */
	function parseMailto(uri) {
		const out = { to: '', cc: '', bcc: '', subject: '', body: '' }
		const m = /^mailto:([^?]*)(?:\?(.*))?$/is.exec(String(uri || '').trim())
		if (!m) return out
		const decode = (v) => { try { return decodeURIComponent(v.replace(/\+/g, '%20')) } catch (e) { return v } }
		const list = (v) => decode(v).split(/[,;]/).map((x) => x.trim()).filter(Boolean)
		const to = list(m[1])
		const cc = []
		const bcc = []
		;(m[2] || '').split('&').forEach((pair) => {
			const i = pair.indexOf('=')
			if (i < 1) return
			const key = pair.slice(0, i).toLowerCase()
			const value = pair.slice(i + 1)
			if (key === 'to') to.push(...list(value))
			else if (key === 'cc') cc.push(...list(value))
			else if (key === 'bcc') bcc.push(...list(value))
			else if (key === 'subject') out.subject = decode(value)
			else if (key === 'body') out.body = decode(value)
		})
		const field = (xs) => (xs.length ? xs.join(', ') + ', ' : '')
		out.to = field(to)
		out.cc = field(cc)
		out.bcc = field(bcc)
		return out
	}

	/**
	 * What to be wary of in a message: a sender borrowing the name of a colleague from outside,
	 * links leading elsewhere than the address they show (the server finds them).
	 */
	/**
	 * The Assistant of Nextcloud on the message open: its answer in a panel above the text
	 * (the AI may take a while: asked again every few seconds, for 3 minutes at most).
	 */
	async function assistantRun(m, kind, instructions) {
		const old = detailEl.querySelector('.wm-assistant-panel')
		if (old) old.remove()
		const titles = { summary: _('Résumé'), reply: _('Réponse proposée'), translate: _('Traduction') }
		const content = h('div', { class: 'wm-assistant-output' }, h('span', { class: 'icon-loading-small' }), ' ' + _('L\'Assistant travaille…'))
		const actions = h('div', { class: 'wm-assistant-actions' })
		const panel = h('section', { class: 'wm-assistant-panel', 'aria-live': 'polite', dataset: { kind } },
			h('div', { class: 'wm-assistant-head' },
				h('strong', {}, '✨ ' + titles[kind]),
				h('span', { class: 'wm-muted' }, _('par l\'Assistant de Nextcloud : à vérifier')),
				h('button', { type: 'button', class: 'wm-icon-btn', 'aria-label': _('Fermer'), onclick: () => panel.remove() }, '✕')),
			content, actions)
		const anchor = detailEl.querySelector('.wm-message-header')
		if (anchor) anchor.after(panel); else detailEl.prepend(panel)
		const lang = (document.documentElement.lang || 'fr').slice(0, 2)
		let taskId
		try {
			taskId = (await api('/accounts/' + state.accountId + '/assistant', { method: 'POST', body: { itemId: m.id, kind, instructions: instructions || '', language: kind === 'translate' ? lang : '' } })).taskId
		} catch (e) { clear(content); content.textContent = e.message; return }
		const until = Date.now() + 3 * 60000
		while (panel.isConnected) {
			let r
			try { r = await api('/assistant/' + taskId) } catch (e) { clear(content); content.textContent = e.message; return }
			if (r.status === 'done') {
				clear(content)
				r.output.split(/\n{2,}/).forEach((p) => content.appendChild(h('p', {}, p)))
				clear(actions)
				actions.append(h('button', { type: 'button', class: 'wm-small', onclick: async () => {
					try { await navigator.clipboard.writeText(r.output); toast(_('Copié')) } catch (e) { toast(_('Copie impossible'), true) }
				} }, '📋 ' + _('Copier')))
				if (kind === 'reply') {
					const hint = h('input', { type: 'text', class: 'wm-assistant-hint', placeholder: _('Consigne, par exemple : accepter, proposer mardi') })
					actions.prepend(h('button', { type: 'button', class: 'primary wm-small wm-assistant-use', onclick: () => openCompose('reply', m, { body: r.output }) }, '↩ ' + _('Répondre avec ce texte')))
					actions.append(hint, h('button', { type: 'button', class: 'wm-small', onclick: () => assistantRun(m, 'reply', hint.value.trim()) }, '↻ ' + _('Autre proposition')))
				}
				return
			}
			if (r.status === 'failed') { clear(content); content.textContent = _('L\'Assistant n\'a pas pu répondre : {error}', { error: r.error || '?' }); return }
			if (Date.now() > until) { clear(content); content.textContent = _('L\'Assistant met trop de temps à répondre : réessayez plus tard.'); return }
			await new Promise((resolve) => setTimeout(resolve, 2000))
		}
	}

	function securityBanner(m) {
		const s = m.security
		if (!s || (!s.impersonates && !(s.deceptiveLinks || []).length)) return null
		const lines = []
		if (s.impersonates) {
			lines.push(h('p', {}, h('strong', {}, '⚠️ ' + _('Usurpation possible')), ' — ',
				_('Ce message se présente comme venant de {name}, mais il est envoyé depuis une adresse extérieure ({email}). Ne répondez pas à une demande de paiement, de mot de passe ou de document sans vérifier auprès de la personne par un autre moyen.', { name: s.impersonates, email: (m.from && m.from.email) || '' })))
		}
		const links = s.deceptiveLinks || []
		if (links.length) {
			lines.push(h('p', {}, h('strong', {}, '⚠️ ' + (links.length > 1 ? _('{count} liens trompeurs', { count: links.length }) : _('Lien trompeur'))), ' — ',
				_('Le texte affiche une adresse, mais le lien mène vers un autre site :')),
			h('ul', {}, links.slice(0, 5).map((l) => h('li', {}, h('span', { class: 'wm-shown' }, l.shown), ' → ', h('strong', {}, l.real)))))
		}
		return h('div', { class: 'wm-security-banner' + (s.impersonates ? ' danger' : ''), role: 'alert' }, ...lines)
	}

	/** The (already cleaned) HTML of a message in a sandboxed frame, as tall as its content. */
	function bodyFrame(html) {
		const frame = h('iframe', {
			class: 'wm-body-frame',
			title: _('Contenu du message'),
			// no allow-scripts: nothing in the mail can run. allow-same-origin
			// is needed only to measure the content height from here.
			sandbox: 'allow-same-origin allow-popups allow-popups-to-escape-sandbox',
			referrerpolicy: 'no-referrer',
		})
		frame.srcdoc = '<!DOCTYPE html><html><head><meta charset="utf-8"><base target="_blank">'
			+ '<style>html,body{margin:0;padding:0;background:#fff;color:#222;font-family:-apple-system,"Segoe UI",Roboto,Calibri,Arial,sans-serif;font-size:14px;line-height:1.45;overflow-wrap:anywhere}'
			+ 'body{padding:4px 2px}img{max-width:100%;height:auto}table{max-width:100%}pre{white-space:pre-wrap}blockquote{margin:0 0 0 8px;padding-left:8px;border-left:2px solid #ccc}'
			// (a link leading elsewhere than the address it shows: framed, its destination on hover)
			+ 'a[data-wm-deceptive]{outline:2px solid #e9a400;outline-offset:1px;border-radius:2px}a[data-wm-deceptive]::after{content:" ⚠";color:#b36b00}</style>'
			+ '</head><body>' + html + '</body></html>'
		const resize = () => {
			try {
				const doc = frame.contentDocument
				if (doc && doc.documentElement) {
					frame.style.height = Math.max(200, doc.documentElement.scrollHeight + 20) + 'px'
				}
			} catch (e) { /* ignore */ }
		}
		// set up once the text is there, without waiting for its pictures: « load » only comes
		// once every image has been fetched, which can take seconds (the frame stayed small meanwhile)
		let ready = false
		const setUp = () => {
			if (ready) return true
			let doc
			try { doc = frame.contentDocument } catch (e) { return true }
			// (the empty page of a frame not yet filled does not count)
			if (!doc || doc.URL !== 'about:srcdoc' || doc.readyState === 'loading' || !doc.body) return false
			ready = true
			resize()
			// an e-mail address in the message: a new message here, not another program
			doc.addEventListener('click', (e) => {
				const a = e.target.closest && e.target.closest('a[href]')
				if (!a || !/^mailto:/i.test(a.getAttribute('href'))) return
				e.preventDefault()
				openCompose('new', null, parseMailto(a.getAttribute('href')))
			})
			// then as tall as the content each time it changes (pictures arriving, fonts, width)
			if (window.ResizeObserver) {
				new ResizeObserver(() => resize()).observe(doc.body)
			}
			doc.querySelectorAll('img').forEach((img) => img.addEventListener('load', resize))
			return true
		}
		const poll = (tries) => {
			if (setUp() || tries <= 0) return
			setTimeout(() => poll(tries - 1), 30)
		}
		frame.addEventListener('load', () => {
			setUp()
			resize()
			setTimeout(resize, 500)
		})
		// (from its insertion in the page: the frame fills only once it is there)
		requestAnimationFrame(() => poll(300))
		return h('div', { class: 'wm-body' }, frame)
	}

	/**
	 * The sender of a message in « Contacts » (the default address book), unless an
	 * own contact already has this address.
	 */
	async function addSenderToContacts(person, button) {
		const email = person.email.trim().toLowerCase()
		button.disabled = true
		try {
			const found = await api('/accounts/' + state.accountId + '/contacts', { query: { q: email, book: 'contacts', offset: 0, limit: 20 } })
			const known = (found.items || []).find((c) => [c.email].concat(c.emails || []).filter(Boolean).some((x) => x.toLowerCase() === email))
			if (known) { toast(_('{name} est déjà dans vos contacts', { name: known.displayName || email })); return }
			// « Jean Dupont » → first name and last name; an address alone stays the display name
			const name = (person.name || '').replace(/^"|"$/g, '').trim()
			const words = name && name.toLowerCase() !== email ? name.split(/\s+/) : []
			const contact = {
				displayName: name || email,
				givenName: words.length > 1 ? words.slice(0, -1).join(' ') : '',
				surname: words.length > 1 ? words[words.length - 1] : '',
				emails: [email],
			}
			await api('/accounts/' + state.accountId + '/contacts', { method: 'POST', body: { contact, book: 'contacts' } })
			toast(_('{name} ajouté à vos contacts', { name: contact.displayName }))
		} catch (e) {
			toast(e.message, true)
		} finally {
			button.disabled = false
		}
	}

	/** Print a message: its headers and its (already cleaned) content, in a page of its own. */
	/**
	 * The Internet headers of a message, read for a person: did the receiving server authenticate
	 * the sender (SPF, DKIM, DMARC), through which servers did it come, then every header (to copy for support).
	 */
	async function showHeaders(m) {
		if (document.querySelector('.wm-overlay')) return
		const opener = document.activeElement
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); if (opener && opener.isConnected) opener.focus() }
		const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() } }
		document.addEventListener('keydown', onKey, true)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const body = h('div', { class: 'wm-headers-body' }, h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading' })))
		const closeBtn = h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')
		overlay.appendChild(h('div', { class: 'wm-modal wm-headers', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('En-têtes Internet') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, _('En-têtes Internet')), closeBtn), body))
		document.body.appendChild(overlay)
		closeBtn.focus()
		let r
		try {
			r = await api('/accounts/' + state.accountId + '/message/headers', { query: { itemId: m.id } })
		} catch (e) {
			clear(body)
			body.appendChild(h('p', { class: 'wm-form-error' }, e.message))
			return
		}
		clear(body)
		if (!r.headers.length) {
			body.appendChild(h('p', {}, _('Ce message n\'a pas d\'en-têtes Internet : il a été écrit dans cette boîte (brouillon, message envoyé…).')))
			return
		}
		// the checks of the receiving server
		const LABELS = { pass: _('réussi'), fail: _('échoué'), softfail: _('douteux'), neutral: _('neutre'), none: _('absent'), temperror: _('erreur'), permerror: _('erreur') }
		const checks = [['spf', 'SPF', _('Le serveur d\'envoi est autorisé par le domaine de l\'expéditeur')],
			['dkim', 'DKIM', _('Le message est signé par le domaine et n\'a pas été modifié en route')],
			['dmarc', 'DMARC', _('L\'adresse affichée dans « De » correspond au domaine vérifié')]]
		const failed = checks.some(([k]) => ['fail', 'softfail', 'permerror'].includes(r.auth[k]))
		body.appendChild(h('div', { class: 'wm-auth-checks' }, checks.map(([k, name, help]) => {
			const v = r.auth[k]
			const cls = v === 'pass' ? 'pass' : (['fail', 'softfail', 'permerror'].includes(v) ? 'fail' : 'unknown')
			return h('span', { class: 'wm-auth wm-auth-' + cls, dataset: { check: k }, title: help },
				(cls === 'pass' ? '✔ ' : cls === 'fail' ? '✖ ' : '? ') + name + ' : ' + (v ? (LABELS[v] || v) : _('non vérifié')))
		})))
		if (failed) {
			body.appendChild(h('p', { class: 'wm-auth-warning', role: 'alert' }, '⚠ ' + _('L\'expéditeur n\'a pas pu être authentifié : ce message peut être une usurpation. Méfiez-vous de ses liens et de ses pièces jointes.')))
		}
		// the way of the message, with the time taken by each step
		if (r.hops.length) {
			let prev = null
			body.appendChild(h('h3', {}, _('Trajet du message')))
			body.appendChild(h('ol', { class: 'wm-hops' }, r.hops.map((hop) => {
				const t = hop.date ? new Date(hop.date) : null
				const delay = t && prev ? Math.round((t - prev) / 1000) : null
				if (t) prev = t
				return h('li', {},
					h('span', { class: 'wm-hop-servers' }, (hop.from || '?') + ' → ' + (hop.by || '?')),
					t ? h('span', { class: 'wm-hop-date' }, ' · ' + t.toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'medium' })) : null,
					delay !== null && delay >= 0 ? h('span', { class: 'wm-hop-delay' + (delay > 300 ? ' slow' : '') }, ' (+' + _('{n} s', { n: delay }) + ')') : null)
			})))
		}
		const copy = h('button', {
			type: 'button',
			class: 'wm-headers-copy',
			onclick: async () => {
				try {
					await navigator.clipboard.writeText(r.raw)
					toast(_('En-têtes copiés'))
				} catch (e) { toast(_('Copie impossible : sélectionnez le texte et copiez-le'), true) }
			},
		}, '📋 ' + _('Copier les en-têtes'))
		body.appendChild(h('details', { class: 'wm-headers-all' },
			h('summary', {}, _('Tous les en-têtes ({n})', { n: r.headers.length })),
			h('table', {}, h('tbody', {}, r.headers.map((x) => h('tr', {}, h('th', {}, x.name), h('td', {}, x.value)))))))
		body.appendChild(h('div', { class: 'wm-compose-actions' }, copy))
	}

	function printMessage(m) {
		const w = window.open('', '_blank')
		if (!w) { toast(_('Le navigateur a bloqué la fenêtre d\'impression'), true); return }
		const line = (label, value) => value ? '<tr><th>' + escapeHtml(label) + '</th><td>' + escapeHtml(value) + '</td></tr>' : ''
		const people = (list) => (list || []).map(personLabel).join(', ')
		w.document.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>' + escapeHtml(m.subject || _('Message')) + '</title>'
			+ '<style>body{font-family:Calibri,Arial,sans-serif;font-size:11pt;margin:24px;color:#000}h1{font-size:16pt;margin:0 0 8px}'
			+ 'table{border-collapse:collapse;margin-bottom:12px}th{text-align:left;padding:2px 12px 2px 0;color:#555;font-weight:normal;vertical-align:top}'
			+ 'hr{border:0;border-top:1px solid #999;margin:12px 0}img{max-width:100%}</style></head><body>'
			+ '<h1>' + escapeHtml(m.subject || _('(sans objet)')) + '</h1><table>'
			+ line(_('De'), personLabel(m.from)) + line(_('À'), people(m.to)) + line('Cc', people(m.cc)) + line(_('Date'), formatDate(m.date, true))
			+ line(_('Pièces jointes'), (m.attachments || []).map((a) => a.name).join(', '))
			+ '</table><hr>' + (m.body || '') + '</body></html>')
		w.document.close()
		w.focus()
		setTimeout(() => w.print(), 300)
	}

	function formatRange(start, end, allDay) {
		if (!start) return ''
		const s = new Date(start)
		const e = new Date(end || start)
		const day = (d) => d.toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
		const time = (d) => d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
		if (allDay) {
			const last = new Date(e.getTime() - 86400000)
			return last > s ? _('du {start} au {end}', { start: day(s), end: day(last) }) : _('{date} (journée entière)', { date: day(s) })
		}
		if (s.toDateString() === e.toDateString()) return day(s) + ', ' + time(s) + ' – ' + time(e)
		return day(s) + ' ' + time(s) + ' – ' + day(e) + ' ' + time(e)
	}

	const RESPONSE_LABELS = () => ({ Accept: _('Vous avez accepté'), Tentative: _('Vous avez répondu « provisoire »'), Decline: _('Vous avez refusé'), Organizer: _('Vous êtes l\'organisateur') })

	/** What a colleague (name) answered, for their delegate. */
	const DELEGATE_RESPONSE = (name) => ({ Accept: _('{name} a accepté', { name }), Tentative: _('{name} a répondu « provisoire »', { name }), Decline: _('{name} a refusé', { name }) })

	function meetingBanner(m) {
		const info = m.meeting
		// copy of a colleague's invitation received as their delegate
		const principal = info.onBehalfOf ? (info.onBehalfOf.name || info.onBehalfOf.email) : null
		const responseLine = principal
			? (DELEGATE_RESPONSE(principal)[info.response] || null)
			: RESPONSE_LABELS()[info.response]
		const box = h('div', { class: 'wm-meeting' + (info.cancelled ? ' cancelled' : '') + (principal ? ' delegate' : '') },
			h('div', { class: 'wm-meeting-title' }, info.cancelled ? '❌ ' + _('Réunion annulée')
				: '📅 ' + (principal ? _('Invitation reçue pour {name} (vous êtes son délégué)', { name: principal }) : _('Invitation à une réunion'))),
			h('div', {}, (() => { const r = formatRange(info.start, info.end, info.allDay); return r.charAt(0).toUpperCase() + r.slice(1) })()),
			info.location ? h('div', { class: 'wm-muted' }, '📍 ' + info.location) : null,
			responseLine ? h('div', { class: 'wm-muted' }, responseLine) : null)
		if (!info.cancelled) {
			const answer = async (response, label) => {
				if (principal && !window.confirm(_('Répondre « {answer} » au nom de {name} ? L\'organisateur recevra la réponse de votre part, au nom de {name}.', { answer: label, name: principal }))) return
				try {
					await api('/accounts/' + state.accountId + '/calendar/respond', { method: 'POST', body: { eventId: m.id, response } })
					toast(principal ? _('Réponse envoyée au nom de {name} : {answer}', { name: principal, answer: label }) : _('Réponse envoyée : {answer}', { answer: label }))
					// Exchange files the processed invitation in "Deleted Items"
					removeFromList([m.id])
					loadFolders()
				} catch (e) { toast(e.message, true) }
			}
			box.appendChild(h('div', { class: 'wm-meeting-actions' },
				principal ? h('span', { class: 'wm-muted' }, _('Répondre au nom de {name} :', { name: principal })) : null,
				h('button', { class: 'primary', onclick: () => answer('accept', _('accepté')) }, '✓ ' + _('Accepter')),
				h('button', { onclick: () => answer('tentative', _('provisoire')) }, '? ' + _('Provisoire')),
				h('button', { class: 'wm-danger', onclick: () => answer('decline', _('refusé')) }, '✗ ' + _('Refuser'))))
		}
		return box
	}

	async function markUnread(m) {
		updateListItem(m.id, { isRead: false })
		const cached = msgCache.get(msgKey(m.id))
		if (cached) cached.isRead = false
		const f = currentFolder()
		if (f) { f.unread++; renderNav() }
		state.selectedId = null
		markSelected(null)
		renderEmptyDetail()
		setView('list')
		try {
			await api('/accounts/' + state.accountId + '/flags', { method: 'POST', body: { itemIds: [m.id], flag: 'read', value: false } })
		} catch (e) {
			updateListItem(m.id, { isRead: true })
			if (f && f.unread > 0) { f.unread--; renderNav() }
			toast(e.message, true)
		}
	}

	/**
	 * Take messages out of the list at once. When the open message goes, the
	 * next one opens (like Outlook) on a large screen.
	 * @return {function} undo
	 */
	function removeFromList(ids) {
		const before = { messages: state.messages.slice(), total: state.total, selectedId: state.selectedId }
		const i = state.messages.findIndex((m) => m.id === state.selectedId)
		state.messages = state.messages.filter((m) => !ids.includes(m.id))
		ids.forEach((id) => noteEdit(id, { gone: true }))
		state.total = Math.max(0, state.total - ids.length)
		ids.forEach((id) => msgCache.delete(msgKey(id)))
		renderList(false)
		saveListCache()
		if (ids.includes(state.selectedId)) {
			const next = !isMobile() && i >= 0 ? (state.messages[i] || state.messages[i - 1]) : null
			if (next) {
				openMessage(next.id)
			} else {
				state.selectedId = null
				renderEmptyDetail()
				setView('list')
			}
		}
		return () => {
			state.messages = before.messages
			ids.forEach((id) => noteEdit(id, { gone: false }))
			state.total = before.total
			renderList(false)
			saveListCache()
			if (before.selectedId && ids.includes(before.selectedId)) openMessage(before.selectedId)
		}
	}

	/**
	 * « Courrier indésirable » (blocks the sender), or in that folder « Pas
	 * indésirable » (trusts the sender, back to the inbox), like Outlook.
	 */
	function junkButton(ids, role, getIds) {
		if (role === 'sentitems' || role === 'drafts' || role === 'deleteditems') return null
		const notJunk = role === 'junkemail'
		return h('button', {
			type: 'button',
			class: 'wm-junk-btn' + (getIds ? ' wm-small' : ''),
			title: notJunk ? _('Remettre dans la boîte de réception et faire confiance à l\'expéditeur') : _('Déplacer dans « Courrier indésirable » et bloquer l\'expéditeur'),
			onclick: () => markJunk(getIds ? getIds() : ids, !notJunk),
		}, notJunk ? '✔ ' + _('Pas indésirable') : '⛔ ' + _('Indésirable'))
	}

	async function markJunk(ids, junk) {
		ids.forEach((id) => state.checked.delete(id))
		const undo = removeFromList(ids)
		try {
			await api('/accounts/' + state.accountId + '/junk', { method: 'POST', body: { itemIds: ids, junk } })
			const count = ids.length
			toast(junk
				? (count > 1 ? _('{count} messages dans « Courrier indésirable » ; leurs expéditeurs sont bloqués', { count }) : _('Message dans « Courrier indésirable » ; l\'expéditeur est bloqué'))
				: (count > 1 ? _('{count} messages remis dans la boîte de réception ; leurs expéditeurs sont considérés comme fiables', { count }) : _('Message remis dans la boîte de réception ; l\'expéditeur est considéré comme fiable')))
			state.folders.filter((f) => f.role === (junk ? 'junkemail' : 'inbox')).forEach((f) => listCache.delete(state.accountId + '|' + f.id))
			loadFolders()
		} catch (e) {
			undo()
			toast(e.message, true)
		}
	}

	/** « demain à 08:00 », « lun. 16 nov. à 08:00 »: when a message put aside comes back. */
	function snoozeLabel(until) {
		const d = new Date(until)
		if (isNaN(d)) return ''
		const now = new Date()
		const day = (n) => ymdLocal(new Date(now.getFullYear(), now.getMonth(), now.getDate() + n))
		const time = d.toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' })
		if (ymdLocal(d) === day(0)) return _('aujourd\'hui à {time}', { time })
		if (ymdLocal(d) === day(1)) return _('demain à {time}', { time })
		return _('{day} à {time}', { day: d.toLocaleDateString(locale(), { weekday: 'short', day: 'numeric', month: 'short' }), time })
	}

	/** The times offered, as Outlook and Gmail do: later today, tomorrow morning, this weekend, next week. */
	function snoozeChoices() {
		const now = new Date()
		const at = (days, hour) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days, hour, 0, 0)
		const wd = now.getDay() // 0 = Sunday
		return [
			now.getHours() < 17 ? ['today', _('Plus tard aujourd\'hui'), at(0, 18)] : null,
			['tomorrow', _('Demain matin'), at(1, 8)],
			wd >= 1 && wd <= 4 ? ['weekend', _('Ce week-end'), at(6 - wd, 9)] : null,
			['nextweek', _('La semaine prochaine'), at(((8 - wd) % 7) || 7, 8)],
		].filter(Boolean)
	}

	function snoozeMenu(anchor, m) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const menu = h('div', { class: 'wm-cat-menu wm-flag-menu wm-snooze-menu', role: 'menu', 'aria-label': _('Reporter') })
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true); if (anchor.isConnected) anchor.focus() }
		const outside = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close() }
		const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', esc, true)
		const pick = (date) => { close(); snooze(m, date) }
		menu.appendChild(h('div', { class: 'wm-cat-title' }, _('Reporter jusqu\'à…')))
		snoozeChoices().forEach(([key, label, date]) => menu.appendChild(h('button', {
			type: 'button', role: 'menuitem', class: 'wm-flag-choice', dataset: { choice: key }, onclick: () => pick(date),
		}, h('span', {}, label), h('span', { class: 'wm-muted' }, snoozeLabel(date.toISOString())))))
		const pad = (n) => String(n).padStart(2, '0')
		const local = (d) => ymdLocal(d) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes())
		const tomorrow = new Date(Date.now() + 86400000)
		tomorrow.setHours(8, 0, 0, 0)
		const input = h('input', { type: 'datetime-local', name: 'snoozeUntil', 'aria-label': _('Date et heure'), min: local(new Date()), value: local(tomorrow) })
		menu.appendChild(h('form', {
			class: 'wm-flag-custom',
			onsubmit: (e) => { e.preventDefault(); const d = new Date(input.value); if (!isNaN(d)) pick(d) },
		}, input, h('button', { type: 'submit', class: 'primary' }, _('OK'))))
		document.body.appendChild(menu)
		const r = anchor.getBoundingClientRect()
		menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px'
		menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		const first = menu.querySelector('button')
		if (first) first.focus()
	}

	/** « Répondre plus tard »: the time of the reminder (in the bell, if no answer was sent meanwhile). */
	function replyLaterMenu(anchor, m) {
		document.querySelectorAll('.wm-cat-menu').forEach((x) => x.remove())
		const menu = h('div', { class: 'wm-cat-menu wm-flag-menu wm-reply-later-menu', role: 'menu', 'aria-label': _('Répondre plus tard') })
		const close = () => { menu.remove(); document.removeEventListener('mousedown', outside, true); document.removeEventListener('keydown', esc, true); if (anchor.isConnected) anchor.focus() }
		const outside = (e) => { if (!menu.contains(e.target) && e.target !== anchor) close() }
		const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close() } }
		document.addEventListener('mousedown', outside, true)
		document.addEventListener('keydown', esc, true)
		const pick = (date) => { close(); replyLater(m, date) }
		menu.appendChild(h('div', { class: 'wm-cat-title' }, _('Me rappeler d\'y répondre…')))
		snoozeChoices().forEach(([key, label, date]) => menu.appendChild(h('button', {
			type: 'button', role: 'menuitem', class: 'wm-flag-choice', dataset: { choice: key }, onclick: () => pick(date),
		}, h('span', {}, label), h('span', { class: 'wm-muted' }, snoozeLabel(date.toISOString())))))
		const pad = (n) => String(n).padStart(2, '0')
		const local = (d) => ymdLocal(d) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes())
		const tomorrow = new Date(Date.now() + 86400000)
		tomorrow.setHours(9, 0, 0, 0)
		const input = h('input', { type: 'datetime-local', name: 'replyLaterAt', 'aria-label': _('Date et heure'), min: local(new Date()), value: local(tomorrow) })
		menu.appendChild(h('form', {
			class: 'wm-flag-custom',
			onsubmit: (e) => { e.preventDefault(); const d = new Date(input.value); if (!isNaN(d)) pick(d) },
		}, input, h('button', { type: 'submit', class: 'primary' }, _('OK'))))
		document.body.appendChild(menu)
		const r = anchor.getBoundingClientRect()
		menu.style.top = Math.min(r.bottom + 4, window.innerHeight - menu.offsetHeight - 8) + 'px'
		menu.style.left = Math.max(8, Math.min(r.left, window.innerWidth - menu.offsetWidth - 8)) + 'px'
		const first = menu.querySelector('button')
		if (first) first.focus()
	}
	async function replyLater(m, date) {
		try {
			await api('/accounts/' + state.accountId + '/reply-later', { method: 'POST', body: { itemId: m.id, until: date.toISOString() } })
			toast(_('Sans réponse d\'ici {date}, Nextcloud vous le rappellera (« À répondre » dans « Aujourd\'hui »)', { date: snoozeLabel(date.toISOString()) }))
		} catch (e) { toast(e.message, true) }
	}

	/** The message leaves the list now, for « Reportés », and comes back to the inbox (unread) at the time chosen. */
	async function snooze(m, date) {
		const undo = removeFromList([m.id])
		try {
			const r = await api('/accounts/' + state.accountId + '/snooze', { method: 'POST', body: { itemIds: [m.id], until: date.toISOString() } })
			state.snoozes.delete(m.id)
			r.ids.forEach((id) => state.snoozes.set(id, r.until))
			toast(_('Message reporté : il reviendra {date}', { date: snoozeLabel(r.until) }))
			loadFolders()
		} catch (e) {
			undo()
			toast(e.message, true)
		}
	}

	async function unsnooze(m) {
		const undo = removeFromList([m.id])
		try {
			await api('/accounts/' + state.accountId + '/snooze/back', { method: 'POST', body: { itemId: m.id } })
			state.snoozes.delete(m.id)
			msgCache.delete(msgKey(m.id))
			toast(_('Message remis dans la boîte de réception'))
			const inbox = state.folders.find((f) => f.role === 'inbox')
			if (inbox) listCache.delete(state.accountId + '|' + inbox.id)
			loadFolders()
		} catch (e) {
			undo()
			toast(e.message, true)
		}
	}

	/**
	 * « Annuler » after a move or a delete: the messages go back where each one was
	 * (with their new ids: Exchange gives an item another id in another folder).
	 * @param {Array<{id: ?string, from: string}>} moved
	 */
	function undoMove(moved) {
		const back = moved.filter((x) => x.id && x.from)
		if (!back.length) return null
		return {
			label: _('Annuler'),
			run: async () => {
				const byFolder = new Map()
				back.forEach((x) => byFolder.set(x.from, (byFolder.get(x.from) || []).concat(x.id)))
				try {
					for (const [folder, ids] of byFolder) {
						await api('/accounts/' + state.accountId + '/move', { method: 'POST', body: { itemIds: ids, target: folder } })
						listCache.delete(state.accountId + '|' + folder)
					}
					toast(_('Annulé'))
					if (byFolder.has(state.folderId) || isSearching()) loadMessages(true)
					loadFolders()
				} catch (e) { toast(e.message, true) }
			},
		}
	}

	/** Where each message was before it left the list (in a search of all folders, its own folder). */
	function originsOf(ids) {
		return ids.map((id) => {
			const m = state.messages.find((x) => x.id === id)
			return (m && m.folderId) || state.folderId
		})
	}

	async function moveMessages(ids, target, targetName) {
		const from = originsOf(ids)
		const undo = removeFromList(ids)
		try {
			const r = await api('/accounts/' + state.accountId + '/move', { method: 'POST', body: { itemIds: ids, target } })
			const name = targetName || folderName(target)
			const count = ids.length
			toast(name
				? (count > 1 ? _('{count} messages déplacés vers « {name} »', { count, name }) : _('Message déplacé vers « {name} »', { name }))
				: (count > 1 ? _('{count} messages déplacés', { count }) : _('Message déplacé')),
			false, undoMove(((r && r.ids) || []).map((id, i) => ({ id, from: from[i] }))))
			listCache.delete(state.accountId + '|' + target)
			loadFolders()
		} catch (e) {
			undo()
			toast(e.message, true)
		}
	}

	/** The archive of the account (« Archives » at the top, or Exchange's own), when there is one. */
	function archiveFolder() {
		return state.folders.find((f) => f.role === 'archive')
			|| state.folders.find((f) => !f.parentId && !f.role && ['archives', 'archive', 'archiv', 'archivio', 'archivo'].includes(f.name.trim().toLowerCase()))
	}
	/** Not from the archive itself, nor from the drafts or the outbox. */
	function canArchive(role) {
		if (state.unified || ['drafts', 'outbox', 'deleteditems'].includes(role)) return false
		const a = archiveFolder()
		return !a || a.id !== state.folderId
	}
	/**
	 * « Envoyer et archiver »: the message answered goes to « Archives » once the answer is sent.
	 * @return {Promise<boolean>} archived
	 */
	async function archiveAnswered(accountId, id) {
		try {
			const r = await api('/accounts/' + accountId + '/archive', { method: 'POST', body: { itemIds: [id] } })
			if (state.accountId === accountId) removeFromList([id])
			listCache.delete(accountId + '|' + r.folderId)
			threadCache.clear()
			loadFolders()
			return true
		} catch (e) {
			toast(e.message, true)
			return false
		}
	}
	/** The message can be archived from where it is (not a draft, not already in « Archives »…). */
	function canArchiveMessage(m) {
		if (!m || !m.id || state.unified) return false
		const f = state.folders.find((x) => x.id === (m.folderId || state.folderId))
		const a = archiveFolder()
		return !['drafts', 'outbox', 'deleteditems', 'sentitems'].includes(f ? f.role : folderRole()) && (!a || a.id !== (m.folderId || state.folderId))
	}

	/** « Archiver »: to « Archives » (made at the first use), undone from the notice. */
	async function archiveMessages(ids) {
		if (!ids.length) return
		ids.forEach((id) => state.checked.delete(id))
		const from = originsOf(ids)
		const undo = removeFromList(ids)
		try {
			const r = await api('/accounts/' + state.accountId + '/archive', { method: 'POST', body: { itemIds: ids } })
			const count = ids.length
			toast(count > 1 ? _('{count} messages archivés', { count }) : _('Message archivé'),
				false, undoMove(((r && r.ids) || []).map((id, i) => ({ id, from: from[i] }))))
			listCache.delete(state.accountId + '|' + r.folderId)
			loadFolders()
		} catch (e) {
			undo()
			toast(e.message, true)
		}
	}

	/**
	 * « Expéditeurs bloqués et autorisés »: two rules of Exchange (kept on the server, also seen
	 * in Outlook). « Indésirable » and « Pas indésirable » fill them too.
	 */
	function senderListsCard() {
		const accountPick = state.accounts.length > 1
			? h('select', { name: 'senderListsAccount', 'aria-label': _('Compte') }, state.accounts.map((a) => h('option', { value: String(a.id), selected: a.id === state.accountId }, a.email)))
			: null
		const accountId = () => accountPick ? parseInt(accountPick.value, 10) : state.accountId
		const entry = h('input', { type: 'text', name: 'senderEntry', placeholder: _('adresse@exemple.fr ou @exemple.fr'), 'aria-label': _('Adresse ou domaine') })
		const lists = { blocked: h('ul', { class: 'wm-sender-list', dataset: { kind: 'blocked' } }), allowed: h('ul', { class: 'wm-sender-list', dataset: { kind: 'allowed' } }) }
		const empty = { blocked: _('Aucun expéditeur bloqué'), allowed: _('Aucun expéditeur autorisé') }
		const show = (data) => {
			;['blocked', 'allowed'].forEach((kind) => {
				clear(lists[kind])
				if (!data[kind].length) lists[kind].appendChild(h('li', { class: 'wm-muted' }, empty[kind]))
				data[kind].forEach((e) => lists[kind].appendChild(h('li', { dataset: { entry: e } },
					h('span', {}, e.startsWith('@') ? _('Tout le domaine {domain}', { domain: e.slice(1) }) : e),
					h('button', { type: 'button', class: 'wm-small wm-sender-remove', 'aria-label': _('Retirer {entry}', { entry: e }), title: _('Retirer'), onclick: () => change(kind, [], [e]) }, '✕'))))
			})
		}
		const load = async () => {
			clear(lists.blocked); clear(lists.allowed)
			lists.blocked.appendChild(h('li', {}, h('span', { class: 'icon-loading-small' })))
			try { show(await api('/accounts/' + accountId() + '/sender-lists')) } catch (e) { clear(lists.blocked); lists.blocked.appendChild(h('li', { class: 'wm-form-error' }, e.message)) }
		}
		const change = async (kind, add, remove) => {
			try {
				show(await api('/accounts/' + accountId() + '/sender-lists', { method: 'POST', body: { kind, add, remove } }))
				if (add.length) toast(kind === 'blocked' ? _('{entry} bloqué : ses messages iront dans « Courrier indésirable »', { entry: add[0] }) : _('{entry} autorisé : ses messages resteront dans la boîte de réception', { entry: add[0] }))
				entry.value = ''
			} catch (e) { toast(e.message, true) }
		}
		const addTo = (kind) => {
			const v = entry.value.trim()
			if (!v) { entry.focus(); return }
			change(kind, [v], [])
		}
		entry.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addTo('blocked') } })
		if (accountPick) accountPick.addEventListener('change', load)
		const card = h('fieldset', { class: 'wm-account-card wm-sender-lists' },
			h('legend', {}, '🚫 ' + _('Expéditeurs bloqués et autorisés')),
			h('p', { class: 'wm-muted' }, _('Les messages des expéditeurs bloqués vont directement dans « Courrier indésirable » ; ceux des expéditeurs autorisés restent dans la boîte de réception (même s\'ils sont dans un domaine bloqué) et sont ramenés du courrier indésirable. « Indésirable » et « Pas indésirable » sur un message remplissent aussi ces listes. Elles sont gardées par Exchange sous forme de deux règles, visibles aussi dans Outlook.')),
			accountPick ? h('label', { class: 'wm-field' }, h('span', {}, _('Compte')), accountPick) : null,
			h('div', { class: 'wm-sender-add' }, entry,
				h('button', { type: 'button', class: 'wm-sender-block', onclick: () => addTo('blocked') }, '⛔ ' + _('Bloquer')),
				h('button', { type: 'button', class: 'wm-sender-allow', onclick: () => addTo('allowed') }, '✔ ' + _('Autoriser'))),
			h('div', { class: 'wm-sender-columns' },
				h('div', {}, h('h4', {}, '⛔ ' + _('Bloqués')), lists.blocked),
				h('div', {}, h('h4', {}, '✔ ' + _('Toujours autorisés')), lists.allowed)))
		load()
		return card
	}

	/** « Archivage »: the read messages of the inbox to « Archives » after some months, each night. */
	/** « Réponses rapides »: the list, one per line; back to the default ones. */
	function quickRepliesSettings() {
		const area = h('textarea', { name: 'quickReplies', rows: '6', class: 'wm-quick-replies-edit', 'aria-label': _('Réponses rapides, une par ligne') })
		area.value = quickReplyList().join('\n')
		const save = async (replies, done) => {
			try {
				const r = await api('/preferences/quick-replies', { method: 'POST', body: { replies } })
				root.dataset.wmQuickReplies = JSON.stringify(r.replies)
				area.value = quickReplyList().join('\n')
				toast(done)
				if (state.current && state.module === 'mail' && detailEl.querySelector('.wm-quick-reply')) renderMessage()
			} catch (e) { toast(e.message, true) }
		}
		return h('fieldset', { class: 'wm-account-card wm-quick-replies-settings' },
			h('legend', {}, '⚡ ' + _('Réponses rapides')),
			h('p', { class: 'wm-muted' }, _('Proposées sous chaque message : un clic met le texte dans la réponse, à compléter ou à envoyer tel quel. Une par ligne, 8 au plus.')),
			area,
			h('div', { class: 'wm-row' },
				h('button', { type: 'button', class: 'primary wm-small wm-quick-replies-save', onclick: () => save(area.value.split('\n'), _('Réponses rapides enregistrées')) }, _('Enregistrer')),
				h('button', { type: 'button', class: 'wm-small wm-quick-replies-reset', onclick: () => save([], _('Réponses rapides par défaut')) }, _('Revenir à celles par défaut'))))
	}

	/** the « Copie cachée automatique » of each account (kept while the page is open) */
	const autoBccCache = new Map()
	function loadAutoBcc(accountId, again) {
		if (!again && autoBccCache.has(accountId)) return autoBccCache.get(accountId)
		const p = api('/accounts/' + accountId + '/auto-bcc').then((r) => r.rules)
		autoBccCache.set(accountId, p)
		p.catch(() => autoBccCache.delete(accountId))
		return p
	}
	/** As the server does it: the addresses added in Bcc of a message (to the shown ones). */
	function autoBccExtra(rules, me, visible, bccValue) {
		const split = (v) => String(v || '').split(/[,;]/).map((x) => { const m = x.match(/<([^>]+)>/); return (m ? m[1] : x).trim().toLowerCase() }).filter((x) => x.includes('@'))
		const shown = split(visible.join(','))
		const bccs = split(bccValue)
		const domainOf = (a) => a.slice(a.lastIndexOf('@') + 1)
		const inDomain = (a, d) => domainOf(a) === d || domainOf(a).endsWith('.' + d)
		const mine = me.includes('@') ? domainOf(me.toLowerCase()) : ''
		return rules.filter((r) => !shown.includes(r.email) && !bccs.includes(r.email) && (
			r.when === 'all'
			|| (r.when === 'external' && mine && shown.some((a) => !inDomain(a, mine)))
			|| (r.when === 'domains' && shown.some((a) => r.domains.some((d) => inDomain(a, d)))))).map((r) => r.email)
	}

	function autoBccSettings() {
		const card = h('fieldset', { class: 'wm-account-card wm-autobcc-settings' },
			h('legend', {}, '🕶 ' + _('Copie cachée automatique')),
			h('p', { class: 'wm-muted' }, _('Une adresse ajoutée en copie cachée (Cci) des messages que vous envoyez : un logiciel de suivi client, une boîte d\'archive, un collègue… Toujours, seulement quand vous écrivez hors de votre domaine, ou à certains domaines. Dans la fenêtre d\'écriture, elle peut être retirée pour un message.')))
		const whenLabel = (r) => r.when === 'external' ? _('quand un destinataire est hors de mon domaine')
			: r.when === 'domains' ? _('quand j\'écris à {domains}', { domains: r.domains.join(', ') }) : _('tous les messages')
		state.accounts.forEach((a) => {
			const list = h('ul', { class: 'wm-autobcc-rules', dataset: { account: String(a.id) } })
			let rules = []
			const save = async (next, done) => {
				try {
					const r = await api('/accounts/' + a.id + '/auto-bcc', { method: 'POST', body: { rules: next } })
					rules = r.rules
					autoBccCache.set(a.id, Promise.resolve(rules))
					show()
					toast(done)
					return true
				} catch (e) { toast(e.message, true); return false }
			}
			const show = () => {
				clear(list)
				if (!rules.length) list.appendChild(h('li', { class: 'wm-muted' }, _('Aucune')))
				rules.forEach((r) => list.appendChild(h('li', { dataset: { email: r.email } },
					h('strong', {}, r.email), ' ', h('span', { class: 'wm-muted' }, whenLabel(r)), ' ',
					h('button', { type: 'button', class: 'wm-small wm-danger wm-delete-action wm-autobcc-remove', onclick: () => save(rules.filter((x) => x !== r), _('Copie cachée retirée')) }, _('Retirer')))))
			}
			const email = h('input', { type: 'email', name: 'autoBccEmail', placeholder: _('adresse@exemple.fr'), 'aria-label': _('Adresse en copie cachée') })
			const domains = h('input', { type: 'text', name: 'autoBccDomains', placeholder: 'client.fr, partenaire.com', 'aria-label': _('Domaines'), hidden: true })
			const when = h('select', { name: 'autoBccWhen', 'aria-label': _('Quand'), onchange: () => { domains.hidden = when.value !== 'domains' } },
				h('option', { value: 'all' }, _('tous les messages')),
				h('option', { value: 'external' }, _('quand un destinataire est hors de mon domaine')),
				h('option', { value: 'domains' }, _('seulement à certains domaines…')))
			const add = h('form', { class: 'wm-autobcc-add', onsubmit: async (e) => {
				e.preventDefault()
				if (!email.value.trim()) return
				const ok = await save(rules.concat([{ email: email.value.trim(), when: when.value, domains: domains.value }]), _('Copie cachée automatique ajoutée'))
				if (ok) { email.value = ''; domains.value = '' }
			} }, email, when, domains, h('button', { type: 'submit', class: 'wm-small' }, _('Ajouter')))
			card.appendChild(h('div', { class: 'wm-autobcc-account' }, state.accounts.length > 1 ? h('h4', {}, a.email) : null, list, add))
			loadAutoBcc(a.id).then((r) => { rules = r; show() }, (e) => toast(e.message, true))
		})
		return card
	}

	/** « Sauvegarde dans Fichiers »: each new message kept as a .eml in Files, by a background job. */
	function backupSettings() {
		const card = h('fieldset', { class: 'wm-account-card wm-backup-settings' },
			h('legend', {}, '💾 ' + _('Sauvegarde dans Fichiers')),
			h('p', { class: 'wm-muted' }, _('Chaque nouveau message est copié en .eml dans vos Fichiers Nextcloud (un dossier par mois), toutes les demi-heures, webmail fermé ou non. Une copie à vous, qui reste même si le message est supprimé de la boîte.')))
		const FOLDER_LABELS = { inbox: _('Boîte de réception'), sentitems: _('Éléments envoyés') }
		state.accounts.forEach((a) => {
			const on = h('input', { type: 'checkbox', name: 'backupOn' })
			const path = h('input', { type: 'text', name: 'backupPath', 'aria-label': _('Dossier de sauvegarde') })
			const boxes = Object.keys(FOLDER_LABELS).map((k) => h('input', { type: 'checkbox', name: 'backupFolder', value: k }))
			const from = h('select', { name: 'backupFrom', 'aria-label': _('À partir de') },
				h('option', { value: '0' }, _('les messages à venir')),
				h('option', { value: '30' }, _('les 30 derniers jours')),
				h('option', { value: '365' }, _('la dernière année')))
			const status = h('p', { class: 'wm-muted wm-backup-status', 'aria-live': 'polite' })
			const nowBtn = h('button', { type: 'button', class: 'wm-small wm-backup-now' }, _('Sauvegarder maintenant'))
			const fromRow = h('label', { class: 'wm-field wm-backup-from' }, h('span', {}, _('À partir de')), from)
			const show = (r) => {
				on.checked = r.on
				path.value = r.path
				boxes.forEach((b) => { b.checked = r.folders.includes(b.value) })
				// the start is chosen when turning it on
				fromRow.hidden = r.on
				nowBtn.hidden = !r.on
				const parts = []
				if (r.total) parts.push(r.total > 1 ? _('{count} messages sauvegardés en tout', { count: r.total }) : _('{count} message sauvegardé en tout', { count: r.total }))
				if (r.last && r.last.at) parts.push(_('dernière sauvegarde : {when}', { when: new Date(r.last.at).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) }))
				status.textContent = parts.join(' — ')
				status.classList.toggle('wm-form-error', !!(r.last && r.last.error))
				if (r.last && r.last.error) status.textContent += (parts.length ? ' — ' : '') + r.last.error
			}
			const save = async () => {
				try {
					const r = await api('/accounts/' + a.id + '/backup', { method: 'POST', body: {
						on: on.checked, path: path.value, folders: boxes.filter((b) => b.checked).map((b) => b.value), fromDays: parseInt(from.value, 10),
					} })
					show(r)
					toast(r.on ? _('Sauvegarde dans « {path} »', { path: r.path }) : _('Sauvegarde arrêtée'))
				} catch (e) { toast(e.message, true) }
			}
			on.addEventListener('change', save)
			path.addEventListener('change', () => { if (on.checked) save() })
			boxes.forEach((b) => b.addEventListener('change', () => { if (on.checked) save() }))
			nowBtn.addEventListener('click', async () => {
				nowBtn.disabled = true
				try {
					const r = await api('/accounts/' + a.id + '/backup/now', { method: 'POST' })
					show(r)
					toast(r.saved > 1 ? _('{count} messages sauvegardés', { count: r.saved }) : r.saved ? _('1 message sauvegardé') : _('Rien de nouveau à sauvegarder'))
				} catch (e) { toast(e.message, true) } finally { nowBtn.disabled = false }
			})
			card.appendChild(h('div', { class: 'wm-backup-account', dataset: { account: String(a.id) } },
				h('label', { class: 'wm-quiet-check wm-backup-toggle' }, on, ' ', state.accounts.length > 1 ? _('Sauvegarder {email}', { email: a.email }) : _('Sauvegarder mes messages')),
				h('label', { class: 'wm-field' }, h('span', {}, _('Dans le dossier')), path),
				h('div', { class: 'wm-backup-folders' }, boxes.map((b) => h('label', { class: 'wm-quiet-check' }, b, ' ', FOLDER_LABELS[b.value]))),
				fromRow, status, nowBtn))
			api('/accounts/' + a.id + '/backup').then(show, (e) => toast(e.message, true))
		})
		return card
	}

	function archiveSettings() {
		const card = h('fieldset', { class: 'wm-account-card wm-archive-settings' },
			h('legend', {}, '🗄 ' + _('Archivage')),
			h('p', { class: 'wm-muted' }, _('« Archiver » (ou la touche E) range un message dans le dossier « Archives », créé au premier usage. Chaque nuit, les messages lus de la boîte de réception peuvent aussi y aller d\'eux-mêmes après quelques mois (sauf ceux suivis ou épinglés).')))
		const label = (n) => n ? (n === 12 ? _('Après 1 an') : n === 24 ? _('Après 2 ans') : _('Après {count} mois', { count: n })) : _('Jamais')
		state.accounts.forEach((a) => {
			const select = h('select', { name: 'autoArchive', dataset: { account: String(a.id) }, 'aria-label': _('Archivage automatique de {email}', { email: a.email }) },
				[0, 3, 6, 12, 24].map((n) => h('option', { value: String(n) }, label(n))))
			select.disabled = true
			api('/accounts/' + a.id + '/autoarchive').then((r) => { select.value = String(r.months); select.disabled = false }, () => {})
			select.addEventListener('change', async () => {
				try {
					const r = await api('/accounts/' + a.id + '/autoarchive', { method: 'POST', body: { months: parseInt(select.value, 10) } })
					toast(r.months
						? _('Messages lus de {email} archivés chaque nuit, {when}', { email: a.email, when: label(r.months).toLowerCase() })
						: _('Plus d\'archivage automatique pour {email}', { email: a.email }))
				} catch (e) { toast(e.message, true) }
			})
			card.appendChild(h('label', { class: 'wm-field' }, h('span', {}, _('Messages lus de {email}', { email: a.email })), select))
		})
		return card
	}

	async function deleteMessages(ids, permanent) {
		if (permanent && !window.confirm(ids.length > 1 ? _('Supprimer définitivement ces {count} messages ?', { count: ids.length }) : _('Supprimer définitivement ce message ?'))) return
		ids.forEach((id) => state.checked.delete(id))
		const from = originsOf(ids)
		// the « Éléments supprimés » of the mailbox shown: the messages are moved there, so that it can be undone
		const trash = state.folders.find((f) => f.role === 'deleteditems')
		const undo = removeFromList(ids)
		try {
			let back = null
			if (!permanent && trash && !from.includes(trash.id)) {
				const r = await api('/accounts/' + state.accountId + '/move', { method: 'POST', body: { itemIds: ids, target: trash.id } })
				back = undoMove(((r && r.ids) || []).map((id, i) => ({ id, from: from[i] })))
			} else {
				await api('/accounts/' + state.accountId + '/delete', { method: 'POST', body: { itemIds: ids, permanent: !!permanent } })
			}
			const count = ids.length
			toast(permanent
				? (count > 1 ? _('{count} messages supprimés définitivement', { count }) : _('Message supprimé définitivement'))
				: (count > 1 ? _('{count} messages placés dans les éléments supprimés', { count }) : _('Message placé dans les éléments supprimés')),
			false, back)
			if (trash) listCache.delete(state.accountId + '|' + trash.id)
			loadFolders()
		} catch (e) {
			undo()
			toast(e.message, true)
		}
	}

	function attachmentUrl(a, inline) {
		return OC.generateUrl(BASE + '/accounts/' + state.accountId + '/attachment') + '?attachmentId=' + encodeURIComponent(a.id) + (inline ? '&inline=1' : '')
	}

	const PREVIEW_TEXT_MAX = 1024 * 1024
	/** image | pdf | text, or null when the browser cannot show it safely */
	function previewKind(a) {
		if (a.isItem) return null
		const type = (a.contentType || '').toLowerCase()
		const ext = (a.name || '').toLowerCase().split('.').pop()
		if (['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp', 'image/bmp'].includes(type)) return 'image'
		if (type === 'application/pdf' || ext === 'pdf') return 'pdf'
		if ((type.startsWith('text/plain') || type === 'text/csv' || ['txt', 'csv', 'log'].includes(ext)) && a.size <= PREVIEW_TEXT_MAX) return 'text'
		return null
	}

	/**
	 * Full-screen preview of the attachments that can be shown (images, PDF,
	 * plain text), with ← / → to go from one to the next.
	 */
	function openPreview(items, index) {
		let i = index
		const overlay = h('div', { class: 'wm-overlay wm-preview' })
		const title = h('h2', { class: 'wm-preview-title' })
		const counter = h('span', { class: 'wm-muted' })
		const body = h('div', { class: 'wm-preview-body' })
		const download = h('a', { class: 'button', download: '' }, '⬇ ' + _('Télécharger'))
		const save = h('button', { type: 'button', onclick: () => saveAttachment(items[i]) }, _('Enregistrer dans Fichiers'))
		const prev = h('button', { type: 'button', class: 'wm-preview-nav', 'aria-label': _('Pièce jointe précédente'), onclick: () => go(-1) }, '‹')
		const next = h('button', { type: 'button', class: 'wm-preview-nav', 'aria-label': _('Pièce jointe suivante'), onclick: () => go(1) }, '›')
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true) }
		const onKey = (e) => {
			if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() } else if (e.key === 'ArrowLeft') { e.preventDefault(); e.stopPropagation(); go(-1) } else if (e.key === 'ArrowRight') { e.preventDefault(); e.stopPropagation(); go(1) }
		}
		const go = (step) => {
			if (items.length < 2) return
			i = (i + step + items.length) % items.length
			show()
		}
		let seq = 0
		const show = async () => {
			const a = items[i]
			const mine = ++seq
			title.textContent = a.name
			counter.textContent = items.length > 1 ? (i + 1) + ' / ' + items.length : ''
			download.href = attachmentUrl(a)
			download.setAttribute('download', a.name)
			prev.hidden = next.hidden = items.length < 2
			clear(body)
			const kind = previewKind(a)
			if (kind === 'image') {
				body.appendChild(h('img', { class: 'wm-preview-image', src: attachmentUrl(a, true), alt: a.name }))
			} else if (kind === 'pdf') {
				body.appendChild(h('iframe', { class: 'wm-preview-pdf', src: attachmentUrl(a, true), title: a.name }))
			} else {
				body.appendChild(h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading' })))
				try {
					const res = await fetch(attachmentUrl(a), { headers: { requesttoken: OC.requestToken } })
					if (!res.ok) throw new Error(_('Erreur {status}', { status: res.status }))
					const text = await res.text()
					if (mine !== seq) return
					clear(body)
					// shown as text only: nothing in the file is interpreted
					body.appendChild(h('pre', { class: 'wm-preview-text' }, text))
				} catch (e) {
					if (mine !== seq) return
					clear(body)
					body.appendChild(h('div', { class: 'wm-empty' }, _('Aperçu impossible : {error}', { error: e.message })))
				}
			}
		}
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay || e.target === body) close() })
		document.addEventListener('keydown', onKey, true)
		overlay.appendChild(h('div', { class: 'wm-preview-frame', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Aperçu de la pièce jointe') },
			h('div', { class: 'wm-preview-header' }, h('div', { class: 'wm-preview-names' }, title, counter),
				download, save, h('button', { type: 'button', class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('div', { class: 'wm-preview-stage' }, prev, body, next)))
		document.body.appendChild(overlay)
		show()
	}

	/** Save several attachments in one Files folder chosen once. */
	function saveAllAttachments(list) {
		const doSave = async (dir) => {
			let done = 0
			let lastPath = ''
			for (const a of list) {
				try {
					const res = await api('/accounts/' + state.accountId + '/attachment/save', { method: 'POST', body: { attachmentId: a.id, path: dir } })
					done++
					lastPath = res.path
				} catch (e) { toast(_('{name} : {error}', { name: a.name, error: e.message }), true) }
			}
			const folder = lastPath.replace(/\/[^/]*$/, '/')
			if (done) toast(done > 1 ? _('{count} pièces jointes enregistrées dans {path}', { count: done, path: folder }) : _('{count} pièce jointe enregistrée dans {path}', { count: done, path: folder }))
		}
		if (OC.dialogs && typeof OC.dialogs.filepicker === 'function') {
			OC.dialogs.filepicker(_('Choisir le dossier de destination'), (dir) => doSave(dir || '/'), false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		} else {
			doSave('/' + _('Pièces jointes'))
		}
	}

	/** What an event or a task made from a message takes from it: its subject (without « RE : »), « Message de … du … : » and its text. */
	function messageSummary(m) {
		// the text of the message, one line per paragraph, line break or table row
		const doc = new DOMParser().parseFromString(m.body || '', 'text/html')
		doc.querySelectorAll('script, style, title').forEach((e) => e.remove())
		doc.querySelectorAll('br').forEach((e) => e.replaceWith('\n'))
		doc.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote, pre, table').forEach((e) => e.append('\n'))
		const text = (doc.body.textContent || '').replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
		// the values put in afterwards: the translation would take « <address> » for an HTML tag and drop it
		const head = _('Message de {sender} du {date} :').replace('{sender}', personLabel(m.from)).replace('{date}', formatDate(m.date, true))
		return {
			subject: (m.subject || '').replace(/^((re|tr|fw|fwd)\s?:\s*)+/i, ''),
			body: head + '\n\n' + (text.length > 4000 ? text.slice(0, 4000) + '…' : text),
		}
	}

	/** A new event in the calendar, from the message: its subject, its text, and its people (not me) as attendees. */
	function eventFromMessage(m) {
		const me = ((state.accounts.find((a) => a.id === state.accountId) || {}).email || '').toLowerCase()
		const people = [m.from].concat(m.to || [], m.cc || [])
			.map((p) => (p && p.email ? p.email.trim().toLowerCase() : ''))
			.filter((e, i, all) => /@/.test(e) && e !== me && all.indexOf(e) === i)
		const prefill = Object.assign(messageSummary(m), { attendees: people })
		selectModule('calendar')
		window.WebmailModules.calendar.newFromMessage(core, prefill)
	}

	/** A new task, from the message: its subject as the title, its text in the notes (« flag for follow-up », as a real task). */
	function taskFromMessage(m) {
		const summary = messageSummary(m)
		selectModule('tasks')
		window.WebmailModules.tasks.newFromMessage(core, { subject: summary.subject, notes: summary.body })
	}

	/** The whole message as an .eml file, in a Files folder chosen by the user. */
	function saveMessageToFiles(m) {
		const doSave = async (dir) => {
			try {
				const res = await api('/accounts/' + state.accountId + '/message/eml/save', { method: 'POST', body: { itemId: m.id, path: dir } })
				toast(_('Enregistré dans {path}', { path: res.path }))
			} catch (e) { toast(e.message, true) }
		}
		if (OC.dialogs && typeof OC.dialogs.filepicker === 'function') {
			OC.dialogs.filepicker(_('Choisir le dossier de destination'), (dir) => doSave(dir || '/'), false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		} else {
			doSave('/' + _('Pièces jointes'))
		}
	}

	/** A copy in Files (« Pièces jointes »), opened there: Office, Text, PDF, images… as this Nextcloud has them. */
	async function openInNextcloud(a, button) {
		// (opened at once, then sent to the file: a popup blocker lets it through)
		const tab = window.open('', '_blank')
		button.disabled = true
		try {
			const r = await api('/accounts/' + state.accountId + '/attachment/open', { method: 'POST', body: { attachmentId: a.id } })
			toast(_('Copié dans {path}', { path: r.path }))
			if (tab) tab.location = r.url; else window.open(r.url, '_blank', 'noopener')
		} catch (e) {
			if (tab) tab.close()
			toast(e.message, true)
		} finally { button.disabled = false }
	}

	/** The message as a note of Nextcloud Notes (a Markdown file in the Notes folder), with the link back. */
	async function messageToNote(m) {
		try {
			const r = await api('/accounts/' + state.accountId + '/message/note', { method: 'POST', body: { itemId: m.id } })
			toast(_('Note créée : {path}', { path: r.path }), false, {
				label: r.app === 'notes' ? _('Ouvrir dans Notes') : _('Ouvrir dans Fichiers'),
				run: () => window.open(r.url, '_blank', 'noopener'),
			})
		} catch (e) { toast(e.message, true) }
	}

	/** Nextcloud Deck there for this user (« Une carte Deck »). */
	const hasDeck = () => root.dataset.deck === '1'

	/** Deck's own REST API, with the session (its routes keep it when the request token is sent). */
	async function deckApi(path, body) {
		const init = { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: { 'OCS-APIRequest': 'true', requesttoken: OC.requestToken, Accept: 'application/json' } }
		if (body) {
			init.headers['Content-Type'] = 'application/json'
			init.body = JSON.stringify(body)
		}
		let res
		try {
			res = await fetch(OC.generateUrl('/apps/deck/api/v1.0' + path), init)
		} catch (e) { throw new Error(_('Deck ne répond pas')) }
		if (res.status === 403) throw new Error(_('Vous ne pouvez pas modifier ce tableau Deck'))
		if (!res.ok) throw new Error(_('Deck a refusé la demande (erreur {status})', { status: res.status }))
		return res.json()
	}

	/**
	 * « Une carte Deck »: the message as a card of a board of Nextcloud Deck (its subject as
	 * title, its sender, date, text and a link back to it), in the list chosen, with a due date.
	 */
	async function messageToDeck(m) {
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const heading = _('Créer une carte Deck')
		const body = h('div', { class: 'wm-deck-body' }, h('span', { class: 'icon-loading' }))
		overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small wm-deck-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': heading },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, heading), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		let boards, card
		try {
			[boards, card] = await Promise.all([
				deckApi('/boards'),
				api('/accounts/' + state.accountId + '/message/card', { query: { itemId: m.id } }),
			])
		} catch (e) { close(); toast(e.message, true); return }
		// the boards the user can add cards to
		boards = boards.filter((b) => !b.archived && !b.deletedAt && b.permissions && b.permissions.PERMISSION_EDIT)
		clear(body)
		if (!boards.length) {
			body.appendChild(h('p', {}, _('Aucun tableau Deck où vous pouvez ajouter une carte. Créez-en un dans Deck.')))
			return
		}
		let last = {}
		try { last = JSON.parse(localStorage.getItem('webmail.deck') || '{}') || {} } catch (e) { /* none */ }
		const field = (label, input) => h('label', { class: 'wm-field' }, h('span', {}, label), input)
		const title = h('input', { type: 'text', name: 'title', maxlength: '255', required: true, value: card.title })
		const boardSel = h('select', { name: 'board' }, boards.map((b) => h('option', { value: String(b.id), selected: b.id === last.board }, b.title)))
		const stackSel = h('select', { name: 'stack', disabled: true })
		const due = h('input', { type: 'date', name: 'due' })
		const submit = h('button', { type: 'submit', class: 'primary', disabled: true }, _('Créer la carte'))
		const loadStacks = async () => {
			stackSel.disabled = true
			submit.disabled = true
			clear(stackSel)
			try {
				const stacks = (await deckApi('/boards/' + boardSel.value + '/stacks')).sort((a, b) => a.order - b.order)
				stacks.forEach((s) => stackSel.appendChild(h('option', { value: String(s.id), selected: s.id === last.stack }, s.title)))
				if (!stacks.length) stackSel.appendChild(h('option', { value: '' }, _('Aucune liste dans ce tableau')))
				stackSel.disabled = !stacks.length
				submit.disabled = !stacks.length
			} catch (e) { toast(e.message, true) }
		}
		boardSel.addEventListener('change', loadStacks)
		body.appendChild(h('form', {
			class: 'wm-deck-form',
			onsubmit: async (e) => {
				e.preventDefault()
				if (!title.value.trim() || !stackSel.value) return
				submit.disabled = true
				const boardId = Number(boardSel.value)
				const stackId = Number(stackSel.value)
				try {
					// (the due date at the end of the day chosen, in the user's time zone)
					const made = await deckApi('/boards/' + boardId + '/stacks/' + stackId + '/cards', {
						title: title.value.trim(), type: 'plain', order: 999, description: card.description,
						duedate: due.value ? new Date(due.value + 'T18:00:00').toISOString() : null,
					})
					try { localStorage.setItem('webmail.deck', JSON.stringify({ board: boardId, stack: stackId })) } catch (ex) { /* not kept */ }
					close()
					const where = boardSel.selectedOptions[0].textContent + ' › ' + stackSel.selectedOptions[0].textContent
					toast(_('Carte créée dans {where}', { where }), false, {
						label: _('Ouvrir dans Deck'),
						run: () => window.open(OC.generateUrl('/apps/deck/board/{board}/card/{card}', { board: boardId, card: made.id }), '_blank', 'noopener'),
					})
				} catch (ex) {
					submit.disabled = false
					toast(ex.message, true)
				}
			},
		},
		field(_('Titre'), title),
		field(_('Tableau'), boardSel),
		field(_('Liste'), stackSel),
		field(_('Échéance (facultatif)'), due),
		h('p', { class: 'wm-muted' }, _('La carte reprend l\'expéditeur, la date, le texte du message et un lien pour le rouvrir ici.')),
		h('div', { class: 'wm-form-actions' }, h('button', { type: 'button', onclick: close }, _('Annuler')), submit)))
		await loadStacks()
		title.focus()
	}

	/** Gestion de projets there for this user (« Une tâche de projet »). */
	const hasProjects = () => root.dataset.projects === '1'

	/** The REST API of Gestion de projets, with the session. */
	async function projectsApi(path, body) {
		const init = { method: body ? 'POST' : 'GET', credentials: 'same-origin', headers: { requesttoken: OC.requestToken, Accept: 'application/json' } }
		if (body) {
			init.headers['Content-Type'] = 'application/json'
			init.body = JSON.stringify(body)
		}
		let res
		try {
			res = await fetch(OC.generateUrl('/apps/gestionprojets/api/v1' + path), init)
		} catch (e) { throw new Error(_('Gestion de projets ne répond pas')) }
		let data = null
		try { data = await res.json() } catch (e) { /* no body */ }
		if (!res.ok) throw new Error((data && data.message) || _('Gestion de projets a refusé la demande (erreur {status})', { status: res.status }))
		return data
	}

	/**
	 * « Une tâche de projet »: the message as a task of a project of Gestion de projets (its subject as
	 * title, its sender, date, text and a link back to it), with a due date and a priority. Its attachments
	 * are saved in the project's shared folder (« E-mails ») and attached to the task: all the team sees them.
	 */
	async function messageToProject(m) {
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const heading = _('Créer une tâche de projet')
		const body = h('div', { class: 'wm-deck-body' }, h('span', { class: 'icon-loading' }))
		overlay.appendChild(h('div', { class: 'wm-modal wm-modal-small wm-deck-dialog wm-project-dialog', role: 'dialog', 'aria-modal': 'true', 'aria-label': heading },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, heading), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		let projects, card
		try {
			[projects, card] = await Promise.all([
				projectsApi('/projects'),
				api('/accounts/' + state.accountId + '/message/card', { query: { itemId: m.id } }),
			])
		} catch (e) { close(); toast(e.message, true); return }
		// the projects open to the user's tasks (member or manager, not archived)
		projects = projects.filter((p) => !p.archived && (p.role === 'manager' || p.role === 'member'))
		clear(body)
		if (!projects.length) {
			body.appendChild(h('p', {}, _('Aucun projet en cours où vous pouvez ajouter une tâche (rôle membre ou gestionnaire).')))
			return
		}
		let last = null
		try { last = Number(localStorage.getItem('webmail.project')) || null } catch (e) { /* none */ }
		const files = (m.attachments || []).filter((a) => !a.isInline && !a.isItem)
		const field = (label, input) => h('label', { class: 'wm-field' }, h('span', {}, label), input)
		const title = h('input', { type: 'text', name: 'title', maxlength: '250', required: true, value: card.title })
		const projectSel = h('select', { name: 'project' }, projects.map((p) => h('option', { value: String(p.id), selected: p.id === last }, (p.code ? p.code + ' · ' : '') + p.name)))
		const due = h('input', { type: 'date', name: 'due' })
		const priority = h('select', { name: 'priority' },
			[[0, _('Basse')], [1, _('Normale')], [2, _('Haute')], [3, _('Urgente')]].map(([v, l]) => h('option', { value: String(v), selected: v === 1 }, l)))
		const withFiles = h('input', { type: 'checkbox', name: 'files', checked: true })
		const submit = h('button', { type: 'submit', class: 'primary' }, _('Créer la tâche'))
		body.appendChild(h('form', {
			class: 'wm-deck-form',
			onsubmit: async (e) => {
				e.preventDefault()
				if (!title.value.trim()) return
				submit.disabled = true
				const projectId = Number(projectSel.value)
				try {
					const task = await projectsApi('/projects/' + projectId + '/tasks', {
						title: title.value.trim(), description: card.description, type: 'task', status: 'todo',
						priority: Number(priority.value), endDate: due.value || null,
					})
					try { localStorage.setItem('webmail.project', String(projectId)) } catch (ex) { /* not kept */ }
					// the attachments: in the project's shared folder, then attached to the task
					let joined = 0
					const failed = []
					if (files.length && withFiles.checked) {
						const project = await projectsApi('/projects/' + projectId)
						for (const a of files) {
							try {
								if (!project.folderPath) throw new Error('no folder')
								const saved = await api('/accounts/' + state.accountId + '/attachment/save', { method: 'POST', body: { attachmentId: a.id, path: project.folderPath + '/E-mails' } })
								await projectsApi('/projects/' + projectId + '/attachments/link', { taskId: task.id, path: saved.path })
								joined++
							} catch (ex) { failed.push(a.name) }
						}
					}
					close()
					const name = projectSel.selectedOptions[0].textContent
					toast(joined
						? _('Tâche créée dans {project}, avec {count} pièce(s) jointe(s)', { project: name, count: joined })
						: _('Tâche créée dans {project}', { project: name }), false, {
						label: _('Ouvrir la tâche'),
						run: () => window.open(OC.generateUrl('/apps/gestionprojets/projects/{project}/tasks/{task}', { project: projectId, task: task.id }), '_blank', 'noopener'),
					})
					if (failed.length) toast(_('Pièces jointes non enregistrées : {names}', { names: failed.join(', ') }), true)
				} catch (ex) {
					submit.disabled = false
					toast(ex.message, true)
				}
			},
		},
		field(_('Titre'), title),
		field(_('Projet'), projectSel),
		field(_('Échéance (facultatif)'), due),
		field(_('Priorité'), priority),
		files.length ? h('label', { class: 'wm-project-files' }, withFiles, ' ', _('Joindre les pièces jointes ({count}) : enregistrées dans le dossier partagé du projet', { count: files.length })) : null,
		h('p', { class: 'wm-muted' }, _('La tâche reprend l\'expéditeur, la date, le texte du message et un lien pour le rouvrir ici.')),
		h('div', { class: 'wm-form-actions' }, h('button', { type: 'button', onclick: close }, _('Annuler')), submit)))
		title.focus()
	}

	/** « Ajouter à mon agenda »: the events of an .ics file received (a ticket, a booking…). */
	async function addIcsToCalendar(a, button) {
		button.disabled = true
		try {
			const r = await api('/accounts/' + state.accountId + '/calendar/import-ics', { method: 'POST', body: { attachmentId: a.id, tz: TZ } })
			const first = r.events[0]
			const when = first.allDay
				? new Date(first.start + 'T00:00:00').toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' })
				: new Date(first.start).toLocaleString(locale(), { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
			const msg = r.events.length > 1
				? _('{count} événements ajoutés à votre agenda', { count: r.events.length })
				: _('« {subject} » ajouté à votre agenda ({when})', { subject: first.subject, when })
			toast(msg + (r.events.some((e) => e.recurring) ? ' ' + _('(sans ses répétitions)') : ''), false, {
				label: _('Voir'),
				run: () => {
					selectModule('calendar')
					const cal = window.WebmailModules.calendar
					if (cal && cal.openLinked) cal.openLinked(core, first.id)
				},
			})
			button.textContent = '✓ ' + _('Ajouté à l\'agenda')
		} catch (e) {
			button.disabled = false
			toast(e.message, true)
		}
	}

	function saveAttachment(a) {
		const doSave = async (dir) => {
			try {
				const res = await api('/accounts/' + state.accountId + '/attachment/save', { method: 'POST', body: { attachmentId: a.id, path: dir } })
				toast(_('Enregistré dans {path}', { path: res.path }))
			} catch (e) { toast(e.message, true) }
		}
		if (OC.dialogs && typeof OC.dialogs.filepicker === 'function') {
			OC.dialogs.filepicker(_('Choisir le dossier de destination'), (dir) => doSave(dir || '/'), false, 'httpd/unix-directory', true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		} else {
			doSave('/' + _('Pièces jointes'))
		}
	}

	// ------------------------------------------------------------------
	// compose
	// ------------------------------------------------------------------

	/**
	 * Address autocompletion (Exchange contacts + company directory) on a
	 * comma-separated recipients field.
	 */
	// ------------------------------------------------------------------
	// recent recipients: the people written to, first in the completion (this browser, per account)
	// ------------------------------------------------------------------

	const RECENT_MAX = 100
	const recentKey = () => 'webmail.recent.' + state.accountId

	function recentRecipients() {
		try {
			const list = JSON.parse(localStorage.getItem(recentKey()) || '[]')
			return Array.isArray(list) ? list.filter((r) => r && typeof r.email === 'string') : []
		} catch (e) { return [] }
	}

	/** « Jean Dupont <jean@x.fr>, marie@y.fr » → each address, with its name. */
	function parseAddresses(text) {
		return String(text || '').split(/[,;]/).map((part) => {
			const m = part.match(/^\s*"?([^"<]*?)"?\s*<([^<>\s]+@[^<>\s]+)>\s*$/)
			if (m) return { name: m[1].trim(), email: m[2].trim() }
			const e = part.trim()
			return /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(e) ? { name: '', email: e } : null
		}).filter(Boolean)
	}

	/** After a message is sent: its recipients counted, the latest first. */
	function rememberRecipients(text) {
		const people = parseAddresses(text)
		if (!people.length) return
		const me = ((state.accounts.find((a) => a.id === state.accountId) || {}).email || '').toLowerCase()
		const list = recentRecipients()
		const now = Date.now()
		people.forEach((p) => {
			const key = p.email.toLowerCase()
			if (key === me) return
			const known = list.find((r) => r.email.toLowerCase() === key)
			if (known) { known.n = (known.n || 0) + 1; known.t = now; if (p.name) known.name = p.name } else list.push({ name: p.name, email: p.email, n: 1, t: now })
		})
		list.sort((a, b) => (b.t || 0) - (a.t || 0))
		try { localStorage.setItem(recentKey(), JSON.stringify(list.slice(0, RECENT_MAX))) } catch (e) { /* private mode: not remembered */ }
	}

	/** The recent recipients matching what is typed: a name or address that starts with it first, then the most used. */
	function recentMatches(token) {
		const t = fold(token)
		if (!t) return []
		const words = (r) => fold(r.name + ' ' + r.email).split(/[\s@._<>-]+/)
		return recentRecipients()
			.filter((r) => fold(r.name + ' ' + r.email).includes(t))
			.map((r) => [words(r).some((w) => w.startsWith(t)) ? 0 : 1, -(r.n || 0), -(r.t || 0), r])
			.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2])
			.slice(0, 5)
			.map((x) => ({ name: x[3].name, email: x[3].email, source: 'recent' }))
	}

	function attachAutocomplete(input) {
		const wrap = h('div', { class: 'wm-ac' })
		const menu = h('ul', { class: 'wm-ac-menu', role: 'listbox', hidden: true })
		let timer = null
		let items = []
		let active = -1
		let seq = 0

		const lastToken = () => {
			const v = input.value
			const i = Math.max(v.lastIndexOf(','), v.lastIndexOf(';'))
			return { head: i >= 0 ? v.slice(0, i + 1) + ' ' : '', token: v.slice(i + 1).trim() }
		}
		const close = () => { menu.hidden = true; active = -1 }
		const choose = (r) => {
			if (r.source === 'nextcloud-group') { chooseGroup(r); return }
			const { head } = lastToken()
			input.value = head + (r.name && r.name !== r.email ? r.name + ' <' + r.email + '>' : r.email) + ', '
			close()
			input.focus()
		}
		/** A group of Nextcloud: all its members (those with an address, the user aside), once each. */
		const chooseGroup = async (r) => {
			close()
			try {
				const g = await api('/nextcloud-groups/members', { query: { gid: r.gid } })
				const { head } = lastToken()
				const there = new Set((head.match(/[^\s<>,;]+@[^\s<>,;]+/g) || []).map((e) => e.toLowerCase()))
				const added = g.addresses.filter((a) => !there.has(a.email))
				input.value = head + added.map((a) => (a.name !== a.email ? a.name + ' <' + a.email + '>' : a.email) + ', ').join('')
				const parts = [added.length > 1 ? _('{count} membres du groupe « {name} » ajoutés', { count: added.length, name: g.name }) : _('{count} membre du groupe « {name} » ajouté', { count: added.length, name: g.name })]
				if (g.without) parts.push(g.without > 1 ? _('{count} sans adresse e-mail', { count: g.without }) : _('{count} sans adresse e-mail', { count: g.without }))
				toast(parts.join(_(' ; ')))
			} catch (e) { toast(e.message, true) }
			input.focus()
		}
		const render = () => {
			clear(menu)
			items.forEach((r, i) => menu.appendChild(h('li', {
				role: 'option',
				class: 'wm-ac-item' + (i === active ? ' active' : ''),
				onmousedown: (e) => { e.preventDefault(); choose(r) },
			}, h('span', { class: 'wm-ac-name' }, r.name || r.email), ' ',
			h('span', { class: 'wm-muted' }, r.source === 'nextcloud-group'
				? '👥 ' + (r.count > 1 ? _('groupe Nextcloud · {count} membres', { count: r.count }) : _('groupe Nextcloud · {count} membre', { count: r.count }))
				: r.email + ({ directory: ' · ' + _('annuaire'), recent: ' · ' + _('récent'), nextcloud: ' · ' + _('contacts Nextcloud'), 'nextcloud-user': ' · ' + _('compte Nextcloud') }[r.source] || '')))))
			// a late answer must not reopen the menu once the field is left
			menu.hidden = items.length === 0 || document.activeElement !== input
		}
		input.setAttribute('autocomplete', 'off')
		input.addEventListener('input', () => {
			clearTimeout(timer)
			const { token } = lastToken()
			// the people written to recently: at once, from the first letter
			const recent = recentMatches(token)
			if (!token || (token.length < 2 && !recent.length)) { items = []; close(); return }
			items = recent
			active = items.length ? 0 : -1
			render()
			if (token.length < 2) return
			// an address already complete (« Nom <adresse> »): nothing to look for
			if (/<[^<>@\s]+@[^<>\s]+>\s*$/.test(token)) return
			timer = setTimeout(async () => {
				// the field closed or left meanwhile (message sent, another field): no request
				if (!input.isConnected || document.activeElement !== input) return
				const mine = ++seq
				try {
					const data = await api('/accounts/' + state.accountId + '/contacts/resolve', { query: { q: token } })
					if (mine !== seq) return
					// the recent ones first, then the contacts and the directory (each address once)
					const seen = new Set(recent.map((r) => r.email.toLowerCase()))
					items = recent.concat(data.results.filter((r) => r.source === 'nextcloud-group' || !seen.has(String(r.email).toLowerCase())))
					active = items.length ? 0 : -1
					render()
				} catch (e) { /* autocompletion is best effort */ }
			}, 250)
		})
		input.addEventListener('keydown', (e) => {
			if (menu.hidden) return
			if (e.key === 'ArrowDown') { e.preventDefault(); active = (active + 1) % items.length; render() }
			else if (e.key === 'ArrowUp') { e.preventDefault(); active = (active - 1 + items.length) % items.length; render() }
			else if (e.key === 'Enter' && active >= 0) { e.preventDefault(); choose(items[active]) }
			else if (e.key === 'Escape') close()
		})
		input.addEventListener('blur', () => setTimeout(close, 150))
		input.parentNode ? input.parentNode.replaceChild(wrap, input) : null
		wrap.append(input, menu)
		return wrap
	}

	/** Largest side of an image put in a message, in pixels (a photo from a phone is reduced). */
	const IMAGE_MAX_SIDE = 1600
	const IMAGE_MAX_BYTES = 5 * 1024 * 1024

	/**
	 * An image file as a data: URL for the editor. Photos larger than
	 * IMAGE_MAX_SIDE are reduced (JPEG); screenshots stay PNG when they are
	 * light enough; GIFs are kept as they are (animation).
	 */
	function imageDataUrl(file, maxSide = IMAGE_MAX_SIDE) {
		const read = (blob) => new Promise((resolve, reject) => {
			const r = new FileReader()
			r.onload = () => resolve(r.result)
			r.onerror = () => reject(new Error(_('Image illisible : {name}', { name: file.name })))
			r.readAsDataURL(blob)
		})
		const tooBig = () => new Error(_('Image trop lourde ({size}) : joignez-la plutôt en pièce jointe', { size: formatSize(file.size) }))
		if (file.type === 'image/gif') {
			if (file.size > IMAGE_MAX_BYTES) return Promise.reject(tooBig())
			return read(file)
		}
		return read(file).then((url) => new Promise((resolve, reject) => {
			const img = new Image()
			img.onerror = () => reject(new Error(_('Image illisible : {name}', { name: file.name })))
			img.onload = () => {
				const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight))
				if (scale === 1 && file.size <= (maxSide < IMAGE_MAX_SIDE ? 200 * 1024 : 1024 * 1024)) { resolve(url); return }
				const canvas = document.createElement('canvas')
				canvas.width = Math.max(1, Math.round(img.naturalWidth * scale))
				canvas.height = Math.max(1, Math.round(img.naturalHeight * scale))
				const ctx = canvas.getContext('2d')
				// JPEG has no transparency: white behind
				ctx.fillStyle = '#fff'
				ctx.fillRect(0, 0, canvas.width, canvas.height)
				ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
				let out = file.type === 'image/png' ? canvas.toDataURL('image/png') : ''
				if (!out || out.length * 0.75 > 1024 * 1024) out = canvas.toDataURL('image/jpeg', 0.85)
				if (out.length * 0.75 > IMAGE_MAX_BYTES) { reject(tooBig()); return }
				resolve(out)
			}
			img.src = url
		}))
	}

	/** account id -> its other signatures and defaults ({ list, new, reply }) */
	const signatureSets = new Map()
	async function loadSignatures(accountId) {
		try {
			signatureSets.set(accountId, await api('/accounts/' + accountId + '/signatures'))
		} catch (e) { /* the main signature only */ }
		return signatureSets.get(accountId)
	}
	/** The choices of an account's signatures: [value, label, html] ('' the main one, '-' none). */
	function signatureChoices(account) {
		const set = signatureSets.get(account && account.id) || { list: [] }
		const org = set.org && set.org.html ? set.org : null
		// the signature of the organisation, imposed: the only one
		if (org && org.mode === 'forced') return [['', _('Organisation'), org.html], ['-', _('Aucune'), '']]
		const own = account && account.signature ? signatureHtml(account.signature) : ''
		return [['', own || !org ? _('Principale') : _('Organisation'), own || (org ? org.html : '')]]
			.concat(org && own ? [['org', _('Organisation'), org.html]] : [])
			.concat(set.list.map((x) => [x.name, x.name, x.html]))
			.concat([['-', _('Aucune'), '']])
	}
	/** The signature a message starts with: « new » ones, or « reply » (answers, transfers). */
	function defaultSignature(account, kind) {
		const set = signatureSets.get(account && account.id)
		return set ? (kind === 'new' ? set.new : set.reply) : ''
	}
	// ------------------------------------------------------------------
	// « Envoi personnalisé » (publipostage): one message per recipient, with their name
	// ------------------------------------------------------------------

	function openMerge() {
		if (document.querySelector('.wm-overlay')) return
		const account = state.accounts.find((a) => a.id === state.accountId)
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { clearTimeout(timer); clearInterval(follow); overlay.remove(); document.removeEventListener('keydown', onKey, true) }
		const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() } }
		document.addEventListener('keydown', onKey, true)
		const list = h('textarea', { name: 'mergeList', rows: '6', placeholder: 'email;prenom;nom;societe\nclaire.martin@exemple.fr;Claire;Martin;Exemple SA' })
		const file = h('input', { type: 'file', accept: '.csv,.txt,text/csv,text/plain', hidden: true })
		const subject = h('input', { type: 'text', name: 'mergeSubject', placeholder: _('Objet, par exemple : Votre devis, {prenom}') })
		const body = h('textarea', { name: 'mergeBody', rows: '8', placeholder: _('Bonjour {prenom},\n\n…') })
		const withSignature = h('input', { type: 'checkbox', name: 'mergeSignature', checked: true })
		const info = h('p', { class: 'wm-muted wm-merge-info' })
		const preview = h('div', { class: 'wm-merge-preview' })
		const send = h('button', { type: 'button', class: 'primary wm-merge-send', disabled: true }, _('Envoyer'))
		const reports = h('ul', { class: 'wm-merge-reports' })
		const html = () => '<div>' + escapeHtml(body.value).split(/\n{2,}/).map((p) => p.replace(/\n/g, '<br>')).join('</div><div><br></div><div>') + '</div>'
			+ (withSignature.checked ? signatureBlock(account, '') : '')
		let count = 0
		let timer = null
		const check = () => {
			clearTimeout(timer)
			timer = setTimeout(async () => {
				if (!list.value.trim()) { info.textContent = ''; clear(preview); count = 0; send.disabled = true; return }
				try {
					const r = await api('/accounts/' + state.accountId + '/merge/preview', { method: 'POST', body: { list: list.value, subject: subject.value, html: html() } })
					count = r.count
					info.textContent = (r.count > 1 ? _('{count} destinataires', { count: r.count }) : _('{count} destinataire', { count: r.count }))
						+ ' · ' + _('champs : {fields}', { fields: r.columns.filter((c) => c !== 'email').map((c) => '{' + c + '}').join(' ') })
						+ (r.refusedCount ? ' · ' + _('{count} lignes sans adresse valide ignorées', { count: r.refusedCount }) : '')
						+ (r.count > r.max ? ' · ' + _('trop de destinataires ({max} au plus)', { max: r.max }) : '')
					clear(preview)
					if (r.first) {
						const frame = h('div', { class: 'wm-merge-preview-body' })
						frame.innerHTML = r.first.html // (filled on the server, its values escaped)
						preview.append(h('div', { class: 'wm-muted' }, _('Aperçu pour {email}', { email: r.first.email })), h('strong', {}, r.first.subject || _('(sans objet)')), frame)
					}
					send.disabled = !r.count || r.count > r.max || !subject.value.trim() || !body.value.trim()
					send.textContent = r.count ? (r.count > 1 ? _('Envoyer à {count} destinataires', { count: r.count }) : _('Envoyer à 1 destinataire')) : _('Envoyer')
				} catch (e) { info.textContent = e.message }
			}, 400)
		}
		;[list, subject, body].forEach((el) => el.addEventListener('input', check))
		withSignature.addEventListener('change', check)
		file.addEventListener('change', async () => {
			const f = file.files[0]
			if (!f) return
			list.value = await f.text()
			check()
		})
		const showReports = async () => {
			try {
				const r = await api('/accounts/' + state.accountId + '/merge')
				clear(reports)
				r.sendings.forEach((x) => reports.appendChild(h('li', { class: 'wm-merge-report' + (x.done ? ' done' : '') },
					h('strong', {}, x.subject), ' — ',
					x.done
						? _('terminé : {sent} envoyés sur {total}', { sent: x.sent, total: x.total })
						: _('en cours : {sent} envoyés, {left} à venir (quelques dizaines toutes les 5 minutes)', { sent: x.sent, left: x.left }),
					x.failed.length ? h('span', { class: 'wm-merge-failed' }, ' · ' + _('en échec : {list}', { list: x.failed.map((f) => f.email).join(', ') })) : null,
					x.done ? null : h('button', { type: 'button', class: 'wm-small', onclick: async () => {
						if (!window.confirm(_('Arrêter cet envoi ? Les messages pas encore partis ne seront pas envoyés.'))) return
						try { await api('/accounts/' + state.accountId + '/merge/' + x.id + '/stop', { method: 'POST' }); showReports() } catch (e) { toast(e.message, true) }
					} }, _('Arrêter')))))
			} catch (e) { /* no report */ }
		}
		const follow = setInterval(showReports, 15000)
		send.addEventListener('click', async () => {
			if (!window.confirm(_('Envoyer ce message, personnalisé, à {count} destinataires ? Chacun recevra le sien, sans voir les autres.', { count }))) return
			send.disabled = true
			try {
				const r = await api('/accounts/' + state.accountId + '/merge', { method: 'POST', body: { subject: subject.value, html: html(), list: list.value } })
				toast(r.done
					? _('{sent} messages envoyés', { sent: r.sent })
					: _('{sent} messages envoyés, les {left} autres suivront dans les prochaines minutes', { sent: r.sent, left: r.left }))
				showReports()
			} catch (e) { toast(e.message, true); send.disabled = false }
		})
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		overlay.appendChild(h('div', { class: 'wm-modal wm-merge', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Envoi personnalisé') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, '📨 ' + _('Envoi personnalisé')),
				h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			h('p', { class: 'wm-muted' }, _('Un message par destinataire, depuis {email}, chacun avec son nom : les champs {prenom}, {nom}, {societe} (et les autres colonnes de votre liste) sont remplis pour chacun. Les envois sont espacés pour rester sous les limites d\'Exchange.', { email: account ? account.email : '' })),
			h('label', { class: 'wm-field' }, h('span', {}, _('Destinataires (une ligne chacun, ou un fichier CSV)')), list),
			h('div', {}, h('button', { type: 'button', class: 'wm-small', onclick: () => file.click() }, '📄 ' + _('Importer un fichier CSV…')), file),
			info,
			h('label', { class: 'wm-field' }, h('span', {}, _('Objet')), subject),
			h('label', { class: 'wm-field' }, h('span', {}, _('Message')), body),
			h('label', { class: 'wm-radio' }, withSignature, ' ' + _('Ajouter ma signature')),
			preview,
			h('div', { class: 'wm-modal-actions' }, send, h('button', { type: 'button', onclick: close }, _('Fermer'))),
			h('h3', {}, _('Envois récents')),
			reports))
		document.body.appendChild(overlay)
		showReports()
		list.focus()
	}

	function signatureBlock(account, choice) {
		const found = signatureChoices(account).find((c) => c[0] === choice) || signatureChoices(account)[0]
		return found[2] ? '<div><br></div><div class="wm-signature">-- <br>' + found[2] + '</div>' : ''
	}

	/**
	 * « Autres signatures » of an account (« Courte », « Anglais »…), and the
	 * one new messages and answers start with; each can be changed in the message.
	 */
	function otherSignaturesEditor(a, mainEditor) {
		const box = h('details', { class: 'wm-signatures' }, h('summary', {}, '✍ ' + _('Autres signatures et signature par défaut')))
		const rows = h('div', { class: 'wm-signature-rows' })
		const editors = []
		const addRow = (name = '', html = '') => {
			const input = h('input', { type: 'text', name: 'signatureName', value: name, maxlength: '40', placeholder: _('Nom (Courte, Anglais…)') })
			const ed = signatureEditor(html)
			const entry = { input, ed }
			const row = h('div', { class: 'wm-signature-row' }, input, ed.el,
				h('button', { type: 'button', class: 'wm-small wm-signature-remove', onclick: () => { editors.splice(editors.indexOf(entry), 1); row.remove(); refreshChoices() } }, _('Retirer')))
			input.addEventListener('input', refreshChoices)
			editors.push(entry)
			rows.appendChild(row)
		}
		const pickNew = h('select', { name: 'signatureNew' })
		const pickReply = h('select', { name: 'signatureReply' })
		let wanted = { new: '', reply: '' }
		const refreshChoices = () => {
			const names = editors.map((x) => x.input.value.trim()).filter(Boolean)
			;[[pickNew, 'new'], [pickReply, 'reply']].forEach(([sel, k]) => {
				const v = sel.options.length ? sel.value : wanted[k]
				clear(sel)
				;[['', _('Principale')]].concat(names.map((n) => [n, n])).concat([['-', _('Aucune')]])
					.forEach(([val, label]) => sel.appendChild(h('option', { value: val, selected: val === v }, label)))
			})
		}
		const save = h('button', {
			type: 'button',
			class: 'wm-signatures-save',
			onclick: async () => {
				save.disabled = true
				try {
					const set = await api('/accounts/' + a.id + '/signatures', {
						method: 'POST',
						body: { list: editors.map((x) => ({ name: x.input.value, html: x.ed.value() })), new: pickNew.value, reply: pickReply.value },
					})
					signatureSets.set(a.id, set)
					toast(_('Signatures enregistrées'))
				} catch (e) { toast(e.message, true) } finally { save.disabled = false }
			},
		}, _('Enregistrer les signatures'))
		box.append(h('p', { class: 'wm-muted' }, _('La signature ci-dessus est la principale. Ajoutez-en d\'autres ; dans un message, « ✍ » permet d\'en changer.')),
			rows,
			h('button', { type: 'button', class: 'wm-small wm-signature-add', onclick: () => { addRow(); refreshChoices() } }, '＋ ' + _('Ajouter une signature')),
			h('label', { class: 'wm-field' }, h('span', {}, _('Nouveaux messages')), pickNew),
			h('label', { class: 'wm-field' }, h('span', {}, _('Réponses et transferts')), pickReply),
			h('div', { class: 'wm-compose-actions' }, save))
		const orgNote = h('div', { class: 'wm-org-signature-note', hidden: true })
		// (after its summary: the first child of a « details »)
		box.insertBefore(orgNote, box.children[1] || null)
		loadSignatures(a.id).then((set) => {
			if (!set) return
			// the signature of the organisation (set by the administrator)
			if (set.org && set.org.html) {
				orgNote.hidden = false
				orgNote.textContent = set.org.mode === 'forced'
					? '🏢 ' + _('Votre organisation impose sa signature, remplie avec votre profil Nextcloud : elle termine tous vos messages, à la place de celles-ci.')
					: '🏢 ' + _('Sans signature principale ici, celle de votre organisation est utilisée, remplie avec votre profil Nextcloud (nom, fonction, téléphone…).')
				const preview = h('div', { class: 'wm-org-signature-preview' })
				// (cleaned by the server, as every signature)
				preview.innerHTML = set.org.html
				orgNote.append(preview)
				box.open = true
			}
			wanted = { new: set.new, reply: set.reply }
			set.list.forEach((x) => addRow(x.name, x.html))
			refreshChoices()
			pickNew.value = set.new
			pickReply.value = set.reply
			if (set.list.length || set.new || set.reply) box.open = true
		})
		refreshChoices()
		return box
	}

	/** A signature from the editor (HTML), or one written in plain text before. */
	function signatureHtml(sig) {
		if (!sig) return ''
		return /<(div|p|br|b|strong|i|em|u|a|img|span|font|ul|ol|li|table|blockquote)\b[^>]*>/i.test(sig) ? sig : escapeHtml(sig).replace(/\n/g, '<br>')
	}

	/**
	 * The signature editor of an account: bold, italic, underline, links and
	 * a logo (an image, reduced to 400 pixels), like in Outlook.
	 */
	function signatureEditor(value) {
		const ed = h('div', { class: 'wm-editor wm-signature-editor', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true', 'aria-label': _('Signature') })
		ed.innerHTML = signatureHtml(value)
		const exec = (cmd, v) => { ed.focus(); document.execCommand(cmd, false, v) }
		let range = null
		const picker = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', hidden: true, name: 'signatureImage', 'aria-label': _('Ajouter une image à la signature') })
		const insert = async (list) => {
			for (const f of Array.from(list).filter((x) => /^image\/(png|jpeg|gif|webp)$/.test(x.type))) {
				try {
					const url = await imageDataUrl(f, 400)
					ed.focus()
					if (range) { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range); range = null }
					exec('insertHTML', '<img src="' + url + '" alt="' + escapeHtml(f.name || 'logo') + '">')
				} catch (e) { toast(e.message, true) }
			}
		}
		picker.addEventListener('change', () => { insert(picker.files); picker.value = '' })
		ed.addEventListener('paste', (e) => {
			const list = Array.from((e.clipboardData && e.clipboardData.files) || [])
			if (list.some((f) => f.type.startsWith('image/')) && !(e.clipboardData.types || []).includes('text/html')) { e.preventDefault(); insert(list) }
		})
		const tool = (label, title, action) => h('button', { type: 'button', class: 'wm-editor-btn', title, 'aria-label': title, onmousedown: (e) => e.preventDefault(), onclick: action }, label)
		const bar = h('div', { class: 'wm-editor-bar', role: 'toolbar', 'aria-label': _('Mise en forme de la signature') },
			tool(_('G'), _('Gras'), () => exec('bold')),
			tool('I', _('Italique'), () => exec('italic')),
			tool(_('S'), _('Souligné'), () => exec('underline')),
			tool('🔗', _('Insérer un lien'), () => {
				const sel = window.getSelection()
				const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null
				const url = (window.prompt(_('Adresse du lien (https://…)'), 'https://') || '').trim()
				if (!/^(https?:\/\/|mailto:)\S+$/i.test(url)) return
				ed.focus()
				if (r) { sel.removeAllRanges(); sel.addRange(r) }
				if (r && !r.collapsed) exec('createLink', url)
				else exec('insertHTML', '<a href="' + escapeHtml(url) + '">' + escapeHtml(url) + '</a>')
			}),
			tool('🖼', _('Ajouter une image (logo)'), () => {
				const sel = window.getSelection()
				range = sel && sel.rangeCount && ed.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
				picker.click()
			}),
			tool('⌫', _('Effacer la mise en forme'), () => { exec('removeFormat'); exec('unlink') }),
			picker)
		return {
			el: h('div', { class: 'wm-editor-wrap wm-signature-wrap' }, bar, ed),
			// empty editor: no signature
			value: () => (ed.textContent.trim() || ed.querySelector('img') ? ed.innerHTML : ''),
		}
	}

	/**
	 * « Ignorer la conversation » (as in Outlook): the conversation leaves the folders for the
	 * deleted items, and its next messages go there directly. « Annuler » brings it back.
	 */
	async function ignoreConversation(m) {
		const accountId = state.accountId
		const send = (ignore) => api('/accounts/' + accountId + '/conversation/ignore', { method: 'POST', body: { conversationId: m.conversationId, ignore } })
		try {
			await send(true)
		} catch (e) { toast(e.message, true); return }
		if (accountId !== state.accountId) return
		removeFromList([m.id])
		toast(_('Conversation ignorée : ses messages, et les suivants, vont dans les éléments supprimés'), false, {
			label: _('Annuler'),
			run: async () => {
				try {
					await send(false)
					toast(_('La conversation n\'est plus ignorée'))
				} catch (e) { toast(e.message, true) }
				if (accountId === state.accountId) { loadFolders(); loadMessages(true) }
			},
		})
		// the other messages of the conversation shown in the list
		loadFolders()
		loadMessages(true)
	}

	/** At most this many messages forwarded at once as attachments. */
	const FORWARD_MAX = 20

	/**
	 * « Transférer en pièce jointe »: a new message with each message attached whole, as an .eml
	 * file (with its own attachments; Outlook, Thunderbird… open it as a message).
	 */
	async function forwardAsAttachment(messages) {
		const list = (messages || []).filter((m) => m && m.id && !m.isMeeting)
		if (!list.length) return
		if (list.length > FORWARD_MAX) { toast(_('{count} messages au plus à la fois', { count: FORWARD_MAX }), true); return }
		const accountId = state.accountId
		toast(list.length > 1 ? _('Préparation de {count} messages…', { count: list.length }) : _('Préparation du message…'))
		try {
			const used = new Set()
			const files = []
			for (const m of list) {
				const url = OC.generateUrl('/apps/webmail/api/accounts/' + accountId + '/message/eml') + '?' + new URLSearchParams({ itemId: m.id })
				const res = await fetch(url, { headers: { requesttoken: OC.requestToken }, credentials: 'same-origin' })
				if (!res.ok) throw new Error(_('Impossible de joindre « {subject} »', { subject: m.subject || _('(sans objet)') }))
				// a file name from the subject: no folder separators, unique
				let base = (m.subject || _('message')).replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || _('message')
				let name = base + '.eml'
				for (let n = 2; used.has(name.toLowerCase()); n++) name = base + ' (' + n + ').eml'
				used.add(name.toLowerCase())
				files.push(new File([await res.blob()], name, { type: 'message/rfc822' }))
			}
			if (accountId !== state.accountId) return
			const subject = list.length === 1
				? (/^(tr|fw|fwd)\s?:/i.test(list[0].subject || '') ? list[0].subject : _('TR : ') + (list[0].subject || ''))
				: _('TR : {count} messages', { count: list.length })
			openCompose('new', null, { subject, files })
		} catch (e) {
			toast(e.message, true)
		}
	}

	/**
	 * Under the text of an answer or a forward: the message answered, with what it quotes
	 * (Exchange adds it under the text when the message goes).
	 */
	function composeHistory(original, mode) {
		const people = (list) => (list || []).map(personLabel).join(', ')
		const line = (label, value) => value ? h('div', {}, h('strong', {}, label + ' '), value) : null
		const frameSlot = h('div', { class: 'wm-history-body' })
		const box = h('details', { class: 'wm-compose-history', open: true },
			h('summary', {}, mode === 'forward'
				? _('Message transféré, avec ses pièces jointes (ajouté sous votre texte à l\'envoi)')
				: _('Historique de la conversation (cité sous votre réponse à l\'envoi)')),
			h('div', { class: 'wm-history-head' },
				line(_('De :'), original.from ? personLabel(original.from) : ''),
				line(_('Envoyé :'), original.date ? formatDate(original.date, true) : ''),
				line(_('À :'), people(original.to)),
				line(_('Cc :'), people(original.cc)),
				line(_('Objet :'), original.subject || '')),
			frameSlot)
		const show = (html) => { clear(frameSlot); frameSlot.appendChild(bodyFrame(html || '')) }
		if (original.body !== undefined) show(original.body)
		else {
			// (a message of the list: its text read first)
			frameSlot.appendChild(h('div', { class: 'wm-loading' }, _('Chargement…')))
			api('/accounts/' + state.accountId + '/message', { query: { itemId: original.id } })
				.then((full) => show(full.body), () => show(''))
		}
		return box
	}

	/**
	 * A message being written, moved into a window of its own over the app (moved by its title bar,
	 * folded to its bar, put back in the pane). The form itself is moved: nothing written is lost.
	 */
	function floatCompose(form, title, onDock, onClose) {
		return floatWindow({ content: form, title: '✉ ' + title, className: 'wm-compose-float', onDock, onClose })
	}

	/** windows over the app: the one last used on top, each new one a little offset */
	let floatZ = 8000
	/**
	 * A window over the app (a message being written, or one read): moved by its title bar, folded
	 * to it, put back in the pane (onDock) or closed (✕, when onDock is not given).
	 */
	function floatWindow({ content, title, className, onDock, onClose }) {
		const body = h('div', { class: 'wm-float-body' })
		const foldBtn = h('button', { type: 'button', class: 'wm-float-fold', title: _('Réduire'), 'aria-label': _('Réduire') }, '▁')
		const dockBtn = onDock
			? h('button', { type: 'button', class: 'wm-float-dock', title: _('Remettre dans le volet'), 'aria-label': _('Remettre dans le volet') }, '⇲')
			: h('button', { type: 'button', class: 'wm-float-close', title: _('Fermer'), 'aria-label': _('Fermer') }, '✕')
		const bar = h('div', { class: 'wm-float-bar' }, h('span', { class: 'wm-float-title' }, title), foldBtn, dockBtn)
		const win = h('div', { class: 'wm-float ' + className, role: 'dialog', 'aria-label': title }, bar, body)
		const last = [...root.querySelectorAll('.wm-float')].filter((w) => !w.hidden).pop()
		win.style.zIndex = String(++floatZ)
		win.addEventListener('pointerdown', () => { win.style.zIndex = String(++floatZ) }, true)
		body.appendChild(content)
		root.appendChild(win)
		// in cascade: under the title bar of the last one (which stays in view), a little to its left
		if (last && window.innerWidth > 700) {
			const r = last.getBoundingClientRect()
			const w = win.getBoundingClientRect()
			const top = Math.min(r.top + 40, window.innerHeight - 160)
			win.style.top = top + 'px'
			win.style.left = Math.max(8, r.left - 40) + 'px'
			win.style.right = 'auto'
			win.style.bottom = 'auto'
			win.style.height = Math.min(w.height, window.innerHeight - top - 8) + 'px'
		}
		const form = content
		const api2 = {
			win,
			dock: () => { win.remove(); onDock() },
			close: () => { win.remove(); if (onClose) onClose() },
			hide: () => { win.hidden = true },
			show: () => { win.hidden = false; if (!body.contains(form)) body.appendChild(form) },
		}
		dockBtn.addEventListener('click', onDock ? api2.dock : api2.close)
		foldBtn.addEventListener('click', () => {
			const folded = win.classList.toggle('folded')
			foldBtn.textContent = folded ? '▢' : '▁'
			foldBtn.title = folded ? _('Agrandir') : _('Réduire')
			foldBtn.setAttribute('aria-label', foldBtn.title)
		})
		// moved by its title bar (kept inside the window of the browser). Smoothly: the pointer is
		// captured by the bar (the frames of the page no longer swallow its moves), the window follows
		// by a transform once per frame, its position set only when let go.
		bar.addEventListener('pointerdown', (e) => {
			if (e.button !== 0 || e.target.closest('button')) return
			e.preventDefault()
			const r = win.getBoundingClientRect()
			const dx = e.clientX - r.left
			const dy = e.clientY - r.top
			win.style.left = r.left + 'px'
			win.style.top = r.top + 'px'
			win.style.right = 'auto'
			win.style.bottom = 'auto'
			let x = r.left
			let y = r.top
			let frame = 0
			try { bar.setPointerCapture(e.pointerId) } catch (err) { /* moves still followed */ }
			win.classList.add('wm-float-moving')
			const move = (ev) => {
				x = Math.min(Math.max(0, ev.clientX - dx), window.innerWidth - 80)
				y = Math.min(Math.max(0, ev.clientY - dy), window.innerHeight - 40)
				if (!frame) {
					frame = requestAnimationFrame(() => {
						frame = 0
						win.style.transform = 'translate3d(' + (x - r.left) + 'px,' + (y - r.top) + 'px,0)'
					})
				}
			}
			const up = () => {
				bar.removeEventListener('pointermove', move)
				bar.removeEventListener('pointerup', up)
				bar.removeEventListener('pointercancel', up)
				if (frame) cancelAnimationFrame(frame)
				frame = 0
				win.classList.remove('wm-float-moving')
				win.style.transform = ''
				win.style.left = x + 'px'
				win.style.top = y + 'px'
			}
			bar.addEventListener('pointermove', move)
			bar.addEventListener('pointerup', up)
			bar.addEventListener('pointercancel', up)
		})
		return api2
	}

	/**
	 * A message read in a window of its own (several at once): its headers, its attachments, its text,
	 * and the buttons to answer. The list and the pane stay free.
	 */
	function openMessageWindow(m) {
		const accountId = state.accountId
		const people = (list) => (list || []).map(personLabel).join(', ')
		const line = (label, value) => value ? h('div', { class: 'wm-header-line' }, h('span', { class: 'wm-header-label' }, label), value) : null
		const files = (m.attachments || []).filter((a) => !a.isInline)
		const content = h('div', { class: 'wm-read-window', dataset: { id: m.id } },
			h('div', { class: 'wm-read-actions' },
				h('button', { type: 'button', class: 'primary wm-small', onclick: () => openCompose('reply', m) }, '↩ ' + _('Répondre')),
				h('button', { type: 'button', class: 'wm-small', onclick: () => openCompose('replyAll', m) }, '↩↩ ' + _('Répondre à tous')),
				h('button', { type: 'button', class: 'wm-small', onclick: () => openCompose('forward', m) }, '↪ ' + _('Transférer')),
				h('button', { type: 'button', class: 'wm-small', onclick: () => printMessage(m) }, '🖨 ' + _('Imprimer'))),
			h('header', { class: 'wm-message-header' },
				h('h2', { class: 'wm-subject' }, m.subject || _('(sans objet)')),
				line(_('De'), personLabel(m.from)),
				line(_('À'), people(m.to)),
				line('Cc', people(m.cc)),
				h('div', { class: 'wm-header-line wm-muted' }, formatDate(m.date, true))),
			files.length ? h('ul', { class: 'wm-read-attachments' }, files.map((a) => h('li', {},
				a.isItem ? '✉ ' + a.name : h('a', {
					href: OC.generateUrl(BASE + '/accounts/' + accountId + '/attachment') + '?attachmentId=' + encodeURIComponent(a.id),
					download: a.name,
				}, '📎 ' + a.name),
				a.size ? h('span', { class: 'wm-muted' }, ' (' + formatSize(a.size) + ')') : null))) : null,
			bodyFrame(m.body || ''))
		floatWindow({ content, title: '📨 ' + (m.subject || _('(sans objet)')), className: 'wm-read-float' })
	}

	function openCompose(mode, original, prefill) {
		if (!state.accountId) { openAccountSettings(); return }
		if (state.module !== 'mail') {
			state.module = 'mail'
			root.dataset.module = 'mail'
			renderNav()
			if (state.folders.length === 0) loadFolders()
			loadMessages(true)
		}
		setView('detail')
		clear(detailEl)
		const account = state.accounts.find((a) => a.id === state.accountId)
		const ncFiles = (prefill && prefill.ncFiles ? prefill.ncFiles.slice() : []) // paths from Nextcloud Files

		const titles = { new: _('Nouveau message'), reply: _('Répondre'), replyAll: _('Répondre à tous'), forward: _('Transférer'), draft: _('Brouillon') }
		// sender: the account, or one of its shared mailboxes (by default the one the original message is in)
		const mailboxes = shared.accountId === state.accountId ? shared.list : []
		const fromMailbox = original && mailboxes.find((mb) => (mb.folders || []).some((f) => f.id === original.folderId))
		const defaultFrom = (fromMailbox || (mode === 'new' && currentMailbox()) || null)
		const fromSelect = mailboxes.length ? h('select', { name: 'from', class: 'wm-from', 'aria-label': _('De') },
			h('option', { value: account ? account.email : '' }, account ? account.email : ''),
			mailboxes.map((mb) => h('option', { value: mb.email, selected: defaultFrom === mb }, mb.name !== mb.email ? mb.name + ' <' + mb.email + '>' : mb.email))) : null
		const fromField = fromSelect
			? h('label', { class: 'wm-muted wm-from-label' }, _('De :') + ' ', fromSelect)
			: h('span', { class: 'wm-muted' }, _('De :') + ' ' + (account ? account.email : ''))
		const isResponse = mode === 'reply' || mode === 'replyAll'
		// a draft opened from « Brouillons »: original is the draft itself
		const isDraft = mode === 'draft'
		let draftId = isDraft ? original.id : null

		const to = h('input', { type: 'text', name: 'to', placeholder: _('adresse@exemple.fr') + ', …', autocomplete: 'email', multiple: true })
		const cc = h('input', { type: 'text', name: 'cc', placeholder: '' })
		const bcc = h('input', { type: 'text', name: 'bcc', placeholder: '' })
		const subject = h('input', { type: 'text', name: 'subject' })
		// « Copie cachée automatique »: said, and can be left out for this message
		const autoBccSkip = h('input', { type: 'checkbox', name: 'noAutoBcc' })
		const autoBccList = h('span', { class: 'wm-autobcc-list' })
		const autoBccNote = h('div', { class: 'wm-autobcc-note wm-muted', hidden: true },
			'🕶 ', _('Copie cachée automatique :'), ' ', autoBccList, ' ',
			h('label', { class: 'wm-autobcc-skip' }, autoBccSkip, ' ', _('pas pour ce message')))
		let autoBccRules = []
		const showAutoBcc = () => {
			const extra = autoBccExtra(autoBccRules, (state.accounts.find((a) => a.id === state.accountId) || {}).email || '', [to.value, cc.value], bcc.value)
			autoBccList.textContent = extra.join(', ')
			autoBccNote.hidden = !extra.length
		}
		loadAutoBcc(state.accountId).then((rules) => { autoBccRules = rules; showAutoBcc() }, () => {})
		;[to, cc, bcc].forEach((f) => f.addEventListener('input', () => { if (autoBccRules.length) showAutoBcc() }))
		const body = h('div', {
			class: 'wm-editor',
			contenteditable: 'true',
			role: 'textbox',
			'aria-multiline': 'true',
			'aria-label': _('Message'),
			spellcheck: 'true',
		})
		const files = h('input', { type: 'file', multiple: true, class: 'wm-file-input', 'aria-label': _('Joindre des fichiers') })
		const attachList = h('ul', { class: 'wm-compose-attachments' })
		const importance = h('select', { name: 'importance', 'aria-label': _('Importance') },
			h('option', { value: 'Normal' }, _('Importance normale')),
			h('option', { value: 'High' }, _('Importance haute')),
			h('option', { value: 'Low' }, _('Importance faible')))

		// « Signature : » the one the message starts with, changed in place
		const sigKind = mode === 'new' ? 'new' : 'reply'
		const signaturePick = h('select', {
			name: 'signature',
			class: 'wm-signature-pick',
			title: _('Signature'),
			'aria-label': _('Signature'),
			onchange: () => {
				const block = signatureBlock(account, signaturePick.value)
				const old = body.querySelector('.wm-signature')
				const tmp = h('div', {})
				tmp.innerHTML = block
				if (old) {
					// (the empty line before it goes with it)
					const prev = old.previousElementSibling
					if (prev && prev.tagName === 'DIV' && prev.innerHTML === '<br>') prev.remove()
					old.replaceWith(...tmp.childNodes)
				} else if (block) {
					const quote = body.querySelector('blockquote, .wm-quoted')
					quote ? quote.before(...tmp.childNodes) : body.append(...tmp.childNodes)
				}
			},
		}, signatureChoices(account).map(([v, label]) => h('option', { value: v, selected: v === defaultSignature(account, sigKind) }, '✍ ' + label)))
		if (signatureChoices(account).length <= 2 && !(account && account.signature)) signaturePick.hidden = true

		const textHtml = (t) => escapeHtml(t).replace(/\n/g, '<br>')
		const addresses = (list) => (list || []).map((p) => (p.name && p.name !== p.email ? p.name + ' <' + p.email + '>' : p.email)).join(', ')
		if (isDraft) {
			to.value = addresses(original.to)
			cc.value = addresses(original.cc)
			bcc.value = addresses(original.bcc)
			subject.value = original.subject || ''
			importance.value = original.importance || 'Normal'
			body.innerHTML = original.body || ''
		} else {
			if (original) {
				const prefix = mode === 'forward' ? _('TR : ') : _('RE : ')
				subject.value = /^(re|tr|fw|fwd)\s?:/i.test(original.subject || '') ? original.subject : prefix + (original.subject || '')
				subject.disabled = true
			}
			body.innerHTML = '<div><br></div>' + signatureBlock(account, signaturePick.value)
			if (prefill) {
				if (prefill.to) to.value = prefill.to
				if (prefill.cc) cc.value = prefill.cc
				if (prefill.bcc) bcc.value = prefill.bcc
				if (prefill.subject) subject.value = prefill.subject
				if (prefill.body) body.innerHTML = '<div>' + textHtml(prefill.body) + '</div>' + body.innerHTML
				// an « Envoi récurrent » opened to be changed: its text as it was (signature included)
				if (prefill.bodyHtml !== undefined) body.innerHTML = prefill.bodyHtml
			}
		}

		// ---- formatting toolbar (bold, italic, underline, lists, link, quote, clear)
		const exec = (cmd, value) => { body.focus(); document.execCommand(cmd, false, value) }
		const tool = (label, title, action) => h('button', {
			type: 'button',
			class: 'wm-editor-btn',
			title,
			'aria-label': title,
			onmousedown: (e) => e.preventDefault(), // keep the selection in the text
			onclick: action,
		}, label)
		let savedImageRange = null
		const imagePicker = h('input', { type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp', multiple: true, hidden: true, name: 'inlineImages', 'aria-label': _('Insérer une image') })
		const editorBar = h('div', { class: 'wm-editor-bar', role: 'toolbar', 'aria-label': _('Mise en forme') },
			tool(_('G'), _('Gras (Ctrl+B)'), () => exec('bold')),
			tool('I', _('Italique (Ctrl+I)'), () => exec('italic')),
			tool(_('S'), _('Souligné (Ctrl+U)'), () => exec('underline')),
			tool('•', _('Liste à puces'), () => exec('insertUnorderedList')),
			tool('1.', _('Liste numérotée'), () => exec('insertOrderedList')),
			tool('🔗', _('Insérer un lien'), () => {
				const sel = window.getSelection()
				const range = sel && sel.rangeCount ? sel.getRangeAt(0) : null
				const url = (window.prompt(_('Adresse du lien (https://…)'), 'https://') || '').trim()
				if (!/^(https?:\/\/|mailto:)\S+$/i.test(url)) return
				body.focus()
				if (range) { sel.removeAllRanges(); sel.addRange(range) }
				if (range && !range.collapsed) exec('createLink', url)
				else exec('insertHTML', '<a href="' + escapeHtml(url) + '">' + escapeHtml(url) + '</a>')
			}),
			tool('❝', _('Citation'), () => exec('formatBlock', 'blockquote')),
			tool('🖼', _('Insérer une image dans le texte (ou coller une capture d\'écran)'), () => {
				const sel = window.getSelection()
				savedImageRange = sel && sel.rangeCount && body.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
				imagePicker.click()
			}),
			tool('⌫', _('Effacer la mise en forme'), () => { exec('removeFormat'); exec('unlink') }),
			tool('📄', _('Modèles de réponse'), (e) => openTemplateMenu(e.currentTarget)),
			tool('📅', _('Proposer des créneaux de rendez-vous (vos disponibilités ; le destinataire choisit, l\'invitation part toute seule)'), () => {
				const sel = window.getSelection()
				const range = sel && sel.rangeCount && body.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
				proposeSlots(subject.value.trim(), (html) => {
					body.focus()
					if (range) { const s2 = window.getSelection(); s2.removeAllRanges(); s2.addRange(range) }
					document.execCommand('insertHTML', false, html)
					changed()
				})
			}),
			imagePicker)

		// ---- reply templates: insert one where the cursor is, or keep this text as one
		const editorText = () => {
			const copy = body.cloneNode(true)
			copy.querySelectorAll('.wm-signature').forEach((n) => n.remove())
			return copy.innerHTML
		}
		let templateMenu = null
		const closeTemplateMenu = () => {
			if (!templateMenu) return
			templateMenu.remove()
			templateMenu = null
			document.removeEventListener('mousedown', outsideMenu, true)
		}
		const outsideMenu = (e) => { if (templateMenu && !templateMenu.contains(e.target) && !e.target.closest('.wm-editor-btn')) closeTemplateMenu() }
		/** who and what a template is filled with: the person answered, or the first one written to */
		function templateContext() {
			let person = null
			if (isResponse && original) person = (original.replyTo && original.replyTo[0]) || original.from
			else {
				const firstTo = to.value.split(/[,;]/).map((x) => x.trim()).filter(Boolean)[0] || ''
				const mm = firstTo.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/)
				if (mm) person = { name: mm[1].trim(), email: mm[2].trim() }
				else if (firstTo.includes('@')) person = { name: '', email: firstTo }
			}
			return { person, subject: subject.value || (original && original.subject) || '', date: original && original.date, me: myName() }
		}
		async function openTemplateMenu(button) {
			if (templateMenu) { closeTemplateMenu(); return }
			const sel = window.getSelection()
			const range = sel && sel.rangeCount && body.contains(sel.anchorNode) ? sel.getRangeAt(0) : null
			const menu = templateMenu = h('div', { class: 'wm-template-menu', role: 'menu', 'aria-label': _('Modèles de réponse') },
				h('div', { class: 'wm-center' }, h('span', { class: 'icon-loading-small' })))
			menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.stopPropagation(); closeTemplateMenu(); button.focus() } })
			button.parentNode.appendChild(menu)
			document.addEventListener('mousedown', outsideMenu, true)
			let list = []
			try { list = await loadTemplates() } catch (e) { toast(e.message, true) }
			if (templateMenu !== menu) return
			clear(menu)
			if (!list.length) menu.appendChild(h('p', { class: 'wm-muted' }, _('Aucun modèle pour l\'instant : écrivez un texte, puis « Enregistrer ce texte comme modèle ».')))
			list.forEach((t) => menu.appendChild(h('button', {
				type: 'button',
				role: 'menuitem',
				class: 'wm-template-item',
				title: _('Insérer « {name} »', { name: t.name }),
				onclick: () => {
					closeTemplateMenu()
					body.focus()
					if (range) { const s2 = window.getSelection(); s2.removeAllRanges(); s2.addRange(range) }
					document.execCommand('insertHTML', false, fillTemplateFields(t.html, templateContext(), true))
					changed()
				},
			}, t.name)))
			menu.appendChild(h('p', { class: 'wm-muted wm-template-fields' }, _('Dans un modèle, ces champs sont remplis à l\'insertion : {fields}', { fields: '{prénom} {nom} {destinataire} {objet} {date du message} {aujourd\'hui} {mon nom}' })))
			menu.appendChild(h('hr'))
			menu.appendChild(h('button', {
				type: 'button',
				role: 'menuitem',
				class: 'wm-template-save',
				onclick: async () => {
					const html = editorText()
					if (!html.replace(/<[^>]*>|&nbsp;|\s/g, '') && !/<img/i.test(html)) { toast(_('Écrivez d\'abord le texte du modèle'), true); return }
					const name = (window.prompt(_('Nom du modèle'), subject.value || '') || '').trim()
					if (!name) return
					closeTemplateMenu()
					try {
						await saveTemplate({ name, html })
						toast(_('Modèle « {name} » enregistré', { name }))
					} catch (e) { toast(e.message, true) }
				},
			}, '＋ ' + _('Enregistrer ce texte comme modèle')))
			menu.appendChild(h('button', { type: 'button', role: 'menuitem', class: 'wm-template-manage', onclick: () => { closeTemplateMenu(); openAccountSettings() } }, '⚙️ ' + _('Gérer les modèles')))
			const first = menu.querySelector('button')
			if (first) first.focus()
		}
		body.addEventListener('keydown', (e) => {
			if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit() }
		})

		// ---- images in the text: pasted (screenshot), dropped, or chosen; sent as inline images (cid:)
		async function insertImages(list) {
			const images = Array.from(list).filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type))
			for (const f of images) {
				try {
					const url = await imageDataUrl(f)
					body.focus()
					if (savedImageRange) { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(savedImageRange); savedImageRange = null }
					exec('insertHTML', '<img src="' + url + '" alt="' + escapeHtml(f.name && f.name !== 'image.png' ? f.name : 'image') + '" style="max-width:100%">')
				} catch (e) {
					toast(e.message, true)
				}
			}
			return images.length
		}
		body.addEventListener('paste', (e) => {
			const items = Array.from((e.clipboardData && e.clipboardData.files) || [])
			// a copied file or screenshot (the HTML of a copied web page keeps its own images)
			if (items.some((f) => f.type.startsWith('image/')) && !(e.clipboardData.types || []).includes('text/html')) {
				e.preventDefault()
				insertImages(items)
			}
		})
		body.addEventListener('dragover', (e) => {
			if (e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')) e.preventDefault()
		})
		body.addEventListener('drop', (e) => {
			const list = Array.from((e.dataTransfer && e.dataTransfer.files) || [])
			if (!list.some((f) => f.type.startsWith('image/'))) return
			e.preventDefault()
			e.stopPropagation()
			// where the image was dropped
			const range = document.caretRangeFromPoint ? document.caretRangeFromPoint(e.clientX, e.clientY) : null
			if (range) { const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range) }
			insertImages(list)
			// the other files are attached as usual
			const others = list.filter((f) => !/^image\/(png|jpeg|gif|webp)$/.test(f.type))
			if (others.length) {
				const dt = new DataTransfer()
				Array.from(files.files).concat(others).forEach((f) => dt.items.add(f))
				files.files = dt.files
				renderAttachList()
				persistFiles()
			}
		})
		imagePicker.addEventListener('change', () => { insertImages(imagePicker.files); imagePicker.value = '' })

		// ---- Nextcloud share links instead of heavy attachments
		// where the user was typing, to put the links there
		let lastRange = null
		const trackCaret = () => {
			if (!body.isConnected) { document.removeEventListener('selectionchange', trackCaret); return }
			const sel = window.getSelection()
			if (sel && sel.rangeCount && body.contains(sel.getRangeAt(0).commonAncestorContainer)) lastRange = sel.getRangeAt(0).cloneRange()
		}
		document.addEventListener('selectionchange', trackCaret)
		const insertLinks = (links) => {
			const html = links.map((l) => '<div>' + (l.isFolder ? '📁 ' : '📎 ') + '<a href="' + escapeHtml(l.url) + '">' + escapeHtml(l.name) + '</a>'
				+ (l.isFolder ? '' : ' (' + formatSize(l.size) + ')')
				+ (l.expires ? ' — ' + _('lien valable jusqu\'au {date}', { date: new Date(l.expires + 'T12:00:00').toLocaleDateString(locale(), { day: 'numeric', month: 'long', year: 'numeric' }) }) : '')
				+ (l.password ? ' — ' + _('protégé par un mot de passe') : '')
				+ '</div>').join('')
			const tmp = document.createElement('div')
			tmp.innerHTML = html
			const nodes = [...tmp.childNodes]
			if (lastRange && body.contains(lastRange.commonAncestorContainer)) {
				// after the block where the caret was
				let block = lastRange.endContainer
				while (block.parentNode && block.parentNode !== body) block = block.parentNode
				if (block === body) body.prepend(...nodes)
				else block.after(...nodes)
			} else {
				// before the signature, else at the end of the text
				const sig = [...body.children].find((d) => /^--\s/.test(d.textContent))
				const anchor = sig && sig.previousElementSibling && !sig.previousElementSibling.textContent.trim() ? sig.previousElementSibling : sig
				if (anchor) anchor.before(...nodes)
				else body.append(...nodes)
			}
			changed()
		}
		// protection of the links made: an expiry, a password (passed on another way, never in the message)
		const linkExpiry = h('select', { name: 'linkExpiry', 'aria-label': _('Expiration des liens') },
			h('option', { value: '' }, _('Sans expiration')),
			[7, 30, 90].map((n) => h('option', { value: String(n) }, _('Expire dans {count} jours', { count: n }))))
		const linkPassword = h('input', { type: 'checkbox', name: 'linkPassword' })
		const linkOptions = h('details', { class: 'wm-link-options' },
			h('summary', {}, '🔒 ' + _('Protéger les liens')),
			linkExpiry, h('label', { class: 'wm-radio' }, linkPassword, ' ' + _('Mot de passe')))
		const expiryDate = () => {
			if (!linkExpiry.value) return ''
			const d = new Date(Date.now() + parseInt(linkExpiry.value, 10) * 86400000)
			return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
		}
		const showPassword = (l) => {
			const copy = () => { try { navigator.clipboard.writeText(l.password) } catch (e) { /* shown anyway */ } }
			toast(_('Mot de passe du lien « {name} » : {password} — à transmettre autrement (téléphone, Matrix…)', { name: l.name, password: l.password }), false, { label: _('Copier'), run: copy })
		}
		const shareLinks = async (paths) => {
			const links = []
			for (const path of paths) {
				try {
					links.push(await api('/share-link', { method: 'POST', body: { path, expires: expiryDate(), password: linkPassword.checked } }))
				} catch (e) {
					toast(e.message, true)
				}
			}
			if (links.length) {
				insertLinks(links)
				toast(links.length > 1 ? _('{count} liens ajoutés au message', { count: links.length }) : _('Lien ajouté au message'))
				links.filter((l) => l.password).forEach(showPassword)
			}
			return links.length === paths.length
		}
		const pickLinks = () => {
			if (!(OC.dialogs && OC.dialogs.filepicker)) { toast(_('Sélecteur de fichiers indisponible'), true); return }
			OC.dialogs.filepicker(_('Envoyer un lien Nextcloud'), (paths) => {
				shareLinks((Array.isArray(paths) ? paths : [paths]).filter(Boolean))
			}, true, null, true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		}
		// a file of the computer: put in Files (« Pièces jointes envoyées »), then its link
		const LINK_FOLDER = _('Pièces jointes envoyées')
		const uploadAsLink = async (file, button) => {
			button.disabled = true
			button.textContent = _('Envoi dans Fichiers…')
			try {
				const base = OC.linkToRemote('dav') + '/files/' + encodeURIComponent(OC.getCurrentUser().uid) + '/' + encodeURIComponent(LINK_FOLDER)
				const headers = { requesttoken: OC.requestToken }
				await fetch(base, { method: 'MKCOL', headers }) // 405 when it exists already
				const name = file.name.replace(/[\\/]/g, '_')
				const put = await fetch(base + '/' + encodeURIComponent(name), { method: 'PUT', headers, body: file })
				if (!put.ok) throw new Error(_('Dépôt dans Fichiers impossible ({status})', { status: put.status }))
				if (await shareLinks(['/' + LINK_FOLDER + '/' + name])) {
					const dt = new DataTransfer()
					Array.from(files.files).filter((f) => f !== file).forEach((f) => dt.items.add(f))
					files.files = dt.files
					renderAttachList()
				}
			} catch (e) {
				toast(e.message, true)
				button.disabled = false
				button.textContent = '🔗 ' + _('Envoyer en lien')
			}
		}
		// warned from 60 % of the most the administrator allows (15 MB of 25): the encoding
		// makes the message about a third larger, and Exchange may refuse it
		const HEAVY = Math.round(state.maxAttachments * 0.6)

		// files kept in Exchange with the draft (a new message, or a draft opened from « Brouillons »);
		// a reply or a forward is created again at each save: its files are sent with it
		const keepsFiles = mode === 'new' || isDraft
		let savedAtts = isDraft ? (original.attachments || []).filter((a) => !a.isInline && !a.isItem).map((a) => ({ id: a.id, name: a.name, size: a.size })) : []
		let persisting = Promise.resolve()
		const persistFiles = () => {
			persisting = persisting.then(async () => {
				if (!keepsFiles || closed) return
				// heavy files stay here: they may still be sent as a Nextcloud link
				const local = Array.from(files.files).filter((f) => f.size < HEAVY)
				const paths = ncFiles.slice()
				if (!local.length && !paths.length) return
				if (!draftId) { dirty = true; await saveDraft() }
				if (!draftId) return
				const fd = new FormData()
				fd.append('draftId', draftId)
				local.forEach((f) => fd.append('files[]', f, f.name))
				paths.forEach((p) => fd.append('filePaths[]', p))
				draftStatus.textContent = _('Enregistrement des pièces jointes…')
				try {
					const r = await api('/accounts/' + state.accountId + '/draft/attachments', { method: 'POST', body: fd })
					savedAtts = r.attachments
					const dt = new DataTransfer()
					Array.from(files.files).filter((f) => !local.includes(f)).forEach((f) => dt.items.add(f))
					files.files = dt.files
					ncFiles.splice(0, ncFiles.length, ...ncFiles.filter((p) => !paths.includes(p)))
					draftStatus.textContent = _('Pièces jointes enregistrées dans le brouillon')
				} catch (e) {
					draftStatus.textContent = _('Pièces jointes non enregistrées : {error} (elles partiront avec le message)', { error: e.message })
				}
				renderAttachList()
			})
			return persisting
		}

		const renderAttachList = () => {
			clear(attachList)
			savedAtts.forEach((a) => attachList.appendChild(h('li', { class: 'wm-draft-att', dataset: { id: a.id } },
				'📎 ' + a.name + (a.size ? ' (' + formatSize(a.size) + ')' : '') + ' ',
				h('span', { class: 'wm-muted' }, '· ' + _('dans le brouillon') + ' '),
				h('button', {
					type: 'button',
					class: 'wm-small',
					onclick: async (e) => {
						e.currentTarget.disabled = true
						try {
							savedAtts = (await api('/accounts/' + state.accountId + '/draft/attachments/delete', { method: 'POST', body: { draftId, attachmentId: a.id } })).attachments
						} catch (err) { toast(err.message, true) }
						renderAttachList()
					},
				}, _('retirer')))))
			const local = Array.from(files.files)
			const total = local.reduce((n, f) => n + f.size, 0)
			local.forEach((f) => {
				const toLink = h('button', { type: 'button', class: 'wm-small wm-to-link', onclick: (e) => uploadAsLink(f, e.currentTarget) }, '🔗 ' + _('Envoyer en lien'))
				attachList.appendChild(h('li', { class: f.size >= HEAVY ? 'wm-heavy' : '' }, '📎 ' + f.name + ' (' + formatSize(f.size) + ') ', toLink))
			})
			ncFiles.forEach((p, i) => attachList.appendChild(h('li', {}, '☁️ ' + p + ' ',
				h('button', { type: 'button', class: 'wm-small wm-to-link', onclick: async () => { if (await shareLinks([p])) { ncFiles.splice(ncFiles.indexOf(p), 1); renderAttachList() } } }, '🔗 ' + _('en lien')),
				' ',
				h('button', { type: 'button', class: 'wm-small', onclick: () => { ncFiles.splice(i, 1); renderAttachList() } }, _('retirer')))))
			if (total > state.maxAttachments) {
				attachList.appendChild(h('li', { class: 'wm-warning wm-heavy-warning wm-too-heavy' },
					_('Pièces jointes trop lourdes ({size}, {max} au plus) : envoyez les plus grosses avec « 🔗 Envoyer en lien ».', { size: formatSize(total), max: formatSize(state.maxAttachments) })))
			} else if (total >= HEAVY) {
				attachList.appendChild(h('li', { class: 'wm-warning wm-heavy-warning' },
					_('Pièces jointes lourdes ({size}) : Exchange peut refuser le message. Préférez « 🔗 Envoyer en lien » : le fichier est déposé dans vos Fichiers et le destinataire reçoit un lien de téléchargement.', { size: formatSize(total) })))
			}
		}
		files.addEventListener('change', () => { renderAttachList(); persistFiles() })
		if (prefill && prefill.files && prefill.files.length) {
			// files given with the new message (messages forwarded as attachments)
			const dt = new DataTransfer()
			Array.from(files.files).concat(prefill.files).forEach((f) => dt.items.add(f))
			files.files = dt.files
			persistFiles()
		}
		renderAttachList()

		const pickFromFiles = () => {
			if (!(OC.dialogs && OC.dialogs.filepicker)) { toast(_('Sélecteur de fichiers indisponible'), true); return }
			OC.dialogs.filepicker(_('Joindre depuis Fichiers'), (paths) => {
				(Array.isArray(paths) ? paths : [paths]).forEach((p) => { if (p && !ncFiles.includes(p)) ncFiles.push(p) })
				renderAttachList()
				persistFiles()
			}, true, null, true, OC.dialogs.FILEPICKER_TYPE_CHOOSE)
		}

		// ---- drafts: saved a few seconds after the last change, and when leaving
		const draftStatus = h('span', { class: 'wm-draft-status wm-muted', 'aria-live': 'polite' })
		const deleteDraftBtn = h('button', { type: 'button', class: 'wm-danger wm-delete-action', hidden: !draftId, onclick: () => discardDraft() }, _('Supprimer le brouillon'))
		const DRAFT_DELAY = 3000
		let draftTimer = null
		let dirty = false
		let closed = false
		let saving = null
		const fields = () => ({
			mode,
			to: to.value,
			cc: cc.value,
			bcc: bcc.value,
			subject: subject.value,
			bodyHtml: body.innerHTML,
			importance: importance.value,
			referenceId: original && !isDraft ? original.id : '',
			draftId: draftId || '',
			from: fromSelect ? fromSelect.value : '',
		})
		const saveDraft = () => {
			clearTimeout(draftTimer)
			if (!dirty) return saving || Promise.resolve()
			dirty = false
			const run = async () => {
				draftStatus.textContent = _('Enregistrement du brouillon…')
				try {
					const r = await api('/accounts/' + state.accountId + '/draft', { method: 'POST', body: fields() })
					draftId = r.draftId
					deleteDraftBtn.hidden = false
					draftStatus.textContent = _('Brouillon enregistré à {time}', { time: new Date().toLocaleTimeString(locale(), { hour: '2-digit', minute: '2-digit' }) })
					const drafts = state.folders.find((f) => f.role === 'drafts')
					if (drafts) listCache.delete(state.accountId + '|' + drafts.id)
				} catch (err) {
					dirty = true
					draftStatus.textContent = _('Brouillon non enregistré : {error}', { error: err.message })
				}
			}
			// one save at a time, in order
			saving = (saving || Promise.resolve()).then(run).finally(() => { saving = null })
			return saving
		}
		const changed = () => {
			if (closed) return
			dirty = true
			clearTimeout(draftTimer)
			draftTimer = setTimeout(saveDraft, DRAFT_DELAY)
		}
		;[to, cc, bcc, subject, body].forEach((el) => el.addEventListener('input', changed))
		importance.addEventListener('change', changed)
		const leave = () => {
			closed = true
			clearTimeout(draftTimer)
			if (folderRole() === 'drafts') loadMessages(true)
			// in its own window: only the window goes, the message read meanwhile stays
			if (floating) { floating.close(); return }
			// while the draft was being saved, another message or a new one was opened: leave it
			if (!form.isConnected) return
			if (state.current && !isDraft) renderMessage(); else renderEmptyDetail()
			setView(state.current && !isDraft ? 'detail' : 'list')
		}
		const cancel = async () => {
			if (dirty || saving) {
				await saveDraft()
				if (draftId && !dirty) toast(_('Brouillon enregistré dans « Brouillons »'))
			}
			leave()
		}
		const discardDraft = async () => {
			if (!window.confirm(_('Supprimer ce brouillon ?'))) return
			closed = true
			clearTimeout(draftTimer)
			await saving
			try {
				if (draftId) await api('/accounts/' + state.accountId + '/draft/delete', { method: 'POST', body: { draftId } })
				toast(_('Brouillon supprimé'))
				if (isDraft) { state.selectedId = null; removeFromList([draftId]) }
			} catch (err) { toast(err.message, true) }
			leave()
		}

		// send options: read receipt, later delivery
		const receipt = h('input', { type: 'checkbox', name: 'readReceipt' })
		const later = h('input', { type: 'checkbox', name: 'sendLater' })
		const laterAt = h('input', { type: 'datetime-local', name: 'sendAt', hidden: true })
		later.addEventListener('change', () => {
			laterAt.hidden = !later.checked
			if (later.checked && !laterAt.value) {
				const d = new Date(Date.now() + 86400000)
				d.setHours(8, 0, 0, 0)
				const p = (n) => String(n).padStart(2, '0')
				laterAt.value = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T08:00'
			}
			sendBtn.textContent = later.checked ? _('Programmer l\'envoi') : _('Envoyer')
		})
		// « Me rappeler si pas de réponse »: the bell of Nextcloud says so after the days chosen
		const followUp = h('input', { type: 'checkbox', name: 'followUp' })
		const followDays = h('select', { name: 'followUpDays', 'aria-label': _('Délai de réponse') },
			[1, 2, 3, 5, 7, 14].map((n) => h('option', { value: String(n), selected: n === 3 }, n > 1 ? _('{count} jours', { count: n }) : _('{count} jour', { count: n }))))
		// « Envoi récurrent »: a new message sent again at regular times (no attachment kept)
		const editing = prefill && prefill.recurring ? prefill.recurring : null
		const repeat = mode === 'new' && !isDraft ? h('input', { type: 'checkbox', name: 'repeat', checked: !!editing }) : null
		const freq = h('select', { name: 'repeatFreq' }, [['daily', _('chaque jour')], ['weekdays', _('chaque jour ouvré (lundi à vendredi)')], ['weekly', _('chaque semaine')], ['monthly', _('chaque mois')]]
			.map(([v, l]) => h('option', { value: v, selected: editing ? editing.freq === v : v === 'weekly' }, l)))
		const weekday = h('select', { name: 'repeatWeekday', 'aria-label': _('Jour de la semaine') }, [1, 2, 3, 4, 5, 6, 7].map((n) => h('option', { value: String(n), selected: n === (editing ? editing.weekday : 1) },
			_('le {day}', { day: new Date(2024, 0, n).toLocaleDateString(locale(), { weekday: 'long' }) }))))
		const monthday = h('select', { name: 'repeatMonthday', 'aria-label': _('Jour du mois') }, Array.from({ length: 28 }, (x, i) => i + 1).map((n) => h('option', { value: String(n), selected: n === (editing ? editing.monthday : 1) }, _('le {day}', { day: n }))))
		const repeatTime = h('input', { type: 'time', name: 'repeatTime', value: editing ? editing.time : '09:00', 'aria-label': _('Heure') })
		const repeatBox = h('span', { class: 'wm-repeat-options', hidden: !editing }, freq, ' ', weekday, ' ', monthday, ' ', _('à'), ' ', repeatTime)
		const showRepeat = () => {
			repeatBox.hidden = !repeat.checked
			weekday.hidden = freq.value !== 'weekly'
			monthday.hidden = freq.value !== 'monthly'
			sendBtn.textContent = repeat.checked ? _('Programmer les envois') : (later.checked ? _('Programmer l\'envoi') : _('Envoyer'))
		}
		const sendOptions = h('div', { class: 'wm-send-options' },
			h('label', { class: 'wm-radio' }, followUp, ' ' + _('Me rappeler si pas de réponse sous')), followDays,
			h('label', { class: 'wm-radio' }, receipt, ' ' + _('Demander un accusé de lecture')),
			h('label', { class: 'wm-radio' }, later, ' ' + _('Envoyer plus tard')), laterAt,
			repeat ? h('label', { class: 'wm-radio' }, repeat, ' 🔁 ' + _('Répéter l\'envoi')) : null, repeat ? repeatBox : null)
		const sendBtn = h('button', { type: 'submit', class: 'primary', title: _('Envoyer (Ctrl+Entrée)') }, _('Envoyer'))
		const saveRecurring = async () => {
			if (files.files.length || ncFiles.length || savedAtts.length) {
				toast(_('Un envoi récurrent ne garde pas les pièces jointes : mettez plutôt un lien Nextcloud'), true)
				return
			}
			sendBtn.disabled = true
			const accountId = state.accountId
			try {
				const r = await api('/accounts/' + accountId + '/recurring', { method: 'POST', body: {
					rid: editing ? editing.id : '', to: to.value, cc: cc.value, bcc: bcc.value, subject: subject.value, bodyHtml: body.innerHTML,
					freq: freq.value, weekday: Number(weekday.value), monthday: Number(monthday.value), time: repeatTime.value || '09:00', tz: TZ,
				} })
				if (accountId === state.accountId) state.recurring = r.items
				// the draft saved meanwhile is not needed: the text is kept with the sending
				if (draftId) { try { await api('/accounts/' + accountId + '/draft/delete', { method: 'POST', body: { draftId } }) } catch (e) { /* stays in « Brouillons » */ } }
				dirty = false
				leave()
				renderNav()
				toast(_('Envoi récurrent enregistré : prochain envoi le {date}', { date: new Date(r.item.next).toLocaleString(locale(), { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) }))
			} catch (err) {
				sendBtn.disabled = false
				toast(err.message, true)
			}
		}
		if (repeat) {
			repeat.addEventListener('change', showRepeat)
			freq.addEventListener('change', showRepeat)
			showRepeat()
		}
		// « Envoyer et archiver »: an answer or a forward, the message answered then put away
		let archiveAfter = false
		const archiveBtn = original && !isDraft && canArchiveMessage(original)
			? h('button', { type: 'button', class: 'wm-send-archive', title: _('Envoyer, puis ranger le message d\'origine dans les archives'), onclick: () => { archiveAfter = true; form.requestSubmit() } }, '🗄 ' + _('Envoyer et archiver'))
			: null
		sendBtn.addEventListener('click', () => { archiveAfter = false })
		// « Fenêtre séparée »: the message being written in a window of its own, over the app,
		// to read or search other messages meanwhile; back in the pane at any time
		let floating = null
		const floatBtn = h('button', {
			type: 'button',
			class: 'wm-compose-float-btn',
			title: _('Écrire dans une fenêtre séparée, pour consulter ou chercher d\'autres messages en même temps'),
			'aria-label': _('Écrire dans une fenêtre séparée'),
			onclick: () => {
				if (floating) { floating.dock(); return }
				floating = floatCompose(form, titles[mode], () => {
					// back in the pane
					floating = null
					floatBtn.textContent = '⧉ ' + _('Fenêtre séparée')
					floatBtn.title = _('Écrire dans une fenêtre séparée, pour consulter ou chercher d\'autres messages en même temps')
					clear(detailEl)
					detailEl.appendChild(form)
					setView('detail')
				}, () => { floating = null })
				floatBtn.textContent = '⇲'
				floatBtn.title = _('Remettre dans le volet')
				// the pane shows the message answered again (or nothing), the list stays usable
				if (state.current && !isDraft) renderMessage(); else renderEmptyDetail()
				setView(state.current && !isDraft ? 'detail' : 'list')
				body.focus()
			},
		}, '⧉ ' + _('Fenêtre séparée'))
		const form = h('form', {
			class: 'wm-compose',
			onsubmit: async (e) => {
				e.preventDefault()
				const andArchive = archiveAfter
				archiveAfter = false
				// a save in progress must end first: the draft it creates is deleted after sending
				clearTimeout(draftTimer)
				await persisting
				await saving
				if (repeat && repeat.checked) {
					await saveRecurring()
					return
				}
				const fd = new FormData()
				Object.entries(fields()).forEach(([k, v]) => fd.append(k, v))
				// a new message saved with its files: the draft itself is sent
				if (mode === 'new' && draftId && savedAtts.length) fd.set('mode', 'draft')
				if (receipt.checked) fd.append('readReceipt', '1')
				if (autoBccSkip.checked) fd.append('noAutoBcc', '1')
				if (later.checked) {
					const at = new Date(laterAt.value)
					if (!laterAt.value || isNaN(at) || at <= new Date()) { toast(_('Choisissez une date et une heure d\'envoi à venir'), true); return }
					fd.append('sendAt', at.toISOString())
				}
				Array.from(files.files).forEach((f) => fd.append('files[]', f, f.name))
				ncFiles.forEach((p) => fd.append('filePaths[]', p))
				// « ci-joint » in the text, but nothing attached: one question before it goes
				if (mode !== 'forward' && !files.files.length && !ncFiles.length && !savedAtts.length && mentionsAttachment(body)
					&& !window.confirm(_('Le message parle d\'une pièce jointe, mais aucun fichier n\'est joint. Envoyer quand même ?'))) {
					body.focus()
					return
				}
				// a few seconds to undo (not for a later delivery: it can be cancelled in « Boîte d'envoi »)
				const delay = later.checked ? 0 : undoDelay()
				if (delay) {
					closed = true
					const wasFloating = !!floating
					if (floating) floating.hide(); else form.remove()
					if (!wasFloating) { if (state.current && !isDraft) renderMessage(); else renderEmptyDetail() }
					if (!await undoCountdown(delay)) {
						// back to the message, as it was
						closed = false
						if (floating) floating.show()
						else { clear(detailEl); detailEl.appendChild(form); setView('detail') }
						body.focus()
						toast(_('Envoi annulé : le message est de nouveau ouvert'))
						return
					}
				}
				sendBtn.disabled = true
				sendBtn.textContent = _('Envoi…')
				closed = true
				try {
					const sent = await api('/accounts/' + state.accountId + '/send', { method: 'POST', body: fd })
					threadCache.clear() // the reply now belongs to its conversation
					if (followUp.checked) {
						try {
							const r = await api('/accounts/' + state.accountId + '/followups', { method: 'POST', body: {
								subject: subject.value || (original && original.subject) || '',
								to: [to.value, cc.value].concat(isResponse ? [personLabel((original.replyTo && original.replyTo[0]) || original.from)] : []).join(', '),
								days: parseInt(followDays.value, 10),
							} })
							toast(_('Sans réponse d\'ici le {date}, Nextcloud vous le rappellera', { date: new Date(r.until).toLocaleDateString(locale(), { weekday: 'long', day: 'numeric', month: 'long' }) }))
						} catch (err) { toast(err.message, true) }
					}
					rememberRecipients([to.value, cc.value, bcc.value].concat(isResponse ? [personLabel((original.replyTo && original.replyTo[0]) || original.from)] : []).join(','))
					const archived = andArchive && await archiveAnswered(state.accountId, original.id)
					toast(sent && sent.sendAt
						? _('Envoi programmé le {date} (dans « Boîte d\'envoi » d\'ici là)', { date: new Date(sent.sendAt).toLocaleString(locale(), { weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) })
							+ (archived ? ' · ' + _('message d\'origine archivé') : '')
						: (archived ? _('Message envoyé, et celui d\'origine archivé') : _('Message envoyé')))
					if (isDraft) { state.selectedId = null; removeFromList([draftId]) }
					// meanwhile another message may have been opened or started: leave it
					if (floating) floating.close()
					else if (form.isConnected) { if (state.current && !isDraft) renderMessage(); else renderEmptyDetail() }
					if (folderRole() === 'sentitems') setTimeout(() => loadMessages(true), 1500)
				} catch (err) {
					closed = false
					toast(err.message, true)
					sendBtn.disabled = false
					sendBtn.textContent = _('Envoyer')
					// put away during the undo delay: back on screen, nothing is lost
					if (floating) floating.show()
					else if (!form.isConnected) { clear(detailEl); detailEl.appendChild(form); setView('detail') }
				}
			},
		},
		h('div', { class: 'wm-compose-title' },
			h('button', { type: 'button', class: 'wm-back wm-mobile-only', onclick: cancel, 'aria-label': _('Retour') }, '←'),
			h('h2', {}, titles[mode]),
			fromField,
			draftStatus,
			floatBtn),
		isResponse
			? h('div', { class: 'wm-info' }, mode === 'reply'
				? _('Réponse à : {names}', { names: personLabel((original.replyTo && original.replyTo[0]) || original.from) })
				: _('Réponse à : {names}', { names: [original.from].concat(original.to || [], original.cc || []).filter(Boolean).map(personShort).join(', ') }))
			: h('label', { class: 'wm-field' }, h('span', {}, _('À')), attachAutocomplete(to)),
		h('label', { class: 'wm-field' }, h('span', {}, isResponse ? _('Ajouter en Cc') : 'Cc'), attachAutocomplete(cc)),
		h('label', { class: 'wm-field' }, h('span', {}, _('Cci')), attachAutocomplete(bcc)),
		autoBccNote,
		h('label', { class: 'wm-field' }, h('span', {}, _('Objet')), subject),
		h('div', { class: 'wm-editor-wrap' }, editorBar, body),
		original && !isDraft ? composeHistory(original, mode) : null,
		attachList,
		sendOptions,
		h('div', { class: 'wm-compose-actions' },
			sendBtn,
			archiveBtn,
			h('label', { class: 'wm-file-label button' }, '📎 ' + _('Joindre'), files),
			h('button', { type: 'button', onclick: pickFromFiles }, '☁️ ' + _('Depuis Fichiers')),
			h('button', { type: 'button', class: 'wm-link-btn', onclick: pickLinks, title: _('Un lien de téléchargement Nextcloud dans le message, au lieu d\'une pièce jointe') }, '🔗 ' + _('Lien Nextcloud')),
			linkOptions,
			importance,
			isDraft ? null : signaturePick,
			h('button', { type: 'button', onclick: cancel, title: _('Fermer (le brouillon est gardé)') }, _('Annuler')),
			deleteDraftBtn),
		)
		detailEl.appendChild(form)
		if (mode === 'new' || mode === 'forward' || (isDraft && !to.value)) {
			to.focus()
		} else {
			// caret at the start of the text, above the signature / quote
			body.focus()
			const range = document.createRange()
			range.setStart(body, 0)
			range.collapse(true)
			const sel = window.getSelection()
			sel.removeAllRanges()
			sel.addRange(range)
		}
	}

	function escapeHtml(t) {
		return String(t).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
	}

	// ------------------------------------------------------------------
	// accounts
	// ------------------------------------------------------------------

	/** The shared mailboxes of an account, in its settings: add by address, remove. */
	function sharedMailboxesEditor(a) {
		const box = h('div', { class: 'wm-shared-editor' }, h('span', { class: 'wm-shared-editor-title' }, '📮 ' + _('Boîtes partagées')))
		const list = h('ul', { class: 'wm-shared-list' })
		const email = h('input', { type: 'email', name: 'sharedMailbox', placeholder: _('contact@exemple.fr') })
		const err = h('div', { class: 'wm-form-error' })
		const add = h('button', { type: 'button', class: 'wm-small' }, _('Ajouter'))
		const show = (mailboxes) => {
			clear(list)
			mailboxes.forEach((m) => list.appendChild(h('li', {}, m.name !== m.email ? m.name + ' <' + m.email + '>' : m.email, ' ',
				m.delegate ? h('span', { class: 'wm-muted wm-delegate-tag', title: _('Vous êtes délégué : seuls les dossiers qu\'on vous a partagés sont affichés') }, _('(délégué)') + ' ') : null,
				h('button', {
					type: 'button',
					class: 'wm-small wm-icon-btn',
					'aria-label': _('Retirer {name}', { name: m.email }),
					title: _('Retirer cette boîte du webmail (rien n\'est supprimé dans Exchange)'),
					onclick: async () => {
						try {
							show((await api('/accounts/' + a.id + '/mailboxes/delete', { method: 'POST', body: { email: m.email } })).mailboxes)
							if (a.id === state.accountId) loadShared(a.id)
						} catch (e) { toast(e.message, true) }
					},
				}, '✕'))))
			if (!mailboxes.length) list.appendChild(h('li', { class: 'wm-muted' }, _('Aucune : ajoutez une boîte commune (contact@, accueil@…) dont l\'administrateur Exchange vous a donné l\'accès, ou celle d\'un collègue qui vous a fait délégué de sa boîte de réception dans Outlook.')))
		}
		add.addEventListener('click', async () => {
			err.textContent = ''
			if (!email.value.trim()) return
			add.disabled = true
			try {
				show((await api('/accounts/' + a.id + '/mailboxes', { method: 'POST', body: { email: email.value.trim() } })).mailboxes)
				toast(_('Boîte partagée ajoutée : ses dossiers sont sous les vôtres'))
				email.value = ''
				if (a.id === state.accountId) loadShared(a.id)
			} catch (e) {
				err.textContent = e.message
			} finally {
				add.disabled = false
			}
		})
		email.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); add.click() } })
		api('/accounts/' + a.id + '/mailboxes').then((r) => show(r.mailboxes), () => show([]))
		box.append(list, h('div', { class: 'wm-inline' }, email, add), err)
		return box
	}

	// ------------------------------------------------------------------
	// Matrix (Element): « Envoyer sur Matrix » with the user's own Matrix account
	// ------------------------------------------------------------------

	const matrix = { settings: null, rooms: null }

	async function matrixSettingsLoad(force) {
		if (!matrix.settings || force) matrix.settings = await api('/matrix')
		return matrix.settings
	}

	/**
	 * « Se connecter avec Nextcloud »: the chat (Matrix) signs the user in with their Nextcloud
	 * account, in a small window; resolved once the account is kept by the webmail.
	 */
	function connectMatrix() {
		const url = OC.generateUrl('/apps/webmail/matrix/sso')
		const popup = window.open(url, 'webmail-matrix-sso', 'width=560,height=720')
		if (!popup) {
			// windows blocked: in this one (back here afterwards)
			window.location.href = url
			return new Promise(() => {})
		}
		return new Promise((resolve, reject) => {
			let done = false
			const finish = (fn, arg) => { if (done) return; done = true; window.removeEventListener('message', onMessage); clearInterval(watch); fn(arg) }
			const onMessage = (e) => {
				if (e.origin !== window.location.origin || !e.data || e.data.webmail !== 'matrix-sso') return
				matrix.settings = null
				if (e.data.ok) finish(resolve)
				else finish(reject, new Error(e.data.message || _('La connexion au chat a échoué')))
			}
			window.addEventListener('message', onMessage)
			// closed without an answer (its message may still be on its way)
			const watch = setInterval(() => { if (popup.closed) setTimeout(() => finish(reject, new Error(_('Connexion au chat annulée'))), 1000) }, 700)
		})
	}

	/** The card of « Comptes et signature »: homeserver, access token (kept encrypted), default room. */
	/**
	 * « Absences de Nextcloud »: an absence saved in Nextcloud (Disponibilité › Absence) schedules
	 * the automatic reply of every account on its dates; the message is the one of the absence,
	 * or else this model (the dates filled in).
	 */
	function absenceSettings() {
		const enabled = h('input', { type: 'checkbox', name: 'absenceReplies' })
		const template = h('textarea', { name: 'absenceTemplate', rows: '8' })
		const invites = h('select', { name: 'absenceInvites' },
			h('option', { value: 'decline' }, _('Les décliner, en donnant les dates de l\'absence')),
			h('option', { value: 'tentative' }, _('Y répondre « provisoire »')),
			h('option', { value: 'off' }, _('Ne rien faire')))
		const link = h('a', { href: '#', target: '_blank', rel: 'noopener' }, _('Saisir une absence dans Nextcloud'))
		const save = h('button', { type: 'submit', class: 'primary' }, _('Enregistrer'))
		const card = h('form', {
			class: 'wm-account-card wm-absence-settings',
			onsubmit: async (e) => {
				e.preventDefault()
				save.disabled = true
				try {
					show(await api('/absence', { method: 'POST', body: { enabled: enabled.checked, template: template.value, invites: invites.value } }))
					toast(enabled.checked ? _('Vos absences de Nextcloud programmeront la réponse automatique') : _('Vos absences de Nextcloud ne changeront plus la réponse automatique'))
				} catch (ex) { toast(ex.message, true) } finally { save.disabled = false }
			},
		},
		h('fieldset', {},
			h('legend', {}, '🌴 ' + _('Absences de Nextcloud')),
			h('label', { class: 'wm-radio' }, enabled, ' ' + _('Pendant mes absences saisies dans Nextcloud, programmer la réponse automatique de tous mes comptes (mêmes dates)')),
			h('label', { class: 'wm-field' }, h('span', {}, _('Invitations à des réunions pendant l\'absence')), invites),
			h('p', { class: 'wm-muted' }, _('Ce modèle remplace le message de vos absences, avec ces éléments remplis : {debut}, {fin}, {retour} (le lendemain), {nom}, {message} (celui de l\'absence), {remplacement} (« En mon absence, vous pouvez joindre … »). Laissez vide pour envoyer le message de l\'absence tel quel (ou le modèle de votre organisation, s\'il y en a un).'), ' ', link),
			template,
			h('div', { class: 'wm-compose-actions' }, save)))
		const show = (st) => {
			enabled.checked = st.enabled
			invites.value = st.invites || 'decline'
			template.value = st.template
			template.placeholder = st.defaultTemplate || st.example
			link.href = st.settingsUrl
			card.hidden = !st.available
		}
		card.hidden = true
		api('/absence').then(show, () => {})
		return card
	}

	function matrixSettings() {
		const card = h('fieldset', { class: 'wm-account-card wm-matrix-settings' }, h('legend', {}, '💬 ' + _('Matrix (Element)')))
		// (text: « matrix.example.org » alone is accepted, https is added by the server)
		const homeserver = h('input', { type: 'text', inputmode: 'url', autocapitalize: 'off', spellcheck: 'false', name: 'matrixHomeserver', placeholder: 'https://matrix.example.org' })
		const token = h('input', { type: 'password', name: 'matrixToken', autocomplete: 'off' })
		const room = h('input', { type: 'text', name: 'matrixRoom', placeholder: '#equipe:example.org', list: 'wm-matrix-rooms' })
		const roomList = h('datalist', { id: 'wm-matrix-rooms' })
		const status = h('p', { class: 'wm-muted wm-matrix-status' })
		const forget = h('button', { type: 'button', class: 'wm-small wm-danger', hidden: true }, _('Déconnecter'))
		// (the saved values arriving after the person started typing do not replace what they typed)
		const typed = new Set()
		// alerts of new messages in the default room (sent by Nextcloud, even with no webmail open)
		const alerts = h('select', {
			name: 'matrixAlerts',
			onchange: async () => {
				typed.add(alerts)
				try {
					matrix.settings = await api('/matrix/alerts', { method: 'POST', body: { alerts: alerts.value } })
					toast(alerts.value === 'off' ? _('Plus d\'alertes sur Matrix') : _('Les nouveaux messages seront signalés dans votre salon Matrix'))
				} catch (ex) {
					toast(ex.message, true)
					alerts.value = (matrix.settings && matrix.settings.alerts) || 'off'
				}
			},
		},
		h('option', { value: 'off' }, _('Aucune')),
		h('option', { value: 'important' }, _('Messages importants seulement')),
		h('option', { value: 'all' }, _('Tous les nouveaux messages')))
		const alertsRow = h('label', { class: 'wm-field', hidden: true }, h('span', {}, _('Alertes des nouveaux messages')), alerts)
		;[homeserver, token, room].forEach((i) => i.addEventListener('input', () => typed.add(i)))
		const show = (st, initial) => {
			if (!initial || !typed.has(alerts)) alerts.value = st.alerts || 'off'
			alertsRow.hidden = !st.hasToken
			const set = (i, v) => { if (!initial || !typed.has(i)) i.value = v }
			set(homeserver, st.homeserver || '')
			set(room, st.room || '')
			set(token, '')
			if (!initial) typed.clear()
			token.placeholder = st.hasToken ? _('Enregistré (laisser vide pour le garder)') : _('Jeton d\'accès')
			forget.hidden = !st.hasToken
			sso.hidden = !st.chat
			sso.textContent = '🔑 ' + (st.hasToken ? _('Se reconnecter avec Nextcloud') : _('Se connecter avec Nextcloud'))
			sso.title = st.chat ? _('Votre compte du chat {name} (le même que Nextcloud) relié au webmail, sans jeton à copier', { name: st.chat.name }) : ''
			status.textContent = st.expired
				? '⚠️ ' + (st.chat ? _('Votre session du chat a expiré : reconnectez-vous avec Nextcloud') : _('Votre session Matrix a expiré : indiquez un nouveau jeton'))
				: st.user ? _('Connecté en tant que {user}', { user: st.user }) : (st.hasToken ? _('Compte Matrix enregistré') : '')
			status.classList.toggle('wm-warning-text', !!st.expired)
		}
		const fillRooms = async () => {
			try {
				matrix.rooms = (await api('/matrix/rooms')).rooms
				clear(roomList)
				matrix.rooms.forEach((r) => roomList.appendChild(h('option', { value: r.id }, r.name)))
			} catch (e) { /* the list is a help only */ }
		}
		// the chat of the organisation: the same account as Nextcloud, nothing to copy
		const sso = h('button', {
			type: 'button',
			class: 'primary wm-matrix-sso',
			hidden: true,
			onclick: async () => {
				sso.disabled = true
				try {
					await connectMatrix()
					const st = await matrixSettingsLoad(true)
					show(st)
					toast(_('Compte du chat relié au webmail'))
					fillRooms()
				} catch (ex) { toast(ex.message, true) } finally { sso.disabled = false }
			},
		})
		const save = h('button', { type: 'submit', class: 'primary' }, _('Connecter'))
		const form = h('form', {
			class: 'wm-matrix-form',
			onsubmit: async (e) => {
				e.preventDefault()
				save.disabled = true
				try {
					const st = await api('/matrix', { method: 'POST', body: { homeserver: homeserver.value, token: token.value, room: room.value } })
					matrix.settings = st
					show(st)
					toast(_('Compte Matrix enregistré'))
					fillRooms()
				} catch (ex) { toast(ex.message, true) } finally { save.disabled = false }
			},
		},
		h('div', { class: 'wm-compose-actions wm-matrix-sso-row' }, sso),
		h('label', { class: 'wm-field' }, h('span', {}, _('Serveur')), homeserver),
		h('label', { class: 'wm-field' }, h('span', {}, _('Jeton d\'accès')), token),
		h('label', { class: 'wm-field' }, h('span', {}, _('Salon par défaut')), room, roomList),
		alertsRow,
		h('p', { class: 'wm-muted' }, _('Le jeton se trouve dans Element : Paramètres › Aide et à propos › Avancé › Jeton d\'accès. Il est gardé chiffré et ne sert qu\'à poster ce que vous envoyez sur Matrix.')),
		status,
		h('div', { class: 'wm-compose-actions' }, save, forget))
		forget.onclick = async () => {
			try {
				show(matrix.settings = await api('/matrix/forget', { method: 'POST' }))
				matrix.rooms = null
				toast(_('Compte Matrix déconnecté'))
			} catch (ex) { toast(ex.message, true) }
		}
		card.appendChild(form)
		matrixSettingsLoad(true).then((st) => { show(st, true); if (st.hasToken) fillRooms() }, () => {})
		return card
	}

	/** The text of a message, for Matrix: subject, sender, date, the beginning of the text (its paragraphs kept). */
	function mailSummaryForMatrix(m) {
		const doc = new DOMParser().parseFromString(m.body || '', 'text/html')
		doc.querySelectorAll('script, style, title').forEach((e) => e.remove())
		doc.querySelectorAll('br').forEach((e) => e.replaceWith('\n'))
		doc.querySelectorAll('p, div, li, tr, h1, h2, h3, h4, h5, h6, blockquote, pre, table').forEach((e) => e.append('\n'))
		const text = (doc.body.textContent || '').replace(/[ \t\u00a0]+/g, ' ').replace(/ ?\n ?/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
		const from = m.from ? (m.from.name && m.from.name !== m.from.email ? m.from.name + ' <' + m.from.email + '>' : m.from.email) : ''
		const date = m.date ? new Date(m.date).toLocaleString(locale(), { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''
		// (the address put in after the translation: it would take « <address> » for an HTML tag and drop it)
		return '✉️ ' + (m.subject || _('(sans objet)')) + '\n'
			+ _('De : {from}').replace('{from}', from) + (date ? ' · ' + date : '') + '\n\n'
			+ (text.length > 600 ? text.slice(0, 600).trim() + '…' : text)
	}

	/**
	 * « Envoyer sur Matrix »: the text (to change if need be) and the room, then posted.
	 * Also used by the calendar (an event).
	 */
	async function sendToMatrix(text) {
		let st
		try { st = await matrixSettingsLoad() } catch (e) { toast(e.message, true); return }
		const overlay = h('div', { class: 'wm-overlay' })
		const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey) }
		const onKey = (e) => { if (e.key === 'Escape') close() }
		document.addEventListener('keydown', onKey)
		overlay.addEventListener('mousedown', (e) => { if (e.target === overlay) close() })
		const body = h('div', { class: 'wm-modal-body' })
		overlay.appendChild(h('div', { class: 'wm-modal wm-matrix-send', role: 'dialog', 'aria-modal': 'true', 'aria-label': _('Envoyer sur Matrix') },
			h('div', { class: 'wm-modal-header' }, h('h2', {}, '💬 ' + _('Envoyer sur Matrix')), h('button', { class: 'wm-modal-close', 'aria-label': _('Fermer'), onclick: close }, '✕')),
			body))
		document.body.appendChild(overlay)
		if (!st.hasToken) {
			body.appendChild(h('p', {}, _('Connectez d\'abord votre compte Matrix : serveur et jeton d\'accès d\'Element.')))
			body.appendChild(h('button', { class: 'primary', onclick: () => { close(); openAccountSettings() } }, _('Connecter mon compte Matrix')))
			return
		}
		const roomSel = h('select', { name: 'matrixSendRoom', 'aria-label': _('Salon') }, h('option', { value: st.room || '' }, st.room || _('Choisissez un salon')))
		const textarea = h('textarea', { name: 'matrixText', rows: '9' })
		textarea.value = text
		const send = h('button', { type: 'submit', class: 'primary' }, _('Envoyer'))
		body.appendChild(h('form', {
			onsubmit: async (e) => {
				e.preventDefault()
				send.disabled = true
				try {
					await api('/matrix/send', { method: 'POST', body: { room: roomSel.value, text: textarea.value } })
					close()
					const r = (matrix.rooms || []).find((x) => x.id === roomSel.value)
					toast(_('Envoyé sur Matrix dans {room}', { room: r ? r.name : roomSel.value }))
				} catch (ex) { toast(ex.message, true); send.disabled = false }
			},
		},
		h('label', { class: 'wm-field' }, h('span', {}, _('Salon')), roomSel),
		h('label', { class: 'wm-field wm-field-top' }, h('span', {}, _('Message')), textarea),
		h('div', { class: 'wm-compose-actions' }, send, h('button', { type: 'button', onclick: close }, _('Annuler')))))
		textarea.focus()
		// the joined rooms, the default one chosen
		try {
			if (!matrix.rooms) matrix.rooms = (await api('/matrix/rooms')).rooms
			clear(roomSel)
			const known = matrix.rooms.some((r) => r.id === st.room)
			if (st.room && !known) roomSel.appendChild(h('option', { value: st.room }, st.room))
			matrix.rooms.forEach((r) => roomSel.appendChild(h('option', { value: r.id, selected: r.id === st.room }, r.name)))
		} catch (e) { /* the default room only */ }
	}

	function openAccountSettings() {
		setView('detail')
		clear(detailEl)
		const wrap = h('div', { class: 'wm-settings' },
			h('button', { class: 'wm-back wm-mobile-only', onclick: () => setView('list'), 'aria-label': _('Retour') }, '←'),
			h('h2', {}, _('Comptes Exchange')))
		// this browser's settings
		const undo = h('select', { name: 'undoSend' }, UNDO_DELAYS.map((n) => h('option', { value: String(n), selected: n === undoDelay() },
			n ? _('{seconds} secondes', { seconds: n }) : _('Aucun (envoi immédiat)'))))
		undo.addEventListener('change', () => {
			try { localStorage.setItem('webmail.undoSend', undo.value) } catch (e) { /* not kept */ }
			toast(_('Réglage enregistré pour ce navigateur'))
		})
		// the browser's mail program: mailto: links of every site open a new message here
		const mailtoBtn = typeof navigator.registerProtocolHandler === 'function' ? h('button', {
			type: 'button',
			class: 'wm-mailto-register',
			onclick: () => {
				try {
					navigator.registerProtocolHandler('mailto', window.location.origin + OC.generateUrl('/apps/webmail/') + '?mailto=%s')
					toast(_('Le navigateur vous demande de confirmer'))
				} catch (e) { toast(_('Ce navigateur refuse : {error}', { error: e.message }), true) }
			},
		}, '✉️ ' + _('Ouvrir les liens « mailto: » avec ce webmail')) : null
		const densitySelect = h('select', {
			name: 'density',
			onchange: () => {
				try { localStorage.setItem('webmail.density', densitySelect.value) } catch (e) { /* not kept */ }
				applyDensity()
				toast(_('Affichage enregistré'))
			},
		}, DENSITIES.map(([v, label]) => h('option', { value: v, selected: v === density() }, label())))
		const themeSelect = h('select', {
			name: 'theme',
			onchange: async () => {
				const before = root.dataset.wmTheme || ''
				applyTheme(themeSelect.value)
				try {
					await api('/preferences/theme', { method: 'POST', body: { theme: themeSelect.value } })
					toast(themeSelect.value === 'dark' ? _('Mode sombre activé') : (themeSelect.value === 'light' ? _('Mode clair activé') : _('Thème de Nextcloud')))
				} catch (e) {
					applyTheme(before)
					themeSelect.value = before
					toast(e.message, true)
				}
			},
		}, THEMES.map(([v, label]) => h('option', { value: v, selected: v === (root.dataset.wmTheme || '') }, label())))
		wrap.appendChild(h('fieldset', { class: 'wm-account-card wm-display-settings' },
			h('legend', {}, _('Affichage')),
			h('label', { class: 'wm-field' }, h('span', {}, '🌓 ' + _('Thème')), themeSelect),
			h('p', { class: 'wm-muted' }, _('« Comme Nextcloud » suit le thème choisi dans vos paramètres personnels de Nextcloud (ou celui de l\'appareil). Le texte des messages garde sa page blanche, comme l\'expéditeur l\'a mis en forme.')),
			h('label', { class: 'wm-field' }, h('span', {}, _('Liste des messages')), densitySelect),
			h('label', { class: 'wm-quiet-check wm-focus-setting' }, h('input', {
				name: 'focusInbox',
				type: 'checkbox',
				checked: state.focus,
				onchange: (e) => {
					state.focus = e.target.checked
					state.focusTab = 'priority'
					try { localStorage.setItem('webmail.focus', state.focus ? '1' : '0') } catch (ex) { /* not kept */ }
				},
			}), ' ' + _('Boîte de réception triée : « Prioritaires » et « Autres »')),
			h('p', { class: 'wm-muted' }, _('Les lettres d\'information, listes de diffusion et notifications automatiques vont dans l\'onglet « Autres ». Un clic droit sur un message le classe pour de bon.')),
			h('p', { class: 'wm-muted' }, _('Plus compact, plus de messages tiennent à l\'écran.'))))
		wrap.appendChild(h('fieldset', { class: 'wm-account-card wm-send-settings' },
			h('legend', {}, _('Envoi')),
			h('label', { class: 'wm-field' }, h('span', {}, _('Délai pour annuler l\'envoi')), undo),
			h('p', { class: 'wm-muted' }, _('Pendant ce délai, « Annuler » rouvre le message au lieu de l\'envoyer.')),
			mailtoBtn,
			mailtoBtn ? h('p', { class: 'wm-muted' }, _('Les adresses e-mail cliquées sur les autres sites ouvriront un nouveau message ici (le navigateur demande confirmation). Dans les messages reçus, c\'est déjà le cas.')) : null))

		// reply templates: renamed, removed (they are written from a message, button 📄)
		const templateList = h('ul', { class: 'wm-template-list' })
		const showTemplates = (list) => {
			clear(templateList)
			if (!list.length) templateList.appendChild(h('li', { class: 'wm-muted' }, _('Aucun modèle. Dans un message, le bouton 📄 enregistre le texte écrit comme modèle.')))
			list.forEach((t) => {
				// its text, as an excerpt (an inert document: nothing in it runs or loads)
				const preview = (new DOMParser().parseFromString(t.html, 'text/html').body.textContent || '').replace(/\s+/g, ' ').trim()
				templateList.appendChild(h('li', { dataset: { id: t.id } },
					h('strong', {}, t.name),
					h('span', { class: 'wm-muted wm-template-preview' }, preview.slice(0, 80) + (preview.length > 80 ? '…' : '')),
					h('button', { type: 'button', class: 'wm-small', onclick: async () => {
						const name = (window.prompt(_('Nouveau nom du modèle'), t.name) || '').trim()
						if (!name || name === t.name) return
						try { showTemplates(await saveTemplate({ id: t.id, name, html: t.html })) } catch (e) { toast(e.message, true) }
					} }, _('Renommer')),
					h('button', { type: 'button', class: 'wm-small wm-danger wm-delete-action', onclick: async () => {
						if (!window.confirm(_('Supprimer le modèle « {name} » ?', { name: t.name }))) return
						try { showTemplates(await deleteTemplate(t.id)); toast(_('Modèle supprimé')) } catch (e) { toast(e.message, true) }
					} }, _('Supprimer'))))
			})
		}
		wrap.appendChild(h('fieldset', { class: 'wm-account-card wm-template-settings' },
			h('legend', {}, _('Modèles de réponse')), templateList,
			h('p', { class: 'wm-muted' }, _('Dans un modèle, ces champs sont remplis à l\'insertion : {fields}', { fields: '{prénom} {nom} {destinataire} {objet} {date du message} {aujourd\'hui} {mon nom}' }))))
		loadTemplates(true).then(showTemplates, (e) => toast(e.message, true))
		// (last: the account cards stay first)
		wrap.appendChild(senderListsCard())
		wrap.appendChild(quickRepliesSettings())
		wrap.appendChild(autoBccSettings())
		wrap.appendChild(backupSettings())
		wrap.appendChild(archiveSettings())
		wrap.appendChild(absenceSettings())
		wrap.appendChild(matrixSettings())

		// senders whose remote images show at once
		const trustedList = h('ul', { class: 'wm-trusted-list' })
		const showTrusted = (list) => {
			clear(trustedList)
			if (!list.length) trustedList.appendChild(h('li', { class: 'wm-muted' }, _('Aucun. Sur un message aux images bloquées, « Toujours pour… » ajoute son expéditeur (ou son domaine).')))
			list.forEach((entry) => trustedList.appendChild(h('li', { dataset: { entry } },
				h('span', {}, entry.startsWith('@') ? _('Tout le domaine {domain}', { domain: entry.slice(1) }) : entry),
				h('button', { type: 'button', class: 'wm-small wm-danger', 'aria-label': _('Retirer {who}', { who: entry }), onclick: async () => {
					try {
						showTrusted((await api('/trusted-images/remove', { method: 'POST', body: { entry } })).trusted)
						msgCache.clear()
					} catch (e) { toast(e.message, true) }
				} }, '✕'))))
		}
		// the folders whose messages show their remote images at once
		const IMAGE_FOLDERS = [
			['inbox', _('Boîte de réception')],
			['sentitems', _('Éléments envoyés')],
			['other', _('Autres dossiers')],
			['junkemail', _('Courrier indésirable')],
		]
		const imageBoxes = h('div', { class: 'wm-image-folders' }, IMAGE_FOLDERS.map(([k, label]) => h('label', {},
			h('input', {
				type: 'checkbox',
				name: 'images_' + k,
				checked: !!state.imageFolders[k],
				onchange: async (e) => {
					const box = e.currentTarget
					try {
						const r = await api('/trusted-images/folders', { method: 'POST', body: { folders: Object.assign({}, state.imageFolders, { [k]: box.checked }) } })
						state.imageFolders = r.folders
						msgCache.clear()
						toast(_('Préférence des images enregistrée'))
					} catch (err) { box.checked = !box.checked; toast(err.message, true) }
				},
			}), ' ', label)))
		wrap.appendChild(h('fieldset', { class: 'wm-account-card wm-image-settings' },
			h('legend', {}, _('Images distantes')),
			h('p', { class: 'wm-muted' }, _('Afficher directement les images des messages de ces dossiers. Ailleurs, elles restent bloquées jusqu\'à « Afficher les images » : elles peuvent servir à savoir que vous avez lu le message, d\'où le courrier indésirable décoché par défaut.')),
			imageBoxes))
		wrap.appendChild(h('fieldset', { class: 'wm-account-card wm-trusted-settings' },
			h('legend', {}, _('Images des expéditeurs de confiance')),
			h('p', { class: 'wm-muted' }, _('Leurs messages affichent leurs images distantes directement ; pour les autres, elles restent bloquées (elles peuvent servir à savoir que vous avez lu le message).')),
			trustedList))
		api('/trusted-images').then((r) => {
			showTrusted(r.trusted)
			if (r.folders) {
				state.imageFolders = r.folders
				imageBoxes.querySelectorAll('input').forEach((b) => { b.checked = !!r.folders[b.name.slice(7)] })
			}
		}, (e) => toast(e.message, true))

		const notifyCard = notifySettingsCard()
		wrap.appendChild(notifyCard)

		state.accounts.forEach((a) => {
			const name = h('input', { type: 'text', value: a.displayName === a.email ? '' : a.displayName, placeholder: _('Nom affiché (facultatif)') })
			const sig = signatureEditor(a.signature || '')
			const pwd = h('input', { type: 'password', placeholder: _('Nouveau mot de passe (si changé)'), autocomplete: 'new-password' })
			const save = h('button', { class: 'primary' }, _('Enregistrer'))
			save.addEventListener('click', async () => {
				save.disabled = true
				try {
					const updated = await api('/accounts/' + a.id, { method: 'PUT', body: { displayName: name.value, signature: sig.value(), password: pwd.value || null } })
					Object.assign(a, updated)
					pwd.value = ''
					toast(_('Compte mis à jour'))
					renderNav()
				} catch (e) { toast(e.message, true) } finally { save.disabled = false }
			})
			// saved at once: Nextcloud's notifications (the bell, the phone app) for each new message,
			// in « Notifications » (one line per account)
			const bell = h('input', {
				type: 'checkbox',
				name: 'bell',
				checked: a.bell !== false,
				onchange: async () => {
					try {
						Object.assign(a, await api('/accounts/' + a.id, { method: 'PUT', body: { bell: bell.checked } }))
						toast(bell.checked ? _('Les nouveaux messages seront signalés dans Nextcloud') : _('Les nouveaux messages ne seront plus signalés dans Nextcloud'))
					} catch (e) {
						bell.checked = !bell.checked
						toast(e.message, true)
					}
				},
			})
			// saved at once: the calendar reminders as Nextcloud notifications
			const remind = h('input', {
				type: 'checkbox',
				name: 'reminders',
				checked: a.reminders !== false,
				onchange: async () => {
					try {
						Object.assign(a, await api('/accounts/' + a.id, { method: 'PUT', body: { reminders: remind.checked } }))
						toast(remind.checked ? _('Les rappels des rendez-vous arriveront dans Nextcloud') : _('Les rappels des rendez-vous n\'arriveront plus dans Nextcloud'))
					} catch (e) {
						remind.checked = !remind.checked
						toast(e.message, true)
					}
				},
			})
			notifyCard.querySelector('.wm-notify-accounts').appendChild(h('div', { class: 'wm-notify-account', dataset: { email: a.email } },
				state.accounts.length > 1 ? h('div', { class: 'wm-notify-account-name' }, a.email) : null,
				h('label', { class: 'wm-radio wm-bell' }, bell, ' 🔔 ' + _('Signaler chaque nouveau message dans les notifications Nextcloud, même webmail fermé (et sur le téléphone avec l\'application Nextcloud)')),
				h('label', { class: 'wm-radio wm-bell' }, remind, ' ⏰ ' + _('Rappels des rendez-vous de l\'agenda dans les notifications Nextcloud (au moment choisi pour chaque rendez-vous : 15 minutes avant…)'))))
			const del = h('button', { class: 'wm-danger' }, _('Retirer ce compte'))
			del.addEventListener('click', async () => {
				if (!window.confirm(_('Retirer le compte {email} du webmail ? (aucun e-mail n\'est supprimé)', { email: a.email }))) return
				try {
					await api('/accounts/' + a.id, { method: 'DELETE' })
					forgetAccount(a.id)
					state.accounts = state.accounts.filter((x) => x.id !== a.id)
					if (state.accountId === a.id) {
						state.accountId = state.accounts.length ? state.accounts[0].id : null
						if (state.accountId) selectAccount(state.accountId)
					}
					renderNav()
					openAccountSettings()
				} catch (e) { toast(e.message, true) }
			})
			wrap.appendChild(h('fieldset', { class: 'wm-account-card' },
				h('legend', {}, a.email),
				h('label', { class: 'wm-field' }, h('span', {}, _('Nom')), name),
				h('label', { class: 'wm-field' }, h('span', {}, _('Mot de passe')), pwd),
				h('div', { class: 'wm-field wm-field-top' }, h('span', {}, _('Signature')), sig.el),
				otherSignaturesEditor(a, sig),
				sharedMailboxesEditor(a),
				h('div', { class: 'wm-compose-actions' }, save,
					h('button', { type: 'button', class: 'wm-oof-btn', onclick: () => openOof(a) }, '🌴 ' + _('Réponse automatique')),
					h('button', { type: 'button', class: 'wm-autofile-btn', title: _('Les pièces jointes de certains expéditeurs rangées d\'elles-mêmes dans un dossier de Fichiers'), onclick: () => openAutoFile(a) }, '📂 ' + _('Pièces jointes → Fichiers')),
					h('button', { type: 'button', class: 'wm-rules-btn', onclick: () => openRules(a) }, '📋 ' + _('Règles')),
					h('button', {
						type: 'button',
						class: 'wm-delegates-btn',
						onclick: () => (window.WebmailDelegates ? window.WebmailDelegates.open(core, a) : toast(_('Module indisponible'), true)),
					}, '👥 ' + _('Délégués')),
					del)))
		})

		wrap.appendChild(buildAddAccountForm())
		detailEl.appendChild(wrap)
	}

	function buildAddAccountForm(firstRun) {
		const email = h('input', { type: 'email', required: true, placeholder: _('prenom.nom@{domain}', { domain: state.domains[0] || _('exemple.fr') }), autocomplete: 'email' })
		const pwd = h('input', { type: 'password', required: true, autocomplete: 'current-password' })
		const name = h('input', { type: 'text', placeholder: _('Facultatif') })
		const btn = h('button', { type: 'submit', class: 'primary' }, _('Connecter'))
		const err = h('div', { class: 'wm-form-error', role: 'alert' })

		const domainsHint = state.domains.length || state.autodiscover
			? h('p', { class: 'wm-muted wm-domains-hint' }, (state.domains.length ? _('Domaines pris en charge : {domains}.', { domains: state.domains.join(', ') }) + ' ' : '')
				+ (state.autodiscover ? (state.domains.length ? _('Pour les autres, le serveur est cherché automatiquement.') : _('Le serveur de votre adresse est cherché automatiquement.')) : ''))
			: h('p', { class: 'wm-warning' }, _('Aucun serveur Exchange n\'est encore configuré.') + ' ',
				state.isAdmin
					? h('a', { href: OC.generateUrl('/settings/admin/webmail') }, _('Configurer les serveurs (administration)'))
					: _('Contactez votre administrateur.'))

		return h('form', {
			class: 'wm-account-card wm-add-account',
			onsubmit: async (e) => {
				e.preventDefault()
				err.textContent = ''
				btn.disabled = true
				btn.textContent = _('Connexion à Exchange…')
				try {
					const acc = await api('/accounts', { method: 'POST', body: { email: email.value, password: pwd.value, displayName: name.value } })
					state.accounts.push(acc)
					toast(_('Compte ajouté'))
					if (!navEl || !root.contains(navEl)) buildLayout()
					await selectAccount(acc.id)
					startBackground()
					// unless another account, a message or the settings were opened meanwhile
					if (state.accountId === acc.id && !state.selectedId && state.module === 'mail' && (!detailEl.firstChild || detailEl.querySelector('.wm-empty-detail'))) {
						renderEmptyDetail()
						setView('list')
					}
				} catch (ex) {
					err.textContent = ex.message
				} finally {
					btn.disabled = false
					btn.textContent = _('Connecter')
				}
			},
		},
		h('h3', {}, firstRun ? _('Connectez votre boîte Exchange') : _('Ajouter un compte')),
		domainsHint,
		h('label', { class: 'wm-field' }, h('span', {}, _('Adresse e-mail')), email),
		h('label', { class: 'wm-field' }, h('span', {}, _('Mot de passe')), pwd),
		h('label', { class: 'wm-field' }, h('span', {}, _('Nom affiché')), name),
		err,
		h('div', { class: 'wm-compose-actions' }, btn))
	}

	function renderFirstRun() {
		clear(root)
		root.dataset.view = 'setup'
		root.appendChild(h('div', { class: 'wm-first-run' },
			h('div', { class: 'wm-empty-icon' }, '✉️'),
			buildAddAccountForm(true)))
	}

	// ------------------------------------------------------------------
	// API shared with calendar.js / contacts.js
	// ------------------------------------------------------------------

	const core = {
		state,
		TZ,
		api,
		sendToMatrix,
		connectMatrix,
		matrixSettings: (force) => matrixSettingsLoad(force),
		h,
		clear,
		toast,
		setView,
		formatRange,
		personLabel,
		personShort,
		attachAutocomplete,
		openCompose,
		openAccountSettings,
		renderNav,
		navFooter,
		accountSelector,
		get navEl() { return navEl },
		get listEl() { return listEl },
		get detailEl() { return detailEl },
		get accountId() { return state.accountId },
	}

	// ------------------------------------------------------------------
	// boot
	// ------------------------------------------------------------------

	// ------------------------------------------------------------------
	// dialogs and the keyboard (all modules): Tab stays in the open dialog, and
	// when it closes, the focus goes back to what opened it
	// ------------------------------------------------------------------

	const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"]), [contenteditable="true"]'
	/** the dialog in front, if any */
	const openDialog = () => { const all = document.querySelectorAll('.wm-overlay'); return all.length ? all[all.length - 1] : null }
	const visibleIn = (el) => [...el.querySelectorAll(FOCUSABLE)].filter((x) => x.getClientRects().length > 0)

	function keepFocusInDialogs() {
		let opener = null // last element focused outside the dialogs
		document.addEventListener('focusin', (e) => { if (!e.target.closest('.wm-overlay')) opener = e.target }, true)
		document.addEventListener('keydown', (e) => {
			const dialog = e.key === 'Tab' ? openDialog() : null
			if (!dialog) return
			const items = visibleIn(dialog)
			if (!items.length) { e.preventDefault(); return }
			const first = items[0]
			const last = items[items.length - 1]
			const inside = dialog.contains(document.activeElement)
			if (e.shiftKey && (document.activeElement === first || !inside)) { e.preventDefault(); last.focus() }
			else if (!e.shiftKey && (document.activeElement === last || !inside)) { e.preventDefault(); first.focus() }
		}, true)
		new MutationObserver((changes) => {
			changes.forEach((c) => {
				c.addedNodes.forEach((n) => {
					// a dialog that does not focus anything itself: its first field or button
					if (n.nodeType === 1 && n.classList.contains('wm-overlay')) {
						setTimeout(() => { if (n.isConnected && !n.contains(document.activeElement) && visibleIn(n).length) visibleIn(n)[0].focus() }, 0)
					}
				})
				c.removedNodes.forEach((n) => {
					if (n.nodeType !== 1 || !n.classList.contains('wm-overlay') || openDialog()) return
					const lost = !document.activeElement || document.activeElement === document.body || !document.activeElement.isConnected
					if (!lost || !opener) return
					// the opener itself, or the one that replaced it when its pane was redrawn meanwhile
					const same = opener.isConnected ? opener : [...document.querySelectorAll(opener.tagName)]
						.find((x) => x.className === opener.className && x.textContent === opener.textContent && x.getClientRects().length > 0)
					if (same) same.focus()
				})
			})
		}).observe(document.body, { childList: true })
	}

	/** « Affichage de la liste »: with the preview (the default), compact (no preview), one line per message. */
	const DENSITIES = [['comfortable', () => _('Confortable (avec aperçu)')], ['compact', () => _('Compact (sans aperçu)')], ['line', () => _('Une ligne par message')]]
	function density() {
		let v = null
		try { v = localStorage.getItem('webmail.density') } catch (e) { /* default */ }
		return DENSITIES.some(([d]) => d === v) ? v : 'comfortable'
	}
	/**
	 * « Thème »: as Nextcloud (the user's theme of Nextcloud, or that of the device), light or
	 * dark, with Nextcloud's own colours (its themes are in the page: the body says which applies).
	 * The text of a message keeps its white page, as the sender made it.
	 */
	const THEMES = [['', () => _('Comme Nextcloud')], ['light', () => _('Clair')], ['dark', () => _('Sombre')]]
	let nextcloudTheme = null
	function applyTheme(theme) {
		const body = document.body
		if (nextcloudTheme === null) {
			// what Nextcloud set, to go back to it
			nextcloudTheme = [...body.attributes].filter((a) => a.name.startsWith('data-theme')).map((a) => [a.name, a.value])
		}
		;[...body.attributes].filter((a) => a.name.startsWith('data-theme')).forEach((a) => body.removeAttribute(a.name))
		if (theme === 'dark' || theme === 'light') {
			body.setAttribute('data-theme-' + theme, '')
			body.setAttribute('data-themes', theme)
		} else {
			nextcloudTheme.forEach(([n, v]) => body.setAttribute(n, v))
		}
		document.documentElement.style.colorScheme = theme || ''
		if (root) root.dataset.wmTheme = theme || ''
	}

	function applyDensity() {
		if (!root) return
		DENSITIES.forEach(([d]) => root.classList.toggle('wm-density-' + d, d === density()))
	}

	async function init() {
		root = document.getElementById('webmail-app')
		if (root && root.dataset.wmTheme) applyTheme(root.dataset.wmTheme)
		if (!root) return
		// back from « Se connecter avec Nextcloud » (the chat): in its window, the webmail that opened it is told
		const ssoReturn = new URLSearchParams(window.location.search)
		const sso = ssoReturn.get('matrix') ? { webmail: 'matrix-sso', ok: ssoReturn.get('matrix') === 'connected', message: ssoReturn.get('matrixMessage') || '' } : null
		if (sso && window.opener && window.opener !== window) {
			try { window.opener.postMessage(sso, window.location.origin) } catch (e) { /* the page will see it at its next opening */ }
			window.close()
			return
		}
		keepFocusInDialogs()
		try { state.domains = JSON.parse(root.dataset.domains || '[]') } catch (e) { state.domains = [] }
		state.autodiscover = root.dataset.autodiscover === '1'
		state.maxAttachments = parseInt(root.dataset.maxAttachments || '', 10) || 25 * 1024 * 1024
		try {
			const folders = JSON.parse(root.dataset.imageFolders || 'null')
			if (folders && typeof folders === 'object') state.imageFolders = Object.assign(state.imageFolders, folders)
		} catch (e) { /* the defaults */ }
		state.isAdmin = root.dataset.isAdmin === '1'
		api('/assistant').then((c) => { state.assistant = c }, () => {})
		restoreTab()
		window.addEventListener('pagehide', writeTab)
		applyDensity()

		try {
			// given with the page (no first request); asked for if not
			let given = null
			try { given = window.OCP && OCP.InitialState ? OCP.InitialState.loadState('webmail', 'accounts', null) : null } catch (e) { given = null }
			state.accounts = Array.isArray(given) ? given : await api('/accounts')
		} catch (e) {
			clear(root)
			root.appendChild(h('div', { class: 'wm-empty' }, e.message))
			return
		}

		if (state.accounts.length === 0) {
			renderFirstRun()
			return
		}

		let saved = null
		try {
			saved = parseInt(localStorage.getItem('webmail.account') || '', 10)
			const mod = localStorage.getItem('webmail.module')
			if (mod === 'calendar' || mod === 'contacts' || mod === 'tasks') state.module = mod
		} catch (e) { /* ignore */ }
		// links from the Nextcloud dashboard: ?account=…&message=… or ?module=calendar
		const link = new URLSearchParams(window.location.search)
		const linkAccount = parseInt(link.get('account') || '', 10)
		if (state.accounts.some((a) => a.id === linkAccount)) saved = linkAccount
		const linkModule = link.get('module')
		if (['calendar', 'contacts', 'tasks', 'mail'].includes(linkModule)) state.module = linkModule
		else if (link.get('message') || link.get('mailto') || link.get('file')) state.module = 'mail'
		const linkMessage = link.get('message')
		const linkView = link.get('view')
		const linkMailto = link.get('mailto')
		const linkEvent = link.get('event')
		const linkTask = link.get('task')
		// ?file=/Documents/devis.pdf: « Envoyer par e-mail » in the Files app
		const linkFiles = link.getAll('file').filter((p) => p.startsWith('/') && !p.split('/').includes('..')).slice(0, 20)
		if (link.toString()) {
			try { history.replaceState(history.state, '', window.location.pathname) } catch (e) { /* ignore */ }
		}
		// calendar.js / contacts.js may be loaded after this file
		if (state.module !== 'mail' && !window.WebmailModules[state.module]) {
			await new Promise((resolve) => (document.readyState === 'complete' ? resolve() : window.addEventListener('load', resolve, { once: true })))
			if (!window.WebmailModules[state.module]) state.module = 'mail'
		}
		buildLayout()
		const first = state.accounts.find((a) => a.id === saved) || state.accounts[0]
		await selectAccount(first.id)
		if (linkMessage && state.module === 'mail') openMessage(linkMessage)
		// ?view=today: « Résumé du matin » of the bell
		if (linkView === 'today' && state.module === 'mail') openToday()
		// ?mailto=…: a mailto: link of another site, the webmail being the browser's mail program
		if (linkMailto && state.module === 'mail') openCompose('new', null, parseMailto(linkMailto))
		if (linkFiles.length && state.module === 'mail') {
			const names = linkFiles.map((p) => p.split('/').pop())
			openCompose('new', null, { ncFiles: linkFiles, subject: names.length === 1 ? names[0] : '' })
		}
		if (linkEvent && state.module === 'calendar' && window.WebmailModules.calendar.openLinked) window.WebmailModules.calendar.openLinked(core, linkEvent)
		if (linkTask && state.module === 'tasks' && window.WebmailModules.tasks.openLinked) window.WebmailModules.tasks.openLinked(core, linkTask)
		startBackground()
		if (sso) toast(sso.ok ? _('Compte du chat relié au webmail') : (sso.message || _('La connexion au chat a échoué')), !sso.ok)
	}

	let backgroundStarted = false
	/**
	 * Refresh, new message checks and keyboard shortcuts: once there is an
	 * account (at start, or after the first account is added).
	 */
	function startBackground() {
		if (backgroundStarted) return
		backgroundStarted = true
		refreshTimer = setInterval(refresh, REFRESH_MS)
		document.addEventListener('visibilitychange', () => { if (!document.hidden) { refresh(); checkNewMessages() } })
		// a hidden tab without browser notifications only keeps the count in its title up to date: every 5 minutes
		let lastCheck = 0
		notifyTimer = setInterval(() => {
			if (document.hidden && !notificationsOn() && Date.now() - lastCheck < 5 * NOTIFY_MS) return
			lastCheck = Date.now()
			checkNewMessages()
		}, NOTIFY_MS)
		lastCheck = Date.now()
		checkNewMessages()
		document.addEventListener('keydown', onShortcut)
		window.addEventListener('keydown', onPaletteKey, true)
		watchMeetings()
	}

	/**
	 * « Réunion dans 5 min · Rejoindre »: the meetings with a visio (the chat, Talk, Teams…)
	 * of all the accounts, from 10 minutes before their start until their end.
	 */
	const meetings = { list: [], banner: null, dismissed: new Set(), at: 0 }
	const MEETING_AHEAD_MIN = 10
	function watchMeetings() {
		try { JSON.parse(sessionStorage.getItem('webmail.meetings.dismissed') || '[]').forEach((k) => meetings.dismissed.add(k)) } catch (e) { /* ignore */ }
		const load = async () => {
			if (document.hidden || offline.on) return
			try {
				meetings.list = (await api('/meetings/upcoming')).meetings || []
				meetings.at = Date.now()
			} catch (e) {
				return
			}
			renderMeetingBanner()
		}
		load()
		setInterval(load, 60000)
		// (the minutes counted down between two requests)
		setInterval(renderMeetingBanner, 20000)
		document.addEventListener('visibilitychange', () => { if (!document.hidden && Date.now() - meetings.at > 30000) load() })
	}
	function renderMeetingBanner() {
		const now = Date.now()
		const m = meetings.list.find((x) => x.join && /^https:\/\//i.test(x.join)
			&& Date.parse(x.start) - now <= MEETING_AHEAD_MIN * 60000 && Date.parse(x.end) > now
			&& !meetings.dismissed.has(x.eventId + '|' + x.start))
		if (!m) {
			if (meetings.banner) { meetings.banner.remove(); meetings.banner = null }
			return
		}
		const key = m.eventId + '|' + m.start
		const minutes = Math.round((Date.parse(m.start) - now) / 60000)
		const subject = m.subject || _('(sans titre)')
		const text = minutes > 0
			? (minutes === 1 ? _('« {subject} » commence dans 1 minute', { subject }) : _('« {subject} » commence dans {minutes} minutes', { subject, minutes }))
			: minutes === 0 ? _('« {subject} » commence maintenant', { subject })
				: _('« {subject} » a commencé il y a {minutes} min', { subject, minutes: -minutes })
		if (!meetings.banner || meetings.banner.dataset.key !== key) {
			if (meetings.banner) meetings.banner.remove()
			meetings.banner = h('div', { class: 'wm-meeting-banner', role: 'status', 'aria-live': 'polite', dataset: { key } },
				h('span', { class: 'wm-meeting-icon', 'aria-hidden': 'true' }, '🎥'),
				h('span', { class: 'wm-meeting-text' }),
				h('a', {
					class: 'button primary wm-meeting-join',
					href: m.join,
					target: '_blank',
					rel: 'noopener noreferrer',
				}, _('Rejoindre')),
				h('button', {
					type: 'button',
					class: 'wm-icon-btn wm-meeting-close',
					title: _('Masquer pour cette réunion'),
					'aria-label': _('Masquer pour cette réunion'),
					onclick: () => {
						meetings.dismissed.add(key)
						try { sessionStorage.setItem('webmail.meetings.dismissed', JSON.stringify([...meetings.dismissed].slice(-50))) } catch (e) { /* ignore */ }
						renderMeetingBanner()
					},
				}, '✕'))
			document.body.appendChild(meetings.banner)
		}
		meetings.banner.querySelector('.wm-meeting-text').textContent = text
	}

	if (document.readyState === 'loading') {
		document.addEventListener('DOMContentLoaded', init)
	} else {
		init()
	}
})()
