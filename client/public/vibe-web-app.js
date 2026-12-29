/*!
 * Vibe.WebApp — the bridge between a mini app and Vibe (https://invibe.world/developers, «Мини-приложения»).
 * Include it before your own scripts:
 *   <script src="https://invibe.world/js/vibe-web-app.js"></script>
 * The API follows Telegram.WebApp where Vibe has the same thing: initData (signed the same way), themeParams,
 * MainButton, BackButton, showPopup/showAlert/showConfirm, openLink, CloudStorage, HapticFeedback, close().
 * Outside Vibe (the page opened on its own) every call is harmless and initData is empty.
 */
(function () {
	'use strict';
	if (window.Vibe && window.Vibe.WebApp) return;

	var VERSION = '1.0';
	// The Android app shows the page in its own web view and hands it this object instead of a parent window
	var native = window.VibeNativeHost && typeof window.VibeNativeHost.postMessage === 'function' ? window.VibeNativeHost : null;
	var inFrame = !native && window.parent && window.parent !== window;
	var listeners = {};
	var pending = {};
	var seq = 0;

	function parseHash() {
		var out = {};
		var hash = (location.hash || '').replace(/^#/, '');
		if (!hash) return out;
		hash.split('&').forEach(function (part) {
			var i = part.indexOf('=');
			if (i < 0) return;
			try {
				out[decodeURIComponent(part.slice(0, i))] = decodeURIComponent(part.slice(i + 1));
			} catch (e) {
				/* a fragment of the app's own */
			}
		});
		return out;
	}

	function parseInitData(raw) {
		var data = {};
		if (!raw) return data;
		raw.split('&').forEach(function (part) {
			var i = part.indexOf('=');
			if (i < 0) return;
			var key = decodeURIComponent(part.slice(0, i));
			var value = decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' '));
			if (key === 'user' || key === 'receiver' || key === 'chat') {
				try {
					value = JSON.parse(value);
				} catch (e) {
					/* left as text */
				}
			} else if (key === 'auth_date') value = Number(value);
			data[key] = value;
		});
		return data;
	}

	var params = parseHash();
	var initData = params.vibeWebAppData || '';
	var themeParams = {};
	try {
		themeParams = JSON.parse(params.vibeWebAppThemeParams || '{}');
	} catch (e) {
		themeParams = {};
	}
	// The launch data stays in the fragment, as in Telegram: a reload of the page keeps it (a sandboxed page has no
	// storage to keep it in), and a fragment never reaches any server.

	function post(type, data) {
		if (native) {
			native.postMessage(JSON.stringify({ type: type, data: data || {} }));
			return true;
		}
		if (!inFrame) return false;
		window.parent.postMessage({ source: 'vibe-web-app', type: type, data: data || {} }, '*');
		return true;
	}

	function request(type, data) {
		return new Promise(function (resolve, reject) {
			if (!inFrame && !native) return reject(new Error('Not inside Vibe'));
			var id = 'r' + ++seq;
			pending[id] = { resolve: resolve, reject: reject };
			var body = data || {};
			body.req_id = id;
			post(type, body);
		});
	}

	function emit(type, data) {
		(listeners[type] || []).slice().forEach(function (cb) {
			try {
				cb.call(WebApp, data);
			} catch (e) {
				setTimeout(function () {
					throw e;
				});
			}
		});
	}

	function isDark(hex) {
		var m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
		if (!m) return true;
		var n = parseInt(m[1], 16);
		var lum = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
		return lum < 0.5;
	}

	function applyTheme() {
		var root = document.documentElement;
		Object.keys(themeParams).forEach(function (key) {
			root.style.setProperty('--vibe-theme-' + key.replace(/_/g, '-'), themeParams[key]);
		});
		WebApp.colorScheme = isDark(themeParams.bg_color) ? 'dark' : 'light';
		root.style.setProperty('--vibe-color-scheme', WebApp.colorScheme);
		root.setAttribute('data-vibe-color-scheme', WebApp.colorScheme);
	}

	function makeButton(kind) {
		var state = { text: kind === 'main' ? 'Continue' : '', color: '', textColor: '', isVisible: false, isActive: true, isProgressVisible: false };
		var event = kind === 'main' ? 'mainButtonClicked' : 'backButtonClicked';
		var button = {
			get text() { return state.text; },
			set text(v) { button.setParams({ text: v }); },
			get color() { return state.color; },
			set color(v) { button.setParams({ color: v }); },
			get textColor() { return state.textColor; },
			set textColor(v) { button.setParams({ text_color: v }); },
			get isVisible() { return state.isVisible; },
			set isVisible(v) { button.setParams({ is_visible: v }); },
			get isActive() { return state.isActive; },
			set isActive(v) { button.setParams({ is_active: v }); },
			get isProgressVisible() { return state.isProgressVisible; },
			setText: function (text) { return button.setParams({ text: text }); },
			show: function () { return button.setParams({ is_visible: true }); },
			hide: function () { return button.setParams({ is_visible: false }); },
			enable: function () { return button.setParams({ is_active: true }); },
			disable: function () { return button.setParams({ is_active: false }); },
			showProgress: function () { state.isProgressVisible = true; sync(); return button; },
			hideProgress: function () { state.isProgressVisible = false; sync(); return button; },
			setParams: function (p) {
				p = p || {};
				if ('text' in p) state.text = String(p.text).slice(0, 64);
				if ('color' in p) state.color = p.color || '';
				if ('text_color' in p) state.textColor = p.text_color || '';
				if ('is_visible' in p) state.isVisible = !!p.is_visible;
				if ('is_active' in p) state.isActive = !!p.is_active;
				sync();
				return button;
			},
			onClick: function (cb) { WebApp.onEvent(event, cb); return button; },
			offClick: function (cb) { WebApp.offEvent(event, cb); return button; }
		};
		function sync() {
			if (kind === 'main') {
				post('setMainButton', {
					text: state.text,
					color: state.color,
					text_color: state.textColor,
					is_visible: state.isVisible,
					is_active: state.isActive,
					is_progress_visible: state.isProgressVisible
				});
			} else post('setBackButton', { is_visible: state.isVisible });
		}
		return button;
	}

	function callbackify(promise, cb) {
		promise.then(
			function (result) { if (cb) cb(null, result); },
			function (error) { if (cb) cb(error); }
		);
		return promise;
	}

	var storage = {
		setItem: function (key, value, cb) { return callbackify(request('storage', { op: 'set', key: String(key), value: String(value) }).then(function () { return true; }), cb); },
		getItem: function (key, cb) { return callbackify(request('storage', { op: 'get', keys: [String(key)] }).then(function (r) { return r.values[String(key)] || ''; }), cb); },
		getItems: function (keys, cb) { return callbackify(request('storage', { op: 'get', keys: keys.map(String) }).then(function (r) { return r.values; }), cb); },
		removeItem: function (key, cb) { return callbackify(request('storage', { op: 'remove', keys: [String(key)] }).then(function () { return true; }), cb); },
		removeItems: function (keys, cb) { return callbackify(request('storage', { op: 'remove', keys: keys.map(String) }).then(function () { return true; }), cb); },
		getKeys: function (cb) { return callbackify(request('storage', { op: 'keys' }).then(function (r) { return r.keys; }), cb); }
	};

	var WebApp = {
		initData: initData,
		initDataUnsafe: parseInitData(initData),
		version: params.vibeWebAppVersion || VERSION,
		platform: params.vibeWebAppPlatform || 'unknown',
		colorScheme: 'dark',
		themeParams: themeParams,
		isExpanded: true,
		viewportHeight: window.innerHeight,
		viewportStableHeight: window.innerHeight,
		isClosingConfirmationEnabled: false,
		/** True when the page runs inside Vibe. */
		isInVibe: (inFrame || !!native) && !!initData,
		MainButton: null,
		BackButton: null,
		CloudStorage: storage,
		HapticFeedback: {
			impactOccurred: function (style) { post('haptic', { type: 'impact', style: style }); return WebApp.HapticFeedback; },
			notificationOccurred: function (type) { post('haptic', { type: 'notification', notification_type: type }); return WebApp.HapticFeedback; },
			selectionChanged: function () { post('haptic', { type: 'selection' }); return WebApp.HapticFeedback; }
		},
		ready: function () { post('ready', { version: VERSION }); },
		expand: function () { post('expand'); },
		close: function () { post('close'); },
		onEvent: function (type, cb) { (listeners[type] = listeners[type] || []).push(cb); },
		offEvent: function (type, cb) {
			var list = listeners[type] || [];
			var i = list.indexOf(cb);
			if (i >= 0) list.splice(i, 1);
		},
		/** Opens an https link in a new tab, after Vibe's usual warning for outside links. */
		openLink: function (url) { post('openLink', { url: String(url) }); },
		/** Opens a page of Vibe itself, e.g. '/profile/someone' or '/apps/other_app'. */
		openVibeLink: function (path) { post('openVibeLink', { path: String(path) }); },
		showPopup: function (p, cb) {
			return callbackify(request('showPopup', { title: p.title || '', message: String(p.message || ''), buttons: p.buttons || [{ type: 'close' }] }).then(function (r) { return r.button_id; }), cb && function (e, id) { cb(e ? null : id); });
		},
		showAlert: function (message, cb) {
			return WebApp.showPopup({ message: message, buttons: [{ type: 'ok', id: 'ok' }] }, cb && function () { cb(); });
		},
		showConfirm: function (message, cb) {
			return callbackify(
				request('showPopup', { message: String(message), buttons: [{ type: 'cancel', id: 'cancel' }, { type: 'ok', id: 'ok' }] }).then(function (r) { return r.button_id === 'ok'; }),
				cb && function (e, ok) { cb(!e && ok); }
			);
		},
		/** Copies text to the clipboard through Vibe (a sandboxed frame may not reach the clipboard itself). */
		copyText: function (text) { return request('copyText', { text: String(text) }); },
		/** Saves a file made by the app: { filename, content (text or a data: URL), mime }. Up to 5 MB. */
		downloadFile: function (p) { return request('downloadFile', { filename: String(p.filename || 'file'), content: String(p.content || ''), mime: String(p.mime || 'text/plain') }); },
		enableClosingConfirmation: function () { WebApp.isClosingConfirmationEnabled = true; post('setClosingConfirmation', { need_confirmation: true }); },
		disableClosingConfirmation: function () { WebApp.isClosingConfirmationEnabled = false; post('setClosingConfirmation', { need_confirmation: false }); }
	};
	WebApp.MainButton = makeButton('main');
	WebApp.BackButton = makeButton('back');

	function receive(msg) {
		if (!msg || msg.source !== 'vibe-host' || typeof msg.type !== 'string') return;
		var data = msg.data || {};
		if (msg.type === 'response') {
			var p = pending[data.req_id];
			if (!p) return;
			delete pending[data.req_id];
			if (data.error) p.reject(new Error(data.error));
			else p.resolve(data.result || {});
			return;
		}
		if (msg.type === 'themeChanged') {
			themeParams = data.theme_params || {};
			WebApp.themeParams = themeParams;
			applyTheme();
		}
		if (msg.type === 'viewportChanged') {
			WebApp.viewportHeight = WebApp.viewportStableHeight = data.height || window.innerHeight;
		}
		emit(msg.type, data);
	}
	window.addEventListener('message', function (event) {
		if (event.source === window.parent && !native) receive(event.data);
	});
	if (native) {
		// The app answers through this function (evaluateJavascript)
		window.__vibeHost = receive;
		// A web view has no print dialog of its own: the app prints the page
		window.print = function () {
			post('print');
		};
	}
	window.addEventListener('resize', function () {
		WebApp.viewportHeight = WebApp.viewportStableHeight = window.innerHeight;
		emit('viewportChanged', { height: window.innerHeight, is_state_stable: true });
	});

	applyTheme();
	window.Vibe = window.Vibe || {};
	window.Vibe.WebApp = WebApp;
})();
